import fs from "node:fs/promises";
import path from "node:path";
import { runSubprocess } from "../core/subprocess.mjs";
import { ValidationError } from "../core/errors.mjs";

const coordinatorRegistry = new Map();

function ensureAbsoluteRoot(rootDir) {
  if (typeof rootDir !== "string" || !path.isAbsolute(rootDir)) {
    throw new ValidationError("Private root must be an absolute path.");
  }
  return path.resolve(rootDir);
}

export function createCaseMutationCoordinator() {
  const tails = new Map();
  let closed = false;
  return Object.freeze({
    async run(caseId, operation) {
      if (closed) throw new ValidationError("Case mutation coordinator is closed.");
      if (typeof caseId !== "string" || !caseId || typeof operation !== "function") {
        throw new ValidationError("Case mutation coordination input is invalid.");
      }
      const previousTail = tails.get(caseId) ?? Promise.resolve();
      let release;
      const currentTail = new Promise((resolve) => { release = resolve; });
      tails.set(caseId, currentTail);
      await previousTail;
      try { return await operation(); }
      finally {
        release();
        if (tails.get(caseId) === currentTail) tails.delete(caseId);
      }
    },
    get pendingCaseCount() { return tails.size; },
    close() { closed = true; }
  });
}

export function getSharedCaseMutationCoordinator(rootDir) {
  const root = ensureAbsoluteRoot(rootDir);
  let coordinator = coordinatorRegistry.get(root);
  if (!coordinator) {
    coordinator = createCaseMutationCoordinator();
    coordinatorRegistry.set(root, coordinator);
  }
  return coordinator;
}

async function assertPrivateRoot(rootDir) {
  await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(rootDir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ValidationError("Private root must be a real directory.");
  await fs.chmod(rootDir, 0o700);
}

export async function acquirePrivateRootWriterLock({ rootDir, flockCommand = "flock" } = {}) {
  const root = ensureAbsoluteRoot(rootDir);
  await assertPrivateRoot(root);
  const lock = await acquireFileWriterLock({ lockPath: path.join(root, ".journal-writer.lock"), flockCommand });
  return Object.freeze({ rootDir: root, ...lock });
}

/**
 * Acquire a Linux flock on an inherited descriptor. Linux associates flock locks
 * with the shared open-file description, so the lock remains held by lockHandle
 * after the short-lived flock process exits and is released when lockHandle closes.
 * The file itself is only an inode anchor and is never interpreted as a PID/lease.
 */
export async function acquireFileWriterLock({ lockPath, flockCommand = "flock" }) {
  const lockHandle = await fs.open(lockPath, "a", 0o600);
  const conflictExitCode = 200;
  try {
    await lockHandle.chmod(0o600);
    const { code: status, stderr } = await runSubprocess({
      command: flockCommand,
      args: ["--exclusive", "--nonblock", "--conflict-exit-code", String(conflictExitCode), "3"],
      cwd: path.dirname(lockPath), stdio: ["ignore", "ignore", "pipe", lockHandle.fd],
      timeoutMs: 5_000, label: "Private root writer lock"
    }).catch((error) => {
      if (/timed out/u.test(error.message)) throw new ValidationError("Private root writer lock timed out.", { code: "PRIVATE_ROOT_LOCK_TIMEOUT" });
      throw error.cause ?? error;
    });
    if (status === conflictExitCode) {
      throw new ValidationError("Private root already has an active writer.", {
        code: "PRIVATE_ROOT_WRITER_ACTIVE",
        details: stderr ? "lock command rejected acquisition" : undefined
      });
    }
    if (status !== 0) throw new ValidationError("Could not acquire the writer lock.", { code: "PRIVATE_ROOT_LOCK_FAILED" });
  } catch (error) {
    await lockHandle.close().catch(() => {});
    throw error;
  }
  let released = false;
  return Object.freeze({
    lockPath,
    async release() {
      if (released) return;
      released = true;
      await lockHandle.close();
    }
  });
}

/**
 * Runs an operation while holding another private root's writer lock, such as the case vault's,
 * so this process and a one-shot operator can't change the same vault at once. When this process
 * already holds that root's lock as its own (heldRootDir), the operation simply runs.
 */
export async function withPrivateRootWriterLock({ rootDir, heldRootDir = null, flockCommand = "flock" } = {}, operation) {
  const root = ensureAbsoluteRoot(rootDir);
  if (typeof operation !== "function") throw new ValidationError("Locked operation must be a function.");
  if (heldRootDir != null && ensureAbsoluteRoot(heldRootDir) === root) return operation();
  const lock = await acquirePrivateRootWriterLock({ rootDir: root, flockCommand });
  try { return await operation(); }
  finally { await lock.release(); }
}
