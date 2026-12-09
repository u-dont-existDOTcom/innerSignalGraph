import { spawn } from "node:child_process";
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

export async function runSubprocess({
  command,
  args = [],
  stdin = "",
  cwd,
  env = process.env,
  timeoutMs = 900000,
  signal,
  label = command
}) {
  return await new Promise((resolve, reject) => {
    const aborted = () => new ProviderError("Subprocess aborted.", { code: "ABORTED" });
    if (signal?.aborted) return reject(aborted());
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

    function killGroup() {
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    // An aborted call settles on close so cleanup and a resumed attempt see the child gone.
    function onAbort() {
      clearTimeout(timer);
      if (!settled) killGroup();
    }
    const timer = setTimeout(() => {
      if (settled) return;
      killGroup();
      signal?.removeEventListener("abort", onAbort);
      settled = true;
      reject(new ProviderError(`${label} timed out after ${timeoutMs} ms.`, {
        details: { command, args }
      }));
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (cause) => {
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal?.aborted) return reject(aborted());
      reject(new ProviderError(`Could not start ${label}.`, {
        cause,
        details: { command, args }
      }));
    });

    child.stdout.on("data", (chunk) => {
      if (captureError) return;
      try {
        stdout = appendLimited(stdout, chunk, `${label} stdout`);
      } catch (error) {
        captureError = error;
        child.kill("SIGKILL");
      }
    });

    child.stderr.on("data", (chunk) => {
      if (captureError) return;
      try {
        stderr = appendLimited(stderr, chunk, `${label} stderr`);
      } catch (error) {
        captureError = error;
        child.kill("SIGKILL");
      }
    });

    child.on("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal?.aborted) return reject(aborted());
      if (captureError) return reject(captureError);
      resolve({ code, signal: exitSignal, stdout, stderr });
    });

    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE" && !settled) {
        captureError = new ProviderError(`${label} rejected stdin.`, { cause: error });
      }
    });
    child.stdin.end(stdin);
  });
}
