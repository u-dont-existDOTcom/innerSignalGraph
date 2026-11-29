import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { createSubprocessRegistry } from "../core/subprocess.mjs";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { PRIVATE_CASE_SCOPES, PRIVATE_JOURNAL_PURPOSES } from "../storage/private-case-access.mjs";
import { readRunnerClients, runnerPeopleView } from "./clients.mjs";
import { withTrialFolderLock } from "./folder-lock.mjs";
import { createJournalReadingJobs, JOURNAL_WORKER_STILL_RUNNING_WORDS } from "./journal-reading-jobs.mjs";
import { createJournalPreviews } from "./journal-previews.mjs";
import { addRunnerClientLocked, recordRunnerConsentLocked } from "./people.mjs";

// The journal steps' service in the trial's server (docs/superpowers/specs/2026-11-26-runner-journal-upload-and-tab-design.md, 4.1),
// built by the trial controller. Decisions it holds, for every step that comes to it:
// - The lock order: a step that changes a case's record runs inside that case's queue (the turn controller's, as Delete's), and one that
//   also needs the trial folder's lock takes it inside the queue, never the other way round (`inQueue`).
// - The folder's lock is waited for ten seconds at most, then the page is told the runner is busy (`RUNNER_FOLDER_BUSY`).
// - Delete wins (`stopForDeletion`): while a case is being deleted no journal work of it is admitted; its deletion count rises, and every
//   piece of journal work admitted before stops at its next check (`check`, made inside the queue, under the lock, and by later stages
//   before each batch of object writes and each call); the work it tracks (`track`) is stopped and waited for before Delete takes the
//   case's queue, since a copy's own last step needs that queue.
// - A step writes to the vault under a grant made in the process for that step and that case alone (`journalStepGrant`).
// Tests: tests/runner-journal-steps.test.mjs.

export const JOURNAL_STEP_LOCK_WAIT_MS = 10_000;
const SWEEP_BACKOFF_MS = [125, 250, 500];

export const JOURNAL_SHUTDOWN_INCOMPLETE_WORDS = "The runner stopped waiting for journal work to finish.";

// A grant made in this process for one step and one case alone, with a random token only this process knows. Nothing of it is written.
// The command's import and cold test use it as well (scripts/runner-trial-journal.mjs).
export function oneTimeGrant(caseId, { scopes, purposes }) {
  const token = randomBytes(32).toString("base64url");
  const authorizationProvider = Object.freeze({
    async authorize({ caseId: asked, authContext, requiredScope }) {
      const allowed = asked === caseId && authContext?.bearerToken === token && scopes.includes(requiredScope);
      return { allowed, principalId: "runner-trial-journal-step", scopes: allowed ? [requiredScope] : [], purposes: allowed ? [...purposes] : [] };
    }
  });
  return { authorizationProvider, authContext: { bearerToken: token } };
}

// What the store asks of each step's grant: a copy and its checks read and write with the import's purposes; a tombstone writes with
// `delete`.
export const JOURNAL_STEP_GRANTS = Object.freeze({
  preview: Object.freeze({ scopes: Object.freeze([PRIVATE_CASE_SCOPES.READ]), purposes: Object.freeze([PRIVATE_JOURNAL_PURPOSES.SESSION_USE]) }),
  copy: Object.freeze({ scopes: Object.freeze([PRIVATE_CASE_SCOPES.READ, PRIVATE_CASE_SCOPES.WRITE]),
    purposes: Object.freeze([PRIVATE_JOURNAL_PURPOSES.ARCHIVE, PRIVATE_JOURNAL_PURPOSES.ORGANIZE_SEARCH, PRIVATE_JOURNAL_PURPOSES.SESSION_USE]) }),
  tombstone: Object.freeze({ scopes: Object.freeze([PRIVATE_CASE_SCOPES.WRITE]), purposes: Object.freeze([PRIVATE_JOURNAL_PURPOSES.DELETE]) })
});

export function journalStepGrant(caseId, step) {
  if (!Object.hasOwn(JOURNAL_STEP_GRANTS, step)) throw new ValidationError("This isn't a journal step that writes to the vault.");
  return oneTimeGrant(caseId, JOURNAL_STEP_GRANTS[step]);
}

// Fixed words, never a case's, for what the page is told.
export const JOURNAL_STEP_WORDS = Object.freeze({
  RUNNER_FOLDER_BUSY: "The runner is busy with another change: try again in a moment.",
  RUNNER_JOURNAL_SWEEP_FAILED: "The journal steps are closed until the runner is restarted.",
  RUNNER_JOURNAL_CASE_DELETING: "This case is being deleted.",
  RUNNER_JOURNAL_CASE_DELETED: "This case was deleted meanwhile: nothing more of it is written."
});

const stepError = (code) => new RuntimeError(JOURNAL_STEP_WORDS[code], { code });

export function createRunnerJournalSteps({ trialDir, ownCaseId = null, grantedCaseIds = [], inCaseQueue, lockWaitMs = JOURNAL_STEP_LOCK_WAIT_MS, now = () => new Date(), parseFile, createStepAccess, runCopy = (work) => work(),
  runReading = (work) => work(), workerForReading, startupSweep = false, subprocesses = createSubprocessRegistry() } = {}) {
  if (typeof trialDir !== "string" || !trialDir) throw new ValidationError("The journal steps need the trial folder.");
  if (typeof inCaseQueue !== "function") throw new ValidationError("The journal steps need the case's queue.");
  const granted = Object.freeze([...grantedCaseIds]);
  // Each case's deletion mark (how many deletions of it are under way), its deletion count, and the journal work it runs now.
  const cases = new Map();
  let sweeping = startupSweep && typeof createStepAccess === "function";
  let sweepFailed = false;
  const sweepStop = new AbortController();
  let startupCheck;
  let closing = null;
  let shutdown;
  const requireOpen = () => {
    if (closing || shutdown) throw new RuntimeError("The runner is restarting or stopping.", { code: "RUNNER_CLOSING" });
    if (sweepFailed) throw stepError("RUNNER_JOURNAL_SWEEP_FAILED");
    if (sweeping) throw new RuntimeError("The journal steps are busy checking for unfinished copies. Try again in a moment.", { code: "RUNNER_FOLDER_BUSY" });
  };
  const of = (caseId) => {
    if (!cases.has(caseId)) cases.set(caseId, { deleting: 0, count: 0, work: new Set() });
    return cases.get(caseId);
  };

  // The trial folder's lock for one change, waited for up to ten seconds; one still held then is told as the runner being busy. A lock
  // left by a command that ended without finishing is told as it is, for the owner to remove.
  async function underLock(operation) {
    try { return await withTrialFolderLock(trialDir, operation, { waitMs: lockWaitMs }); }
    catch (error) { throw error?.code === "RUNNER_FOLDER_LOCKED" ? stepError("RUNNER_FOLDER_BUSY") : error; }
  }

  // A piece of journal work is admitted only while its case isn't being deleted, and carries the case's deletion count from then on.
  function admit(caseId) {
    requireOpen();
    return admitSweep(caseId);
  }
  function admitSweep(caseId) {
    if (of(caseId).deleting > 0) throw stepError("RUNNER_JOURNAL_CASE_DELETING");
    return Object.freeze({ caseId, count: of(caseId).count });
  }
  const current = (ticket) => of(ticket.caseId).deleting === 0 && of(ticket.caseId).count === ticket.count;
  function check(ticket) {
    if (!current(ticket)) throw stepError("RUNNER_JOURNAL_CASE_DELETED");
  }

  // Runs a piece of journal work, known to Delete until it ends however it ends: Delete calls `stop` and waits for it.
  async function track(ticket, operation, { stop = () => {}, kind = "journal" } = {}) {
    check(ticket);
    const entry = of(ticket.caseId);
    let settle;
    const work = { stop, settled: new Promise((resolve) => { settle = resolve; }) };
    entry.work.add(work);
    try { return await subprocesses.run({ caseId: ticket.caseId, kind }, operation); }
    finally {
      entry.work.delete(work);
      settle();
    }
  }

  // A step inside the case's queue and, with `lock`, then under the folder's lock; the deletion count is checked in each.
  function inQueue(ticket, operation, { lock = false } = {}) {
    return inCaseQueue(ticket.caseId, async () => {
      check(ticket);
      if (!lock) return operation();
      return underLock(async () => {
        check(ticket);
        return operation();
      });
    });
  }

  function stopAndDrain(running, scope) {
    for (const work of running) {
      try { work.stop(); } catch { /* the work still has its own guard */ }
    }
    let deadline;
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new RuntimeError(JOURNAL_SHUTDOWN_INCOMPLETE_WORDS,
        { code: "RUNNER_JOURNAL_SHUTDOWN_INCOMPLETE" })), 3000);
    });
    return Promise.race([
      Promise.all([subprocesses.drain(scope), ...running.map((work) => work.settled)]),
      timeout
    ]).catch((error) => {
      if (error?.code === "SUBPROCESS_GROUP_STILL_RUNNING") {
        throw new RuntimeError(JOURNAL_WORKER_STILL_RUNNING_WORDS, { code: error.code });
      }
      throw error;
    }).finally(() => clearTimeout(deadline));
  }

  // Stop the case's work before taking its queue. The deletion mark also
  // keeps new journal and reply work out until deletion finishes.
  async function stopForDeletion(caseId) {
    const entry = of(caseId);
    entry.deleting += 1;
    entry.count += 1;
    previews.dropPreview(caseId);
    readings.forget(caseId);
    try {
      await stopAndDrain([...entry.work], { caseId });
    } catch (error) {
      entry.deleting -= 1;
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.deleting -= 1;
    };
  }

  // Rollback still runs when Delete has raised its guard. Delete waits for the tracked import
  // before taking this queue, so cleanup cannot run against a case that Delete has removed.
  const inRollback = (caseId, operation) => inCaseQueue(caseId, () => underLock(operation));
  const accessFor = (caseId, step) => {
    if (typeof createStepAccess !== "function") throw new RuntimeError("The runner's encrypted journal storage is unavailable.", { code: "RUNNER_JOURNAL_READING_UNAVAILABLE" });
    const grant = journalStepGrant(caseId, step);
    return { caseAccessService: createStepAccess(grant.authorizationProvider), authContext: grant.authContext };
  };
  const previews = createJournalPreviews({ trialDir, ownCaseId, granted, admit, track, inQueue, inRollback, check, grantFor: journalStepGrant,
    createStepAccess, parseFile, runCopy, readingBusy: (caseId) => readings.running(caseId), now: () => now().getTime() });

  const readings = createJournalReadingJobs({ trialDir, ownCaseId, granted, admit, admitSweep, current, check, track, inQueue, inRollback, underLock,
    previews, accessFor, runReading, runCopy, workerForReading, subprocesses, now: () => now().getTime() });
  async function sweep(signal) {
    if (typeof createStepAccess === "function") await readings.sweep(signal);
    sweeping = false;
  }

  async function retryStartupSweep() {
    for (let retry = 0; ; retry += 1) {
      try {
        await sweep(sweepStop.signal);
        return;
      } catch (error) {
        if (sweepStop.signal.aborted) return;
        if (retry === SWEEP_BACKOFF_MS.length) {
          sweepFailed = true;
          sweeping = false;
          throw error;
        }
        await delay(SWEEP_BACKOFF_MS[retry], undefined, { signal: sweepStop.signal, ref: false }).catch(() => {});
        if (sweepStop.signal.aborted) return;
      }
    }
  }

  return Object.freeze({
    ...previews,
    read: readings.start,
    stopReading: readings.stop,
    copy: (input) => readings.start(input, { copyOnly: true }),
    status: readings.status,
    sweep,
    startupSweep() { return startupCheck ??= retryStartupSweep(); },
    shutdown() {
      shutdown ??= (async () => {
        closing = "stop";
        sweepStop.abort();
        previews.dropAllPreviews();
        await stopAndDrain([...cases.values()].flatMap((entry) => [...entry.work]));
      })();
      return shutdown;
    },
    async pauseForClosing(action) {
      if (closing) return false;
      closing = action;
      try { await readings.pauseReadings(); }
      catch (error) { closing = null; throw error; }
      return true;
    },
    reopen() { closing = null; },
    cancel(input) {
      requireOpen();
      return input.previewId !== undefined || input.uploadId !== undefined ? previews.cancel(input) : readings.cancel(input);
    },
    admit,
    check,
    current,
    track,
    inQueue,
    underLock,
    stopForDeletion,
    deleting: (caseId) => of(caseId).deleting > 0,
    // What the People tab shows, read from the list now (design, section 2).
    async people() {
      return runnerPeopleView({ ownCaseId, list: await readRunnerClients(trialDir), grantedCaseIds: granted });
    },
    // 4.2: under the folder's lock alone, as the command does (a new client has no case yet, so no queue).
    addClient({ label } = {}) {
      requireOpen();
      return underLock(() => addRunnerClientLocked({ trialDir, label, now }));
    },
    // 4.3: the list changes under the folder's lock alone: the gate reads the consents at every retrieval and before every output. The
    // page's confirmation names the consent revision it showed.
    async recordConsent({ caseId, action, parts, words = null, revision = null } = {}) {
      if (action !== "withdraw") requireOpen();
      if (action === "confirm" && (typeof revision !== "string" || !/^[0-9a-f]{16}$/u.test(revision))) throw new ValidationError("A confirmation names the consent it was asked on.");
      let drained;
      const result = await underLock(async () => {
        const updated = await recordRunnerConsentLocked({ trialDir, ownCaseId, caseId, action, parts, words, revision: action === "confirm" ? revision : null, now });
        if (action === "withdraw" && updated.changed) {
          readings.withdraw(caseId);
          if (parts.includes("journal")) {
            previews.dropPreview(caseId, new RuntimeError("This person's journal consent was withdrawn.", { code: "RUNNER_JOURNAL_CONSENT" }));
          }
          // Start the stop under the lock. Let cleanup take the folder lock
          // again before waiting for the stopped work.
          drained = stopAndDrain([...of(caseId).work], { caseId, kinds: ["journal", "preview"] });
          void drained.catch(() => {});
        }
        return updated;
      });
      await drained;
      return result;
    }
  });
}
