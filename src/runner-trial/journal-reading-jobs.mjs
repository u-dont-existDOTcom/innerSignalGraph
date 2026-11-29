import { watch } from "node:fs";
import { randomUUID } from "node:crypto";
import { RuntimeError } from "../core/errors.mjs";
import { coldTestReceiptMatchesAt, journalConsentRevision, journalConsentCurrent, journalConsentState, journalConsentWords, readColdTestReceipt, readReadingHeldBack,
  readRunnerClients, RUNNER_CLIENTS_FILE, runnerListEntry, UPLOAD_CORPUS_ID, updateRunnerJournal } from "./clients.mjs";
import { captureJournalConsent } from "./journal-consent-epoch.mjs";
import { JOURNAL_READING_STATUS, JOURNAL_WORKER_STILL_RUNNING_WORDS } from "./journal-work-status.mjs";

const fail = (code, message) => new RuntimeError(message, { code });
const changed = () => fail("RUNNER_JOURNAL_BASE_CHANGED", "This person's journal changed meanwhile. Add the journal again.");
const busy = () => fail("RUNNER_JOURNAL_READING_BUSY", "This person already has a reading or copy in progress.");
const stopped = () => fail("RUNNER_JOURNAL_READING_STOPPED", "The reading is stopped.");
const workerStillRunning = () => fail("SUBPROCESS_GROUP_STILL_RUNNING", JOURNAL_WORKER_STILL_RUNNING_WORDS);
const missing = () => fail("RUNNER_JOURNAL_READING_GONE", "There is no reading for this person.");
const consent = () => fail("RUNNER_JOURNAL_CONSENT_WORDS", "Ask again in the new words before reading a file.");
const badPage = "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID";

const attemptCodes = new Set(["PLAN_LIMIT", "SIGN_IN_NEEDED", "TIMEOUT", "PROVIDER_FAILED", "CODEX_ACTION_TAKEN",
  "PRIVATE_INFERENCE_ISOLATION_UNAVAILABLE", "INVALID_STRUCTURED_OUTPUT", "JOURNAL_SOURCE_TOOL_REFUSED", "INFERENCE_RETRY_LIMIT",
  "RUNNER_JOURNAL_CONSENT_WORDS", "RUNNER_JOURNAL_CONSENT", "RUNNER_JOURNAL_CASE_DELETED", "RUNNER_JOURNAL_FILE_OTHER_CASE",
  "RUNNER_JOURNAL_BASE_CHANGED", "RUNNER_JOURNAL_READING_NO_RETRY", "RUNNER_FOLDER_BUSY", "RUNNER_FOLDER_STALE_LOCK", "RUNNER_JOURNAL_READING_STOPPED",
  "SUBPROCESS_GROUP_STILL_RUNNING", "RUNNER_JOURNAL_CHATGPT_SIGN_IN_NEEDED", "ENOSPC"]);
const safeFailure = (error) => attemptCodes.has(error?.code) || /^JOURNAL_READING_FIRST_[A-Z_]+$/u.test(error?.code ?? "")
  ? error.code : "RUNNER_JOURNAL_READING_KEEP_FAILED";

function expectFirstCopy(journal) {
  if (journal.corpus_id || journal.pending_corpus_id || journal.source_sha256) throw changed();
}

const tombstoneInput = (reference) => ({
  corpusId: reference.corpus_id, expectedGeneration: reference.active_generation, expectedEpoch: reference.visibility_epoch,
  tombstoneId: `tombstone:${randomUUID()}`
});

// Owns the transient attempts. The list owns the durable reading identity, and the corpus
// owns its page ledger. Any attempt must still own both identities at a send or commit.
export function createJournalReadingJobs({ trialDir, ownCaseId, granted, admit, admitSweep, current, check, track, inQueue, inRollback, underLock,
  previews, accessFor, runReading, runCopy, workerForReading, subprocesses, now }) {
  const attempts = new Map();
  const outcomes = new Map();
  const pausedSnapshots = new Map();
  const liveReads = new Set();


  async function person(caseId) {
    const list = await readRunnerClients(trialDir);
    const found = runnerListEntry(list, caseId, { ownCaseId });
    if (!found || found.kind === "own" && caseId !== ownCaseId) throw fail("RUNNER_CASE_UNKNOWN", "This case isn't one of the runner trial's cases.");
    return { list, found, ready: found.kind === "own" || granted.includes(caseId) };
  }

  function endAttempt(attempt, reason) {
    if (!attempt || attempt.controller.signal.aborted) return;
    attempt.controller.abort(reason);
  }

  function forget(caseId) {
    outcomes.delete(caseId);
    pausedSnapshots.delete(caseId);
  }

  function confirmWorkerStopped(caseId) {
    try { subprocesses.confirmStopped({ caseId, kinds: ["journal"] }); }
    catch { throw workerStillRunning(); }
    const outcome = outcomes.get(caseId);
    if (outcome?.code === "SUBPROCESS_GROUP_STILL_RUNNING") outcome.code = "RUNNER_JOURNAL_READING_STOPPED";
  }

  async function pauseReadings() {
    const pending = [...liveReads].filter((attempt) => attempt.kind === "reading");
    for (const attempt of pending) endAttempt(attempt, stopped());
    await Promise.all(pending.map((attempt) => attempt.settled));
    confirmAllWorkersStopped();
  }

  function confirmAllWorkersStopped() {
    try { subprocesses.confirmStopped({ kinds: ["journal"] }); }
    catch { throw workerStillRunning(); }
  }

  async function start({ caseId, previewId, dateOrder, confirmed, mode = "continue" }, { copyOnly = false } = {}) {
    const fresh = previewId !== undefined;
    if (fresh && (confirmed !== true || !["month_first", "day_first"].includes(dateOrder) || mode !== "continue")
      || !fresh && (!["continue", "again"].includes(mode) || dateOrder !== undefined)
      || copyOnly && (fresh || mode !== "continue")) {
      throw fail("VALIDATION_ERROR", "Choose the preview and its date order, or go on with the reading already kept.");
    }
    const ticket = admit(caseId);
    const previous = attempts.get(caseId);
    if (previous) {
      if (!previous.controller.signal.aborted || previous.kind === "copy") throw busy();
      await previous.settled;
      check(ticket);
      admit(caseId);
      if (attempts.has(caseId)) throw busy();
    }
    confirmWorkerStopped(caseId);
    const attempt = { controller: new AbortController(), kind: "reading", started: now(), calls: 0, completedCalls: 0, summaryCalls: 0, callMs: 0, page: null };
    attempts.set(caseId, attempt);
    forget(caseId);
    liveReads.add(attempt);
    const signal = attempt.controller.signal;
    const guard = () => {
      check(ticket);
      if (attempts.get(caseId) !== attempt) throw stopped();
      signal.throwIfAborted();
    };
    const { promise: accepted, resolve: accept, reject } = Promise.withResolvers();
    let reading, epoch, consentWatch;
    let staged = false;
    let claim;
    const heldKeys = new Map();
    let admitted = false;

    async function permitted({ named = true } = {}) {
      guard();
      const state = await person(caseId);
      guard();
      if (!state.ready) throw fail("RUNNER_JOURNAL_NOT_READY", "This person is ready after a restart.");
      if (!journalConsentCurrent(state.found.entry, { words: 2 })) throw consent();
      await epoch?.check();
      const journal = state.found.entry.journal;
      if (named && (journal.reading?.token !== reading.token || journal.upload_claim?.token !== reading.token)) throw missing();
      expectFirstCopy(journal);
      return state;
    }

    // The case queue orders list and corpus reference changes with turns. Immutable
    // object writes use the folder lock only for the guarded commit and never take the queue.
    const readLocked = (fn) => underLock(async () => fn(await permitted()));
    const checkCommit = async () => { await epoch.check(); guard(); };
    const commit = (operation) => epoch.commit(() => operation(checkCommit));
    const queued = (operation) => inQueue(ticket, operation, { lock: true });

    async function claimUpload(list, found, digest) {
      await readingModule.assertUniqueUpload(trialDir, list, caseId, digest);
      claim = { token: reading.token,
        fingerprint: await readingModule.withReadingKey(trialDir, caseId, (key) => readingModule.uploadFingerprint(key, digest)) };
      await updateRunnerJournal(trialDir, list, found, { ...found.entry.journal, upload_claim: claim }, { check: checkCommit });
    }

    async function releaseClaim() {
      if (!claim) return;
      await inRollback(caseId, async () => {
        const { list, found } = await person(caseId);
        const journal = { ...found.entry.journal };
        if (journal.upload_claim?.token !== claim.token) return;
        delete journal.upload_claim;
        await updateRunnerJournal(trialDir, list, found, journal);
      });
    }

    async function tombstonePublication(candidate, access) {
      if (!candidate) return;
      await inRollback(caseId, async () => {
        const { found } = await person(caseId);
        if ([found.entry.journal.corpus_id, found.entry.journal.pending_corpus_id].includes(reading.corpus_id)) return;
        const { reference } = await access.caseAccessService.inspectJournalCorpus(caseId, reading.corpus_id, readingModule.READING_READBACK, access.authContext);
        if (reference?.active_generation === candidate.generation && reference.manifest_object_id === candidate.manifestObjectId) {
          const erase = accessFor(caseId, "tombstone");
          await erase.caseAccessService.tombstoneJournalCorpus(caseId, tombstoneInput(reference), erase.authContext);
        }
      });
    }

    let readingModule;
    async function copy(access) {
      let candidate = null;
      let named = false;
      const { caseAccessService: service, authContext: auth } = access;
      attempt.kind = "copy";
      try {
        const signingKey = await readingModule.readReadingKey(trialDir, caseId);
        let built, uploadDigest, shortenedPages;
        try {
          built = await service.withJournalCorpus(caseId, reading.corpus_id, readingModule.READING_STORAGE, async ({ corpusStore, reference }) => {
            guard();
            if (reference.active_generation !== null || reference.visibility_epoch !== 0) throw changed();
            const { pages, observations, uploadDigest: digest, shortenedPages: shortened } = await readingModule.verifyStoredReading(corpusStore, reading, signingKey, guard);
            uploadDigest = digest;
            shortenedPages = shortened;
            await readLocked(() => guard());
            const { buildJournalUploadCopy } = await import("../journal-import/journal-upload.mjs");
            const store = epoch.protectStore(corpusStore, { signal, beforeCommit: guard });
            return buildJournalUploadCopy({ store, caseId, reading, pages, observations });
          }, auth);
        } finally { signingKey.fill(0); }
        await queued(async () => {
          const { list } = await permitted();
          await readingModule.assertUniqueUpload(trialDir, list, caseId, uploadDigest);
          guard();
          candidate = { generation: built.generation, manifestObjectId: built.manifestObjectId };
          const publication = await epoch.commitLocked(() => service.publishJournalGeneration(caseId, {
            corpusId: reading.corpus_id, ...candidate, expectedVisibilityEpoch: 0
          }, auth));
          candidate.epoch = publication.visibility_epoch;
        });
        const { verifyJournalCopy } = await import("../journal-import/journal-copy.mjs");
        const verified = await verifyJournalCopy({
          ...access, caseId, corpusId: reading.corpus_id, ...built, publication: candidate, fileCopy: true, check: guard
        });
        await queued(async () => {
          const { list, found } = await permitted();
          await readingModule.assertUniqueUpload(trialDir, list, caseId, uploadDigest);
          const { reference } = await service.inspectJournalCorpus(caseId, reading.corpus_id, readingModule.READING_READBACK, auth);
          if (reference?.active_generation !== candidate.generation || reference.manifest_object_id !== candidate.manifestObjectId
            || reference.visibility_epoch !== candidate.epoch) throw changed();
          const journal = { ...found.entry.journal, corpus_id: reading.corpus_id,
            uploads: [...new Set([...(found.entry.journal.uploads ?? []), claim.fingerprint])],
            copy_counts: { pages: reading.pages, passages: verified.passages_verified, ...(shortenedPages ? { shortenedPages } : {}) } };
          delete journal.reading;
          delete journal.upload_claim;
          await updateRunnerJournal(trialDir, list, found, journal, { check: checkCommit, onRenamed: () => {
            named = true;
            claim = null;
          } });
        });
      } catch (error) {
        if (!named) {
          await tombstonePublication(candidate, access);
          throw error;
        }
        // After the list rename the copy is owned by the list, including when a
        // directory sync or lock release fails. The startup sweep reconciles a crash.
        outcomes.set(caseId, { warning: "RUNNER_JOURNAL_READING_KEEP_FAILED" });
      }
    }

    async function work() {
      readingModule = await import("./journal-reading.mjs");
      const access = accessFor(caseId, "copy");
      let claimed, pages;
      await queued(async () => {
        const { found, list } = await permitted({ named: false });
        epoch = captureJournalConsent({ trialDir, entry: found.entry, underLock, changed: consent });
        if (!fresh) {
          reading = found.entry.journal.reading;
          if (!reading) throw missing();
          const digest = await access.caseAccessService.withJournalCorpus(caseId, reading.corpus_id, readingModule.READING_READBACK,
            ({ corpusStore }) => readingModule.readReadingUploadDigest(corpusStore, reading), access.authContext);
          await claimUpload(list, found, digest);
          return;
        }
        if (found.entry.journal.reading) throw busy();
        claimed = previews.getPreview(ticket, previewId, journalConsentRevision(found.entry));
        if (claimed.base) throw fail("RUNNER_JOURNAL_ADD_MORE_LATER", "Add more comes with the next build.");
        const selected = claimed.readings[dateOrder];
        if (!selected?.length) throw fail("VALIDATION_ERROR", "Choose a date order with pages to read.");
        const heldBack = await readReadingHeldBack(trialDir, caseId);
        await readingModule.ensureReadingKey(trialDir, caseId);
        await readingModule.withReadingKey(trialDir, caseId, (key) => {
          pages = selected.map((page) => page.heldBack || page.unavailable || !heldBack.size ? page : {
            ...page, heldBack: readingModule.pageHoldDigests(page, dateOrder).flatMap((digest) => readingModule.readingHoldCandidates(key, digest))
              .map((digest) => heldBack.get(digest)).find(Boolean) ?? null
          });
          reading = readingModule.newReading(claimed, pages, dateOrder, key);
        });
        await claimUpload(list, found, claimed.sourceSha256);
        staged = true;
        await epoch.commitLocked(() => readingModule.createReadingCorpus(access, caseId, reading));
      });
      // The page withdraws in this process. The command atomically replaces the list from another process.
      consentWatch = watch(trialDir, { persistent: false }, (_event, filename) => {
        if (filename === null || filename === RUNNER_CLIENTS_FILE) void epoch.check().catch(() => endAttempt(attempt, consent()));
      });
      consentWatch.on("error", () => endAttempt(attempt, consent()));
      await epoch.check();
      const { caseAccessService: service, authContext: auth } = access;
      if (claimed) {
        const beforeCommit = () => {
          guard();
          if (previews.getPreview(ticket, previewId, epoch.revision) !== claimed) throw changed();
        };
        await service.withJournalCorpus(caseId, reading.corpus_id, readingModule.READING_STORAGE,
          ({ corpusStore }) => readingModule.withReadingKey(trialDir, caseId, (key) =>
            readingModule.storeReadingPages(epoch.protectStore(corpusStore, { signal, beforeCommit }), reading, pages, claimed.sourceSha256, guard, key, signal)), auth);
        await queued(async () => {
          const { list, found } = await permitted({ named: false });
          if (found.entry.journal.reading || previews.getPreview(ticket, previewId, journalConsentRevision(found.entry)) !== claimed) throw changed();
          await readingModule.assertUniqueUpload(trialDir, list, caseId, claimed.sourceSha256);
          await updateRunnerJournal(trialDir, list, found, { ...found.entry.journal, reading }, {
            check: checkCommit, onRenamed: () => {
              staged = false;
              previews.discardPreview({ caseId, previewId });
            }
          });
        });
        claimed = null;
        pages = null;
      }

      const reference = await service.inspectJournalCorpus(caseId, reading.corpus_id, readingModule.READING_READBACK, auth);
      guard();
      if (!reference.reference) throw fail(badPage, "The stored reading is missing.");
      if (reference.reference.visibility_epoch !== 0 || reference.reference.active_generation) throw changed();
      if (copyOnly) {
        const hasReceipts = await service.withJournalCorpus(caseId, reading.corpus_id, readingModule.READING_READBACK,
          ({ corpusStore }) => readingModule.readReadingObject(corpusStore, readingModule.READING_RECEIPTS), auth);
        if (!hasReceipts) throw fail("RUNNER_JOURNAL_READING_NOT_COMPLETE", "Every page must be read before a copy can be built.");
      }
      guard();
      admitted = true;
      accept({ accepted: true });
      const complete = copyOnly || await service.withJournalCorpus(caseId, reading.corpus_id, readingModule.READING_STORAGE, ({ corpusStore }) =>
        readingModule.runJournalReading({
          store: epoch.protectStore(corpusStore, { signal, beforeCommit: guard }), trialDir, caseId, reading, worker: workerForReading, mode, signal, check: guard,
          withSend: (page, send) => readLocked(async () => {
            if (page) {
              const heldBack = await readReadingHeldBack(trialDir, caseId);
              if (heldBack.size) {
                if (!heldKeys.has(page.pageNumber)) {
                  const digests = await readingModule.withReadingKey(trialDir, caseId, (key) => readingModule.pageHoldDigests(page, reading.date_order)
                    .flatMap((digest) => readingModule.readingHoldCandidates(key, digest)));
                  heldKeys.set(page.pageNumber, digests);
                }
                const reason = heldKeys.get(page.pageNumber).map((digest) => heldBack.get(digest)).find(Boolean);
                if (reason) throw Object.assign(readingModule.readingFailure("JOURNAL_SOURCE_TOOL_REFUSED"), { heldBack: reason });
              }
            }
            guard();
            await send?.();
          }), commit,
          callStarted(page) { attempt.calls += 1; attempt.page = page; attempt.sentAt = now(); },
          callEnded(completed) {
            if (attempt.sentAt !== undefined) {
              attempt.callMs += now() - attempt.sentAt;
              attempt.completedCalls += 1;
              if (completed && attempt.page === null) attempt.summaryCalls += 1;
            }
            delete attempt.sentAt;
            attempt.page = null;
          },
          progress: (view) => { attempt.progress = view; }
        }), auth);
      guard();
      if (complete) await runCopy(() => copy(access));
      else outcomes.set(caseId, { token: reading.token, pending: true, progress: attempt.progress, calls: attempt.calls, elapsed: now() - attempt.started });
    }

    let refused;
    const monitored = () => runReading(work).catch((error) => {
      if (attempts.get(caseId) === attempt && current(ticket)) {
        outcomes.set(caseId, { token: reading?.token, code: safeFailure(error), progress: attempt.progress, calls: attempt.calls, elapsed: now() - attempt.started });
      }
      if (!admitted) refused = Object.hasOwn(JOURNAL_READING_STATUS, error?.code) || String(error?.code).startsWith("RUNNER_")
        || error?.code === "VALIDATION_ERROR" ? error : fail("RUNNER_JOURNAL_READING_KEEP_FAILED", "The runner couldn't keep the reading.");
    }).finally(async () => {
      consentWatch?.close();
      try {
        await releaseClaim();
        if (staged) await inRollback(caseId, async () => {
          const erase = accessFor(caseId, "tombstone");
          const { reference } = await erase.caseAccessService.inspectJournalCorpus(caseId, reading.corpus_id,
            { requiredScope: "case:write", requiredPurpose: "delete" }, erase.authContext);
          if (reference?.active_generation === null && reference.visibility_epoch === 0) {
            await erase.caseAccessService.discardUnnamedJournalCopy(caseId, {
              corpusId: reading.corpus_id, expectedGeneration: null, expectedEpoch: 0, expectedManifest: reference.manifest_object_id
            }, erase.authContext);
          }
        });
      } catch {
        outcomes.set(caseId, { token: reading?.token, code: "RUNNER_JOURNAL_READING_KEEP_FAILED" });
      } finally {
        if (attempts.get(caseId) === attempt) attempts.delete(caseId);
        liveReads.delete(attempt);
      }
    });
    attempt.settled = track(ticket, monitored, { stop: () => endAttempt(attempt, stopped()) });
    void attempt.settled.then(() => { if (refused) reject(refused); }, reject);
    return accepted;
  }

  async function changeAttempt({ caseId }, cancel) {
    const ticket = admit(caseId);
    const attempt = await inQueue(ticket, async () => {
      const { list, found } = await person(caseId);
      const reading = found.entry.journal.reading;
      const attempt = attempts.get(caseId);
      if (!reading && !attempt) throw missing();
      if (!cancel && attempt?.kind === "copy") throw busy();
      endAttempt(attempt, stopped());
      if (cancel && (reading || found.entry.journal.upload_claim)) {
        const journal = { ...found.entry.journal };
        delete journal.reading;
        delete journal.upload_claim;
        await updateRunnerJournal(trialDir, list, found, journal, { check: () => check(ticket) });
      }
      if (cancel) forget(caseId);
      return attempt;
    }, { lock: true });
    // The stopped worker can still be unwinding a write that needs the queue or lock.
    if (!cancel) {
      await attempt?.settled;
      confirmWorkerStopped(caseId);
    }
    return cancel ? { cancelled: true } : { stopped: true };
  }

  async function status({ caseId }) {
    const ticket = admit(caseId);
    const { found, ready } = await person(caseId);
    check(ticket);
    const journal = found.entry.journal;
    const reading = journal.reading;
    const attempt = attempts.get(caseId);
    const outcome = outcomes.get(caseId);
    let tested = false;
    const receipt = journal.corpus_id && await readColdTestReceipt(trialDir, caseId, journal.corpus_id);
    if (receipt && ready) {
      try {
        const { caseAccessService, authContext } = accessFor(caseId, "preview");
        const { SESSION_USE_READER_VERSION } = await import("../journal-import/response-evidence-journal.mjs");
        const { reference } = await caseAccessService.inspectJournalCorpus(caseId, journal.corpus_id,
          { requiredScope: "case:read", requiredPurpose: "session_use" }, authContext);
        tested = Boolean(reference?.active_generation && await coldTestReceiptMatchesAt(receipt, { trialDir, caseId, corpusId: journal.corpus_id,
          generation: reference.active_generation, manifestObjectId: reference.manifest_object_id, visibilityEpoch: reference.visibility_epoch,
          readerVersion: SESSION_USE_READER_VERSION }));
      } catch { /* an unreadable receipt cannot open the gate */ }
    }
    check(ticket);
    const view = { consent: journalConsentState(found.entry), words: journalConsentWords(found.entry), ready,
      reading: null, copy: journal.corpus_id ? { state: "copied", ...(journal.copy_counts ?? {}),
        tested,
        ...(outcome?.warning ? { warning: outcome.warning } : {}) } : null };
    if (!ready || !reading && !attempt) return view;
    let progress = attempt?.progress ?? (reading?.token === outcome?.token ? outcome?.progress : null);
    let complete = false, publishedAndLost = false;
    if (reading && !attempt) {
      // A fresh process reconstructs an inactive reading's counts once. Repeated
      // People polling neither re-opens all of its pages nor retains their text.
      let snapshot = pausedSnapshots.get(caseId);
      if (snapshot?.token !== reading.token) {
        const access = accessFor(caseId, "copy");
        const reader = await import("./journal-reading.mjs");
        const stored = access.caseAccessService.withJournalCorpus(caseId, reading.corpus_id, reader.READING_READBACK,
          async ({ corpusStore, reference }) => ({
            progress: progress ?? reader.ledgerProgress(await reader.readPageLedger(corpusStore,
              await reader.withReadingKey(trialDir, caseId, (key) => reader.readStoredPages(corpusStore, reading, key, () => check(ticket))), () => check(ticket))),
            complete: Boolean(await reader.readReadingObject(corpusStore, reader.READING_RECEIPTS)),
            publishedAndLost: reference.visibility_epoch !== 0 || reference.active_generation !== null
          }), access.authContext);
        snapshot = { token: reading.token, stored };
        if (!attempts.has(caseId) && current(ticket)) pausedSnapshots.set(caseId, snapshot);
      }
      const stored = await snapshot.stored.catch((error) => {
        if (pausedSnapshots.get(caseId) === snapshot) pausedSnapshots.delete(caseId);
        if (!current(ticket)) throw error;
        return { progress, complete: false, publishedAndLost: true };
      });
      ({ progress, complete, publishedAndLost } = stored);
    }
    check(ticket);
    const running = attempt && !attempt.controller.signal.aborted;
    const elapsed = attempt ? now() - attempt.started : outcome?.elapsed ?? 0;
    const remaining = progress?.toRead ?? (reading?.pages ?? 0);
    const remainingCalls = running && attempt.completedCalls >= 3
      ? remaining + Math.max(0, (await import("../journal-import/reading-first-port-adapter.mjs")).runnerSynthesisCallUpperBound(reading?.pages ?? 0) - attempt.summaryCalls) : null;
    const estimate = running && attempt.completedCalls >= 3
      ? remainingCalls && Math.max(1, Math.ceil(remainingCalls * attempt.callMs / attempt.completedCalls / 60000)) : null;
    view.reading = {
      state: running ? (attempt.kind === "copy" ? "copying" : "reading")
        : publishedAndLost ? "unavailable" : complete ? "copy_ready" : progress?.toRead === 0 && progress.pending.length ? "pending" : "stopped",
      code: running || reading?.token !== outcome?.token ? null : outcome?.code ?? null,
      pages: reading?.pages ?? 0, read: progress?.read ?? 0, shortenedPages: progress?.shortenedPages ?? 0,
      pending: progress?.pending ?? [], toRead: remaining,
      page: running ? attempt.page : null, calls: attempt?.calls ?? outcome?.calls ?? 0, minutes: Math.floor(elapsed / 60000), minutesLeft: estimate
    };
    return view;
  }

  async function sweep(signal) {
    for (const caseId of new Set([ownCaseId, ...granted].filter(Boolean))) {
      signal?.throwIfAborted();
      const ticket = admitSweep(caseId);
      await inQueue(ticket, async () => {
        signal?.throwIfAborted();
        const { found, list } = await person(caseId);
        if (found.entry.journal.upload_claim && !attempts.has(caseId)) {
          const journal = { ...found.entry.journal };
          delete journal.upload_claim;
          await updateRunnerJournal(trialDir, list, found, journal);
        }
        const keep = [found.entry.journal.corpus_id, found.entry.journal.pending_corpus_id];
        const read = accessFor(caseId, "copy");
        const record = await read.caseAccessService.loadPrivateRuntimeCase(caseId, read.authContext).catch((error) => {
          if (error?.code !== "PRIVATE_CASE_NOT_FOUND") throw error;
          return null;
        });
        for (const reference of record?.journal_corpora ?? []) {
          if (!UPLOAD_CORPUS_ID.test(reference.corpus_id) || !reference.active_generation || keep.includes(reference.corpus_id)) continue;
          signal?.throwIfAborted();
          check(ticket);
          const erase = accessFor(caseId, "tombstone");
          await erase.caseAccessService.tombstoneJournalCorpus(caseId, tombstoneInput(reference), erase.authContext);
        }
      }, { lock: true });
    }
  }

  return { start, status, sweep, pauseReadings,
    stop: (input) => changeAttempt(input, false), cancel: (input) => changeAttempt(input, true),
    running: (caseId) => attempts.has(caseId),
    withdraw: (caseId) => endAttempt(attempts.get(caseId), consent()),
    forget
  };
}
