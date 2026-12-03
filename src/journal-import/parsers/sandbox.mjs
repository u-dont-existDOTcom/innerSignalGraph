import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { manageSubprocess, subprocessSignal } from "../../core/subprocess.mjs";
import { ValidationError } from "../../core/errors.mjs";

const parserDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(parserDirectory, "../../..");
const childModule = path.join(parserDirectory, "parser-child.mjs");
const networkGuard = path.join(parserDirectory, "network-guard.mjs");

export async function runSandboxedParser({ input, readPaths, timeoutMs, memoryLimitMb, signal, commitHandoff = (send) => send() }) {
  signal = subprocessSignal(signal);
  signal?.throwIfAborted();
  const child = fork(childModule, [], {
    execPath: process.execPath,
    execArgv: [`--max-old-space-size=${memoryLimitMb}`, "--permission",
      ...[childModule, networkGuard, ...readPaths].map((file) => `--allow-fs-read=${file}`)],
    cwd: projectRoot,
    detached: process.platform !== "win32",
    env: { NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "advanced"
  });
  let message, timer, exitTimer;
  const { result, settle, kill } = manageSubprocess(child, { signal, onFinish: () => {
    clearTimeout(timer);
    clearTimeout(exitTimer);
  } });
  const fail = (code, details, force = false) => {
    void settle(new ValidationError(code, { code, details }), { failed: true, force });
  };
  timer = setTimeout(() => fail("PARSER_TIMEOUT_EXCEEDED", undefined, true), timeoutMs);
  child.on("error", () => fail("PARSER_PROCESS_FAILED", undefined, true));
  child.once("close", (code, exitSignal) => {
    if (!message) fail("PARSER_PROCESS_FAILED", { code, signal: exitSignal });
    else if (!message.ok) fail(typeof message.error?.code === "string" ? message.error.code : "PARSER_FAILED");
    else void settle(message.result);
  });
  child.once("message", (reply) => {
    message = reply;
    // A healthy parser exits on its own. The abort listener and deadline remain through exit.
    exitTimer = setTimeout(kill, 100);
  });
  // While the caller is waiting for its handoff guard, abort can already settle the child.
  void result.catch(() => {});
  try {
    await commitHandoff(() => {
      signal?.throwIfAborted();
      child.send(input, (error) => { if (error && !signal?.aborted) fail("PARSER_PROCESS_FAILED", undefined, true); });
    });
  } catch (error) {
    await settle(error, { failed: true, force: true, abort: true });
    await result.catch((failure) => {
      if (failure?.code === "SUBPROCESS_GROUP_STILL_RUNNING") throw failure;
    });
    throw error;
  }
  return result;
}
