import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { ProviderError } from "./errors.mjs";

const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
const SEALED_INFERENCE_ENV_KEYS = new Set([
  "PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "CLAUDE_CONFIG_DIR"
]);

export function sealedInferenceEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => SEALED_INFERENCE_ENV_KEYS.has(key)));
}

function appendLimited(current, chunk, label) {
  const next = current + chunk.toString("utf8");
  if (Buffer.byteLength(next, "utf8") > MAX_CAPTURE_BYTES) {
    throw new ProviderError(`${label} exceeded ${MAX_CAPTURE_BYTES} bytes.`);
  }
  return next;
}

export function startSubprocess({
  command,
  args = [],
  stdin = "",
  cwd,
  env = process.env,
  timeoutMs = 900000,
  label = command,
  signal = null
}) {
  signal?.throwIfAborted();
  const { promise: handoff, resolve: handedOff } = Promise.withResolvers();
  let kill;
  const result = new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let captureError = null;

    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32"
    });

    kill = () => {
      if (settled) return;
      try {
        if (process.platform === "win32" || !child.pid) child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const cancel = () => kill();
    signal?.addEventListener("abort", cancel, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      kill();
      captureError = new ProviderError(`${label} timed out after ${timeoutMs} ms.`, {
        details: { command, args }
      });
    }, timeoutMs);

    child.on("error", (cause) => {
      if (settled) return;
      handedOff();
      settled = true;
      cleanup();
      reject(new ProviderError(`Could not start ${label}.`, {
        cause,
        details: { command, args }
      }));
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (captureError) return;
      try {
        stdout = appendLimited(stdout, chunk, `${label} stdout`);
      } catch (error) {
        captureError = error;
        kill();
      }
    });

    child.stderr.on("data", (chunk) => {
      if (captureError) return;
      try {
        stderr = appendLimited(stderr, chunk, `${label} stderr`);
      } catch (error) {
        captureError = error;
        kill();
      }
    });

    child.on("close", async (code, exitSignal) => {
      if (settled) return;
      handedOff();
      settled = true;
      cleanup();
      if (signal?.aborted) {
        // SIGKILL was sent to the whole group. Give its descendants time to exit as
        // well, even if they closed the pipes before the group leader exited.
        if (process.platform !== "win32" && child.pid) {
          const deadline = Date.now() + 1000;
          while (Date.now() < deadline) {
            try { process.kill(-child.pid, 0); } catch { break; }
            await delay(20);
          }
        }
        return reject(signal.reason);
      }
      if (captureError) return reject(captureError);
      resolve({ code, signal: exitSignal, stdout, stderr });
    });

    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE" && !settled) {
        captureError = new ProviderError(`${label} rejected stdin.`, { cause: error });
      }
    });
    child.stdin.end(stdin, handedOff);
  });
  void result.catch(handedOff);
  return { handoff, result, kill };
}

export async function runSubprocess(options) {
  return startSubprocess(options).result;
}
