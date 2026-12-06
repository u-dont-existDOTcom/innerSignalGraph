import { epochChanged } from "./journal-access.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createSubprocessRegistry } from "../core/subprocess.mjs";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { PRIVATE_CASE_SCOPES } from "../storage/private-case-access.mjs";
import { loadRunnerRules, runnerTrialDirectory } from "./released-rules.mjs";
import { RUNNER_LOG_FILE, createRunnerLogWriter, runnerClientLogFile, runnerLogFromRecord } from "./run-log.mjs";
import { forgetClientCopy, removeClientJournalFolder } from "./clients.mjs";
import { createTrialFolderLockTracker } from "./folder-lock.mjs";
import { runnerTurnDetailsFromRecord } from "./turn-details.mjs";
import { projectRunnerEpoch } from "./epoch-view.mjs";
import { createPrivateTherapyTurnController } from "../supervisor/private-therapy-turn-controller.mjs";
import { cutRuleParts } from "./rule-parts.mjs";
import { DEFAULT_RUNNER_SETTINGS, createRunnerTrialRuntime } from "./runtime.mjs";
import { JOURNAL_SEARCH_TIMEOUT_MS, createRunnerJournalGate } from "./journal-gate.mjs";
import { RUNNER_TRIAL_SETTING, createRunnerWorkerFactory, loadRunnerTrialSettings, runnerArrangement } from "./settings.mjs";
import { createRunnerWorkGate } from "./work-gate.mjs";
import { withinRunnerShutdownDeadline } from "./journal-work-status.mjs";
import { createRunnerJournalSteps, createTrackedRunnerJournalAccess } from "./journal-steps.mjs";

// What the server builds when INNER_SIGNAL_RUNNER_TRIAL is on (docs/superpowers/specs/2026-11-21-runner-trial-design.md, sections
// 8 and 11): the turn controller over the trial's runtime, and the hub that carries the runtime's events to the page's stream.

// The events the page may see, each with only its own fields: the step being worked on, the provisional reply, that the
// emergency line was put into the conversation, and that the turn was closed without a reply.
const EVENT_FIELDS = Object.freeze({
  status: Object.freeze(["step"]),
  provisional: Object.freeze(["text"]),
  emergency_line: Object.freeze(["reason"]),
  closed: Object.freeze(["kind", "reason"])
});

export function runnerEventLine(event) {
  if (!event || typeof event !== "object" || !Object.hasOwn(EVENT_FIELDS, event.type)) return null;
  const line = { type: event.type };
  for (const field of EVENT_FIELDS[event.type]) if (typeof event[field] === "string") line[field] = event[field];
  return line;
}

// How long a client's deletion waits for the trial folder's lock, as the commands do.
const DELETE_LOCK_WAIT_MS = 10_000;

// A deletion's steps after the vault's, whose case is gone by then: each is tried whatever became of the others, and one that fails is
// named by its code, never raised. The result carries the codes (`cleanup_left`) when there are any.
async function clearOrName(left, code, step) {
  try { await step(); } catch { left.push(code); }
}
const withCleanupLeft = (deleted, left) => (left.length ? Object.freeze({ ...deleted, cleanup_left: Object.freeze([...(deleted?.cleanup_left ?? []), ...left]) }) : deleted);

// Keyed by case id and runtime turn id together: the page chooses its turn id, so two cases may use the same one, and a case's
// events must never reach another case's stream. Nothing is kept: an event with no listener is dropped, and a listener that
// throws never stops a turn.
const hubKey = (caseId, runtimeTurnId) => (typeof caseId === "string" && caseId && typeof runtimeTurnId === "string" && runtimeTurnId ? JSON.stringify([caseId, runtimeTurnId]) : null);

export function createRunnerEventHub() {
  const listeners = new Map();
  return Object.freeze({
    publish(caseId, runtimeTurnId, event) {
      const current = listeners.get(hubKey(caseId, runtimeTurnId));
      if (!current) return;
      for (const listener of [...current]) {
        try { listener(event); } catch { /* a page's stream never stops a turn */ }
      }
    },
    subscribe(caseId, runtimeTurnId, listener) {
      const key = hubKey(caseId, runtimeTurnId);
      if (!key || typeof listener !== "function") throw new ValidationError("A runner event listener needs a case id, a runtime turn id and a function.");
      let current = listeners.get(key);
      if (!current) {
        current = new Set();
        listeners.set(key, current);
      }
      current.add(listener);
      return () => {
        current.delete(listener);
        if (current.size === 0 && listeners.get(key) === current) listeners.delete(key);
      };
    },
    listenerCount(caseId, runtimeTurnId) {
      return listeners.get(hubKey(caseId, runtimeTurnId))?.size ?? 0;
    }
  });
}

export function isRunnerEventHub(value) {
  return Boolean(value) && typeof value.publish === "function" && typeof value.subscribe === "function";
}

// The trial's controller. Rule parts are cut once, here, from the served protocol; settings come from the environment through
// loadConfig unless given. `workerFor`, `parts`, `settings` and `now` are for tests, which use stand-in workers. The plan kept for
// next time is on only when INNER_SIGNAL_RUNNER_KEPT_PLAN is (config.runnerKeptPlanEnabled; design, section 9), the crisis
// reader's number_now only when INNER_SIGNAL_RUNNER_NUMBER_NOW is (config.runnerNumberNowEnabled; design, section 9b), and the
// owner's fixed message after the plan's limit, a lapsed sign-in or the time only when INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_FAILURE
// is (config.runnerFixedMessageOnFailureEnabled; design, section 7), with INNER_SIGNAL_OWNER_FALLBACK on too, and after every other
// failure as well only when INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_ANY_FAILURE is too (config.runnerFixedMessageOnAnyFailureEnabled).
// `clientCaseIds`: the clients' cases the start script gave a grant (the design for clients, point 2); each has its own run log file
// and journal folder, which "Delete this case" removes with the case.
export function createRunnerTrialController({ privateCaseSource, config = {}, clientCaseIds = [], settings = null, parts = null, workerFor = null, events = null, now = undefined,
  createJournalStepAccess = null, subprocesses = createSubprocessRegistry() } = {}) {
  if (!privateCaseSource) {
    throw new RuntimeError(`${RUNNER_TRIAL_SETTING} is on, but encrypted private case storage isn't configured: the runner trial needs a vault of its own.`, { code: "BAD_CONFIG" });
  }
  const hub = events ?? createRunnerEventHub();
  if (!isRunnerEventHub(hub)) throw new ValidationError("The runner trial needs an event hub.");
  const trialSettings = settings ?? loadRunnerTrialSettings({ settingsPath: config.runnerTrialSettingsPath ?? null, claudeConfigDir: config.runnerClaudeConfigDir ?? null });
  const rules = loadRunnerRules(config);
  const runnerConfig = { rules: rules.runnerRules, arrangement: runnerArrangement(trialSettings) };
  // Response evidence for the trial (INNER_SIGNAL_RESPONSE_EVIDENCE, --response-evidence; pull request 241 and the design for clients,
  // point 6): every turn is checked against the sources it rests on, by the whole checker. With clients, their journals reach a turn
  // only through the journal gate (consent, a published session_use copy, a matching cold-test receipt). Off, nothing changes.
  const evidenceOn = config.responseEvidenceEnforced === true;
  const runnerJournalUseEnabled = config.runnerJournalUseEnabled === true;
  if (evidenceOn && (trialSettings.runtime?.checkerMode ?? DEFAULT_RUNNER_SETTINGS.checkerMode) !== "whole") {
    throw new RuntimeError("Response evidence in the runner trial needs the whole checker (checkerMode whole), which reviews each reply against its sources.", { code: "BAD_CONFIG" });
  }
  const trialDirectory = runnerTrialDirectory(config);
  const clientCases = new Set(clientCaseIds);
  const ownCase = (caseId) => caseId === config.runnerTrialCaseId && !clientCases.has(caseId);
  const folderLocks = createTrialFolderLockTracker();
  const journalAccess = trialDirectory ? createTrackedRunnerJournalAccess(trialDirectory, folderLocks) : null;
  const journalFor = (caseId) => ownCase(caseId) ? null : journalAccess;
  // The gate exists whenever there are clients, so a case that read its journal stops when the gate closes even with response
  // evidence off; the reader is attached only when both evidence and journal use are on.
  const journalGate = clientCases.size > 0 && trialDirectory && typeof privateCaseSource.inspectJournalCorpus === "function"
    ? createRunnerJournalGate({ trialDir: trialDirectory, caseAccessService: privateCaseSource, access: journalAccess })
    : null;
  const tracksPagePublication = (caseId) => Boolean(journalGate && clientCases.has(caseId));
  const runtime = createRunnerTrialRuntime({
    privateCaseSource,
    parts: parts ?? cutRuleParts(rules.protocol),
    workerSettings: trialSettings.workers,
    settings: trialSettings.runtime,
    workerFor: workerFor ?? createRunnerWorkerFactory(trialSettings, { claudeCommand: config.claudeCommand ?? "claude", codexCommand: config.codexCommand ?? "codex" }),
    ownerFallbackEnabled: config.ownerFallbackEnabled === true,
    keptPlanEnabled: config.runnerKeptPlanEnabled === true,
    numberNowEnabled: config.runnerNumberNowEnabled === true,
    fixedMessageOnFailureEnabled: config.runnerFixedMessageOnFailureEnabled === true,
    fixedMessageOnAnyFailureEnabled: config.runnerFixedMessageOnAnyFailureEnabled === true,
    journalGate,
    tracksPagePublication,
    trialDir: trialDirectory,
    onEvent: hub.publish,
    now
  });
  const loadExisting = async (caseId, authContext) => {
    try {
      return await (typeof privateCaseSource.loadPrivateRuntimeCase === "function" ? privateCaseSource.loadPrivateRuntimeCase(caseId, authContext) : privateCaseSource.load(caseId));
    } catch (error) { if (error?.code === "PRIVATE_CASE_NOT_FOUND") return null; throw error; }
  };
  // The vault removes a case's file before its own last steps (what else names the case, then the syncs), so its deletion can fail with the
  // case gone already: that is found by loading the case, never by the error. A case that's gone is deleted, with the vault's own cleanup
  // named among what's left (deleting again finishes it); how much the vault had removed by then isn't known. Short of that certainty
  // (the case is still there, or can't be looked at), and for a caller the vault refused, whose request deleted nothing, the error stands.
  const goneAllTheSame = async (error, caseId, authContext) => {
    if (error?.code === "PRIVATE_CASE_ACCESS_DENIED") return false;
    try { return await loadExisting(caseId, authContext) === null; } catch { return false; }
  };
  const deleteFromVault = async (caseId, ...rest) => {
    try { return await privateCaseSource.deletePrivateCase(caseId, ...rest); } catch (error) {
      if (!(await goneAllTheSame(error, caseId, ...rest))) throw error;
      return withCleanupLeft({ case_id: caseId, case_file_removed: true }, ["VAULT_CLEANUP"]);
    }
  };
  // "Delete this case" of a client, once it's its turn in the case's queue: under the trial folder's lock, which every command takes, the
  // case and its journal copies go from the vault; then the client list names neither the copy nor the server case it came from, so a
  // cold test still running stops and another server case can be theirs; and their journal folder goes (their key for journal copies, their
  // copy's cold-test receipt and its test's marker). While the vault hasn't finished (VAULT_CLEANUP: a power cut could bring the case and
  // its copies back), the list keeps the server case, so no other client's copy can come from it; a Delete the vault finishes lets it go.
  // Without the lock nothing is deleted. Once the case is gone from the vault it is deleted, whatever becomes of the rest: what couldn't be
  // cleared is named in the result, and deleting again clears it (the vault's deletion finds nothing of the case any more and goes on). A
  // deletion that fails is told by the vault's own error, which also names the lock when that can't be let go either. The owner's own case
  // has the vault's part alone.
  const deletionScope = new AsyncLocalStorage();
  const deletingSource = Object.create(privateCaseSource, { deletePrivateCase: { value: async (caseId, ...rest) => {
    const access = journalFor(caseId);
    if (!access) return deleteFromVault(caseId, ...rest);
    const attempt = deletionScope.getStore();
    let deleted;
    const left = [];
    try {
      await access.finishDeletion(caseId, attempt.generation, async (retire) => {
        deleted = await deleteFromVault(caseId, ...rest);
        const keepSource = deleted?.cleanup_left?.includes("VAULT_CLEANUP") === true;
        if (clientCases.has(caseId)) {
          await clearOrName(left, "JOURNAL_LIST", () => forgetClientCopy(trialDirectory, caseId, { keepSource }));
          await clearOrName(left, "JOURNAL_FOLDER", () => removeClientJournalFolder(trialDirectory, caseId));
        }
        if (!keepSource && left.length === 0) await clearOrName(left, "JOURNAL_DELETE_FENCE", async () => {
          await retire();
          attempt.completed = true;
        });
      }, { waitMs: DELETE_LOCK_WAIT_MS });
    } catch (error) {
      if (deleted && error?.code === "RUNNER_FOLDER_LOCK_LEFT") return withCleanupLeft(deleted, [...left, "FOLDER_LOCK"]);
      throw error;
    }
    return withCleanupLeft(deleted, left);
  } } });
  // The runtime retries each worker itself (never after a plan limit, a lapsed sign-in or a refusal), so the controller tries once.
  const controller = createPrivateTherapyTurnController({ privateCaseSource: deletingSource, modelRuntime: runtime, runnerConfig, maximumInvocationAttempts: 1,
    ...(evidenceOn ? { responseEvidence: { enforced: true, journalTimeoutMs: JOURNAL_SEARCH_TIMEOUT_MS } } : {}),
    ...(evidenceOn && journalGate && runnerJournalUseEnabled ? { journalEvidenceProvider: journalGate } : {}) });
  // What the page's Restart and Stop wait for (src/runner-trial/work-gate.mjs): every turn, reconcile and deletion is counted from the
  // moment it is admitted, its wait in the case's queue included, until it ends; once the gate closes for one of them, no new one starts.
  // One gate for the controller, so both of the server's listeners (src/server/listen-loopback.mjs) count into it.
  const workGate = createRunnerWorkGate();
  // The journal steps' service (src/runner-trial/journal-steps.mjs; design of 26 Nov 2026, 4.1): only with the trial's folder, over the
  // case's queue of this controller.
  const journalSteps = trialDirectory ? createRunnerJournalSteps({ trialDir: trialDirectory, ownCaseId: config.runnerTrialCaseId ?? null, grantedCaseIds: [...clientCases],
    inCaseQueue: controller.inCaseQueue, createStepAccess: createJournalStepAccess, subprocesses, folderLocks, journalAccess,
    isClosing: () => workGate.state() !== "open", runCopy: (operation) => workGate.run("copy", operation), drainWork: workGate.drain }) : null;
  let shutdown;
  const logWriters = new Map();
  const logWriterFor = (caseId) => {
    const fileName = clientCases.has(caseId) ? runnerClientLogFile(caseId) : RUNNER_LOG_FILE;
    if (!logWriters.has(fileName)) logWriters.set(fileName, createRunnerLogWriter({ directory: trialDirectory, fileName, runnerRules: runnerConfig.rules, arrangement: runnerConfig.arrangement, loadRecord: loadExisting }));
    return logWriters.get(fileName);
  };
  const logWriter = logWriterFor(config.runnerTrialCaseId ?? null);
  const runReply = (input, operation, { publish } = {}) => workGate.run("reply", () => {
    const access = journalFor(input.caseId);
    const admission = access ? journalSteps.admit(input.caseId) : null;
    const checkAdmission = admission ? () => journalSteps.check(admission) : undefined;
    return subprocesses.run({ caseId: input.caseId, kind: "reply" }, async () => {
      let logScheduled = false;
      let epochRefused = false;
      // Register the deferred log before a page can read the response and
      // flush it. Keep its deferred read outside the page's case-open guard.
      const scheduleLog = AsyncLocalStorage.bind(() => {
        if (logScheduled) return;
        logScheduled = true;
        logWriterFor(input.caseId).schedule(input.caseId, input.authContext);
      });
      try {
        const request = { ...input, checkAdmission, ...(access ? {} : { admittedJournalTicket: null }) };
        if (access || publish) {
          // A withdrawal and reconfirmation cannot interleave between the
          // deletion generation and the page's original consent ticket.
          const requireEpoch = Boolean(access && input.requireEpoch);
          const { fence, admittedJournalTicket, caseEpoch } = access
            ? await access.lock(async () => {
              const caseEpoch = await access.caseEpoch(input.caseId, { checkDeletion: checkAdmission });
              if (requireEpoch && input.epoch !== caseEpoch.epoch) {
                epochRefused = true;
                throw epochChanged();
              }
              return {
                caseEpoch,
                fence: await access.admitDeletionFence(input.caseId, checkAdmission),
                admittedJournalTicket: await runtime.admitReplyConsent(input.caseId, checkAdmission)
              };
            }) : { admittedJournalTicket: request.admittedJournalTicket };
          const withEpoch = (work) => access
            ? access.withCaseEpoch(input.caseId, caseEpoch.epoch, work)
            : work();
          const commitPublication = (send) => withEpoch(() => {
            checkAdmission?.();
            return send();
          });
          const publishWithLog = (payload) => {
            checkAdmission?.();
            scheduleLog();
            return publish({ ...payload, ...(caseEpoch ? { epoch: caseEpoch.epoch } : {}) });
          };
          const run = () => operation({ ...request, admittedJournalTicket, caseEpoch,
            ...(publish ? { commitPublication, publish: publishWithLog } : {}),
            beginInEpoch: withEpoch });
          return await (fence ? fence.readCase(run) : run());
        }
        const result = await operation(request);
        checkAdmission?.();
        return result;
      }
      finally { if (!epochRefused) scheduleLog(); }
    });
  });
  const readForPage = async ({ caseId, authContext }, project, publish) => {
    const access = journalFor(caseId);
    const read = async () => {
      const current = await access?.caseEpoch(caseId);
      const record = current?.withdrawn ? null : await loadExisting(caseId, authContext);
      const result = project(projectRunnerEpoch(caseId, record, current?.binding));
      if (!publish) return result;
      return publish(result && current ? { ...result, epoch: current.epoch } : result);
    };
    return access ? access.lock(read) : read();
  };
  const loggedController = Object.freeze({
    ...controller,
    workGate,
    tracksPagePublication,
    run: (input) => runReply(input, (request) => controller.run(request)),
    reconcile: (input) => runReply(input, (request) => controller.reconcile(request)),
    runForPage: (input, publish) => runReply(input, (request) => controller.run(request), { publish }),
    // Includes the queue wait, kept-plan expiry and the page's actual publication.
    reconcileForPage: (input, publish) => runReply(input, (request) => controller.reconcile(request), { publish }),
    shutdown() {
      shutdown ??= withinRunnerShutdownDeadline(journalSteps ? journalSteps.shutdown() : Promise.all([workGate.drain(), subprocesses.drain()]));
      return shutdown;
    },
    // What the runtime remembers of the case and its own run log go with it (a client's place on the list and journal folder go in
    // deletingSource above). Delete wins (design of 26 Nov 2026, 4.1 and 4.10): the case's journal work is stopped and waited for before
    // the case's queue is taken, and none is admitted until the deletion is over.
    async deleteCase(input) {
      return workGate.run("deletion", async () => {
        const access = journalFor(input.caseId);
        const attempt = { generation: null, completed: !access };
        if (access && input.epoch !== undefined) {
          // Reject an already stale page before raising the local Delete mark. The
          // durable write checks again, and a pending Delete can always be retried.
          const current = await access.caseEpoch(input.caseId).catch((error) => {
            if (error?.code !== "RUNNER_JOURNAL_CASE_DELETING") throw error;
            return null;
          });
          if (current && current.epoch !== input.epoch) throw epochChanged();
        }
        const mark = access ? async () => {
          await privateCaseSource.authorizeCase?.(input.caseId, input.authContext, PRIVATE_CASE_SCOPES.WRITE);
          attempt.generation = await access.beginDeletion(input.caseId, { waitMs: DELETE_LOCK_WAIT_MS, expectedEpoch: input.epoch });
        } : undefined;
        const release = access ? await journalSteps.stopForDeletion(input.caseId, mark) : () => {};
        try {
          if (!journalSteps) await subprocesses.drain({ caseId: input?.caseId });
          const deleted = await deletionScope.run(attempt, () => controller.deleteCase(input));
          const left = [];
          await clearOrName(left, "RUNTIME_STATE", () => runtime.forgetCase(input.caseId));
          await clearOrName(left, "RUN_LOG", () => logWriterFor(input.caseId).remove());
          return withCleanupLeft(deleted, left);
        } finally { release(attempt.completed); }
      });
    },
    journalSteps,
    caseEpoch: journalAccess ? (caseId, options) => journalFor(caseId)?.caseEpoch(caseId, options) : undefined,
    withCaseEpoch: journalAccess ? (caseId, expected, operation) => {
      const access = journalFor(caseId);
      return access ? access.withCaseEpoch(caseId, expected, operation) : operation();
    } : undefined,
    // Only with the kept plan on, as the server asks of a controller (src/server/create-server.mjs).
    ...(typeof controller.deleteKeptPlan === "function" ? {
      deleteKeptPlan: (input) => workGate.run("deletion", () => {
        const access = journalFor(input.caseId);
        if (!input.requireEpoch || !access) return controller.deleteKeptPlan(input);
        return controller.inCaseQueue(input.caseId, () => access.withCaseEpoch(input.caseId, input.epoch,
          () => runtime.deleteKeptPlans(input)));
      })
    } : {}),
    runLog: (input, publish) => readForPage(input, runnerLogFromRecord, publish),
    turnDetails: (input, publish) => readForPage(input, (record) => runnerTurnDetailsFromRecord(record, input.turn), publish),
    // At start, each case's log is rewritten from its stored turns: the owner's with the owner's token, each client's with its own.
    startRunLog(authContext, caseAuthContexts = new Map()) {
      if (config.runnerTrialCaseId) logWriter.schedule(config.runnerTrialCaseId, authContext);
      for (const [caseId, context] of caseAuthContexts) if (clientCases.has(caseId)) logWriterFor(caseId).schedule(caseId, context);
    }
  });
  // Every case's log writes queued so far, the owner's and each client's (for a caller that must wait for them, such as a test that
  // then removes the trial folder).
  const flushLogs = async () => { await Promise.all([...logWriters.values()].map((writer) => writer.flush())); };
  return Object.freeze({ controller: loggedController, events: hub, runtime, settings: trialSettings, runnerRules: rules.runnerRules, logWriter, flushLogs, workGate, journalSteps });
}
