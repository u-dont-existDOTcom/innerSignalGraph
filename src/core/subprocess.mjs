import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { ProviderError } from "./errors.mjs";

const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
const TIMEOUT_GRACE_MS = 100;
const ABORT_GRACE_MS = 1000;
const GROUP_POLL_MS = 20;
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
    let aborting = false;
    let deadlineGrace;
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
    const finish = (complete, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(deadlineGrace);
      signal?.removeEventListener("abort", cancel);
      handedOff();
      complete(value);
    };
    const destroyPipes = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const groupGone = () => {
      if (!child.pid) return true;
      if (process.platform === "win32") return child.exitCode !== null || child.signalCode !== null;
      try { process.kill(-child.pid, 0); }
      catch (error) { return error.code === "ESRCH"; }
      return false;
    };
    const groupStillRunning = () => Object.assign(
      new ProviderError("The subprocess group did not stop.", { code: "SUBPROCESS_GROUP_STILL_RUNNING" }),
      { groupGone }
    );
    const cancel = async () => {
      aborting = true;
      clearTimeout(timer);
      clearTimeout(deadlineGrace);
      const deadline = performance.now() + ABORT_GRACE_MS;
      kill();
      destroyPipes();
      while (!groupGone()) {
        await delay(GROUP_POLL_MS);
        if (groupGone()) break;
        if (performance.now() >= deadline) {
          finish(reject, groupStillRunning());
          return;
        }
        kill();
      }
      finish(reject, signal.reason);
    };
    const timer = setTimeout(() => {
      captureError = new ProviderError(`${label} timed out after ${timeoutMs} ms.`, {
        details: { command, args }
      });
      kill();
      deadlineGrace = setTimeout(() => {
        destroyPipes();
        finish(reject, groupGone() ? captureError : groupStillRunning());
      }, TIMEOUT_GRACE_MS);
    }, timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });

    child.on("error", (cause) => {
      if (aborting) return;
      finish(reject, new ProviderError(`Could not start ${label}.`, {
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

    child.on("close", (code, exitSignal) => {
      if (aborting) return;
      if (deadlineGrace !== undefined && !groupGone()) return;
      if (captureError) finish(reject, captureError);
      else finish(resolve, { code, signal: exitSignal, stdout, stderr });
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
