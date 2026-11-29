import { AsyncLocalStorage } from "node:async_hooks";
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

const subprocessScope = new AsyncLocalStorage();

const groupStillRunning = () => new ProviderError("The subprocess group did not stop.", { code: "SUBPROCESS_GROUP_STILL_RUNNING" });

// A scope covers an operation from admission, so draining also prevents a worker from
// starting after an async preparation step or a retry. Keep any surviving group registered.
export function createSubprocessRegistry() {
  const scopes = new Set();
  const groups = new Set();
  let closed = false;
  const matches = (filter, scope) => (!Object.hasOwn(filter, "caseId") || scope.caseId === filter.caseId)
    && (!filter.kinds || filter.kinds.includes(scope.kind));
  return {
    confirmStopped(filter) {
      for (const group of groups) {
        if (!group.settled || !matches(filter, group.scope)) continue;
        if (!group.gone()) throw groupStillRunning();
        groups.delete(group);
      }
    },
    async run({ caseId, kind }, operation) {
      if (closed) throw new ProviderError("The runner is stopping.", { code: "RUNNER_CLOSING" });
      const controller = new AbortController();
      const scope = { caseId, kind, controller, groups };
      scopes.add(scope);
      try { return await subprocessScope.run(scope, operation); }
      finally { scopes.delete(scope); }
    },
    async drain(filter) {
      if (!filter) closed = true;
      const selected = (scope) => matches(filter ?? {}, scope);
      const reason = new ProviderError("The runner stopped this subprocess.", { code: "RUNNER_SUBPROCESS_STOPPED" });
      for (const scope of scopes) if (selected(scope)) scope.controller.abort(reason);
      const pending = [...groups].filter(({ scope }) => selected(scope));
      const deadline = performance.now() + ABORT_GRACE_MS;
      while (pending.length) {
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          const group = pending[i];
          if (group.gone()) {
            groups.delete(group);
            pending.splice(i, 1);
          } else {
            group.kill();
          }
        }
        if (!pending.length) return;
        if (performance.now() >= deadline) throw groupStillRunning();
        await delay(GROUP_POLL_MS);
      }
    }
  };
}

export function subprocessSignal(signal) {
  const scoped = subprocessScope.getStore()?.controller.signal;
  return scoped && signal ? AbortSignal.any([signal, scoped]) : scoped ?? signal;
}

// Common settlement for subprocesses with stdio or IPC. Resolving an answer and
// reaping its process group are separate events.
export function manageSubprocess(child, { signal, onFinish = () => {} } = {}) {
  const { promise: result, resolve, reject } = Promise.withResolvers();
  const scope = subprocessScope.getStore();
  let settled = false;
  let settlement;
  const kill = () => {
    try {
      if (process.platform === "win32" || !child.pid) child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      try { child.kill("SIGKILL"); } catch { /* the settlement verifier reports a group that survives */ }
    }
  };
  const gone = () => {
    if (!child.pid) return true;
    if (process.platform === "win32") return child.exitCode !== null || child.signalCode !== null;
    try { process.kill(-child.pid, 0); }
    catch (error) { return error.code === "ESRCH" && (child.exitCode !== null || child.signalCode !== null); }
    return false;
  };
  const group = { scope, kill, gone };
  scope?.groups.add(group);
  const finish = (value, failed) => {
    settled = true;
    group.settled = true;
    signal?.removeEventListener("abort", cancel);
    if (gone()) scope?.groups.delete(group);
    onFinish();
    (failed ? reject : resolve)(value);
  };
  const forceClose = () => {
    kill();
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (child.connected) child.disconnect();
  };
  const settle = async (value, { failed = false, graceMs = ABORT_GRACE_MS, force = false, abort = false } = {}) => {
    if (settled) return;
    // Abort can supersede close or timeout while the same verifier is waiting.
    if (settlement) {
      if (abort) {
        settlement = { value, failed, deadline: performance.now() + graceMs };
        forceClose();
      }
      return;
    }
    settlement = { value, failed, deadline: performance.now() + graceMs };
    if (force) forceClose();
    while (!gone()) {
      if (performance.now() >= settlement.deadline) {
        finish(Object.assign(groupStillRunning(), { groupGone: gone }), true);
        return;
      }
      kill();
      await delay(GROUP_POLL_MS);
    }
    finish(settlement.value, settlement.failed);
  };
  const cancel = () => { void settle(signal.reason, { failed: true, force: true, abort: true }); };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  return { result, settle, kill: () => { if (!settled) kill(); } };
}

export function startSubprocess({
  command,
  args = [],
  stdin = "",
  cwd,
  env = process.env,
  timeoutMs = 900000,
  label = command,
  signal = null,
  stdio = ["pipe", "pipe", "pipe"]
}) {
  signal = subprocessSignal(signal);
  signal?.throwIfAborted();
  const { promise: handoff, resolve: handedOff } = Promise.withResolvers();
  let stdout = "";
  let stderr = "";
  let timer;
  let captureError = null;

  const child = spawn(command, args, {
    cwd, env, stdio, shell: false, detached: process.platform !== "win32"
  });
  const { result, settle, kill } = manageSubprocess(child, { signal, onFinish: () => {
    clearTimeout(timer);
    handedOff();
  } });
  timer = setTimeout(() => {
    const error = new ProviderError(`${label} timed out after ${timeoutMs} ms.`, {
      details: { command, args }
    });
    void settle(error, { failed: true, graceMs: TIMEOUT_GRACE_MS, force: true });
  }, timeoutMs);

  child.on("error", (cause) => {
    void settle(new ProviderError(`Could not start ${label}.`, {
      cause,
      details: { command, args }
    }), { failed: true, force: true });
  });

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    if (captureError) return;
    try {
      stdout = appendLimited(stdout, chunk, `${label} stdout`);
    } catch (error) {
      captureError = error;
      kill();
    }
  });
  child.stderr?.on("data", (chunk) => {
    if (captureError) return;
    try {
      stderr = appendLimited(stderr, chunk, `${label} stderr`);
    } catch (error) {
      captureError = error;
      kill();
    }
  });
  child.on("close", (code, exitSignal) => {
    if (captureError) void settle(captureError, { failed: true });
    else void settle({ code, signal: exitSignal, stdout, stderr });
  });
  child.stdin?.on("error", (error) => {
    if (error.code !== "EPIPE") captureError = new ProviderError(`${label} rejected stdin.`, { cause: error });
  });
  if (child.stdin) child.stdin.end(stdin, handedOff);
  else handedOff();
  void result.catch(handedOff);
  return { handoff, result, kill };
}

export async function runSubprocess(options) {
  return startSubprocess(options).result;
}
