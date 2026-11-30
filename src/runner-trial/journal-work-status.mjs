import { RuntimeError } from "../core/errors.mjs";

export const JOURNAL_WORKER_STILL_RUNNING_WORDS = "A runner worker may still be running. Try again in a moment.";
export const JOURNAL_SHUTDOWN_INCOMPLETE_WORDS = "The runner stopped waiting for journal work to finish.";
export const JOURNAL_FOLDER_LOCK_LEFT_WORDS = "The trial-folder lock was left behind.";
export const JOURNAL_FOLDER_LOCK_LEFT_EXIT = 2;

// The launcher allows 20 seconds before killing an unresponsive child.
export const RUNNER_SHUTDOWN_WAIT_MS = 15_000;

export async function withinRunnerShutdownDeadline(operation, waitMs = RUNNER_SHUTDOWN_WAIT_MS) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RuntimeError(JOURNAL_SHUTDOWN_INCOMPLETE_WORDS,
      { code: "RUNNER_JOURNAL_SHUTDOWN_INCOMPLETE" })), waitMs);
  });
  try { return await Promise.race([operation, deadline]); }
  finally { clearTimeout(timer); }
}
