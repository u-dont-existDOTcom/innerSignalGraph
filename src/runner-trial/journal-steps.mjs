import { randomBytes } from "node:crypto";
import { createSubprocessRegistry, subprocessSignal } from "../core/subprocess.mjs";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { PRIVATE_CASE_SCOPES, PRIVATE_JOURNAL_PURPOSES } from "../storage/private-case-access.mjs";
import { createTrialFolderLockTracker } from "./folder-lock.mjs";
import { createJournalAccess } from "./journal-access.mjs";
import { COLD_TEST_RULE } from "./cold-test-rule.mjs";
import { runnerCasesView } from "./clients.mjs";
import { JOURNAL_SHUTDOWN_INCOMPLETE_WORDS, JOURNAL_WORKER_STILL_RUNNING_WORDS } from "./journal-work-status.mjs";
import { createJournalPreviews } from "./journal-previews.mjs";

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
  RUNNER_JOURNAL_CASE_DELETING: "This case is being deleted.",
  RUNNER_JOURNAL_CASE_DELETED: "This case was deleted meanwhile: nothing more of it is written."
});

const stepError = (code) => new RuntimeError(JOURNAL_STEP_WORDS[code], { code });

export function createTrackedRunnerJournalAccess(trialDir, folderLocks, lockWaitMs = JOURNAL_STEP_LOCK_WAIT_MS) {
  async function underLock(operation, options) {
    try { return await folderLocks.withLock(trialDir, operation, { waitMs: lockWaitMs, ...options }); }
    catch (error) {
      if (error?.code === "RUNNER_FOLDER_LOCKED") throw stepError("RUNNER_FOLDER_BUSY");
      throw error;
    }
  }
  return createJournalAccess({ trialDir, underLock });
}

export function createRunnerJournalSteps({ trialDir, ownCaseId = null, grantedCaseIds = [], inCaseQueue, lockWaitMs = JOURNAL_STEP_LOCK_WAIT_MS, now = () => new Date(), parseFile, createStepAccess, runCopy = (work) => work(),
  isClosing = () => false, subprocesses = createSubprocessRegistry(), folderLocks = createTrialFolderLockTracker(),
  journalAccess: sharedAccess } = {}) {
  if (typeof trialDir !== "string" || !trialDir) throw new ValidationError("The journal steps need the trial folder.");
  if (typeof inCaseQueue !== "function") throw new ValidationError("The journal steps need the case's queue.");
  const journalAccess = sharedAccess ?? createTrackedRunnerJournalAccess(trialDir, folderLocks, lockWaitMs);
  const granted = Object.freeze([...grantedCaseIds]);
  // Count overlapping attempts separately. A failed drain leaves the case pending even when no attempt is in progress.
  const cases = new Map();
  let shutdown;
  function requireOpen({ duringClosing = false } = {}) {
    if (shutdown || (!duringClosing && isClosing())) throw new RuntimeError("The runner is restarting or stopping.", { code: "RUNNER_CLOSING" });
  }
  const of = (caseId) => {
    if (!cases.has(caseId)) cases.set(caseId, { deleting: 0, pendingDeletion: false, count: 0, work: new Set() });
    return cases.get(caseId);
  };
  const deleting = (caseId) => {
    const entry = cases.get(caseId);
    return Boolean(entry?.deleting || entry?.pendingDeletion);
  };

  // A piece of journal work is admitted only while its case isn't being deleted, and carries the case's deletion count from then on.
  function admit(caseId) {
    requireOpen();
    if (deleting(caseId)) throw stepError("RUNNER_JOURNAL_CASE_DELETING");
    return Object.freeze({ caseId, count: of(caseId).count });
  }
  const current = (ticket) => !deleting(ticket.caseId) && of(ticket.caseId).count === ticket.count;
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
  function inQueue(ticket, operation, { lock = false, signal } = {}) {
    return inCaseQueue(ticket.caseId, async () => {
      check(ticket);
      if (!lock) return operation();
      try {
        return await journalAccess.lock(() => {
          check(ticket);
          return operation();
        }, { signal: subprocessSignal(signal) });
      } catch (error) {
        check(ticket);
        throw error;
      }
    });
  }

  function stopAndDrain(running, scope, waitMs = 3_000) {
    for (const work of running) {
      try { work.stop(); } catch { /* the work still has its own guard */ }
    }
    let deadline;
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new RuntimeError(JOURNAL_SHUTDOWN_INCOMPLETE_WORDS,
        { code: "RUNNER_JOURNAL_SHUTDOWN_INCOMPLETE" })), waitMs);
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
    entry.pendingDeletion = true;
    entry.count += 1;
    previews.dropPreview(caseId);
    try {
      await stopAndDrain([...entry.work], { caseId }, lockWaitMs + 3_000);
    } catch (error) {
      entry.deleting -= 1;
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.deleting -= 1;
      entry.pendingDeletion = false;
    };
  }

  // Rollback still runs when Delete has raised its guard. Delete waits for the tracked import
  // before taking this queue, so cleanup cannot run against a case that Delete has removed.
  const inRollback = (caseId, operation) => inCaseQueue(caseId, () => journalAccess.lock(operation));
  const previews = createJournalPreviews({ trialDir, granted, admit, track, inQueue, inRollback, check, grantFor: journalStepGrant,
    createStepAccess, parseFile, journalAccess, runCopy, now: () => now().getTime() });

  return Object.freeze({
    ...previews,
    shutdown() {
      shutdown ??= (async () => {
        previews.dropAllPreviews();
        try { await stopAndDrain([...cases.values()].flatMap((entry) => [...entry.work])); }
        finally { await folderLocks.drain(); }
      })();
      return shutdown;
    },
    admit,
    check,
    current,
    track,
    inQueue,
    underLock: journalAccess.lock,
    stopForDeletion,
    deleting,
    conversationCases(publish) {
      requireOpen({ duringClosing: true });
      return journalAccess.lock(async () => {
        const { clients } = await journalAccess.clientList();
        const passed = new Set();
        for (const client of clients) {
          if (!granted.includes(client.case_id) || client.journal.corpus_id === null) continue;
          const ticket = await journalAccess.admit(client.case_id, { optional: true }).catch(() => null);
          const receipt = await ticket?.readColdTestReceipt().catch(() => null);
          // A receipt naming another rule or copy does not open the journal.
          if (receipt?.rule === COLD_TEST_RULE.version && receipt.corpus_id === client.journal.corpus_id) passed.add(client.case_id);
        }
        return publish(runnerCasesView({ ownCaseId, clients, grantedCaseIds: granted, receiptsFor: (caseId) => passed.has(caseId) }));
      });
    },
    // What the People tab shows, read from the list now (design, section 2).
    people() {
      requireOpen({ duringClosing: true });
      return journalAccess.people({ ownCaseId, grantedCaseIds: granted });
    },
    // 4.2: under the folder's lock alone, as the command does (a new client has no case yet, so no queue).
    addClient({ label } = {}) {
      requireOpen();
      return journalAccess.addClient({ label, now });
    },
    // 4.3: the list changes under the folder's lock alone: the gate reads the consents at every retrieval and before every output. The
    // page's confirmation names the consent revision it showed.
    async recordConsent({ caseId, action, parts, words = null, revision = null } = {}) {
      const withdrawal = action === "withdraw";
      const admission = withdrawal ? null : admit(caseId);
      if (action === "confirm" && (typeof revision !== "string" || !/^[0-9a-f]{16}$/u.test(revision))) throw new ValidationError("A confirmation names the consent it was asked on.");
      requireOpen({ duringClosing: withdrawal });
      return journalAccess.lock(() => {
        if (admission) check(admission);
        return journalAccess.recordConsent({ caseId, action, parts, words, revision: action === "confirm" ? revision : null, now }, () => {
          if (withdrawal && parts.includes("journal")) {
            previews.dropPreview(caseId, new RuntimeError("This person's journal consent was withdrawn.", { code: "RUNNER_JOURNAL_CONSENT" }));
            // Cleanup can take the lock again after this committed withdrawal releases it.
            void subprocesses.drain({ caseId, kinds: ["preview"] }).catch(() => {});
          }
        });
      });
    }
  });
}
