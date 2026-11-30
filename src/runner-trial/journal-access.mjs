import { AsyncLocalStorage } from "node:async_hooks";
import { RuntimeError } from "../core/errors.mjs";
import {
  journalConsentCurrent, journalConsentRevision, journalConsentWords, readColdTestAttempt, readColdTestMarker, readColdTestReceipt, readQuestionsHeldBack,
  readReadingHeldBack, readRunnerClients, removeColdTestReceipts, runnerListEntry, runnerPeopleView, updateRunnerJournal,
  addQuestionsHeldBack, clientJournalFolder as journalFolder
} from "./clients.mjs";
import { withTrialFolderLock } from "./folder-lock.mjs";
import { assertUniqueUpload, ensureJournalFingerprintKey, withJournalFingerprintKey } from "./journal-fingerprints.mjs";
import { ensureJournalCopyKeyLocked, readJournalCopyKey, runnerJournalCopyCorpusId } from "./journal-server-copy.mjs";
import { addRunnerClientLocked, recordRunnerConsentLocked } from "./people.mjs";

const refusal = (reason) => {
  const [message, code] = {
    unknown: ["This case isn't one of the runner trial's clients.", "RUNNER_CASE_UNKNOWN"],
    missing: ["Record this person's journal consent first.", "RUNNER_JOURNAL_CONSENT"],
    words: ["Ask again in the new words before continuing.", "RUNNER_JOURNAL_CONSENT_WORDS"],
    changed: ["This person's journal consent changed. Start the journal work again.", "RUNNER_JOURNAL_CONSENT"]
  }[reason];
  return new RuntimeError(message, { code });
};

// One access coordinator per trial consumer. Separate processes and coordinators
// serialize against the same folder lock used to replace clients.json.
export function createJournalAccess({ trialDir, readList = () => readRunnerClients(trialDir),
  underLock = (operation, options) => withTrialFolderLock(trialDir, operation, { waitMs: 10_000, ...options }) }) {
  const lockScope = new AsyncLocalStorage();
  const lock = (operation, options) => {
    options?.signal?.throwIfAborted();
    if (lockScope.getStore()?.held) return operation();
    return underLock(() => {
      const scope = { held: true };
      return lockScope.run(scope, async () => {
        try { return await operation(); }
        finally { scope.held = false; }
      });
    }, options);
  };

  async function admit(caseId, { minimumWords = 1, optional = false, revision, changed = refusal, signal } = {}) {
    return lock(async () => {
      const found = runnerListEntry(await readList(), caseId);
      const entry = found?.kind === "client" ? found.entry : null;
      const reason = !entry ? "unknown" : !journalConsentCurrent(entry) ? "missing"
        : !journalConsentCurrent(entry, { words: minimumWords }) ? "words" : null;
      if (reason) {
        if (optional && reason !== "words" && revision === undefined) return null;
        throw changed(revision === undefined ? reason : "changed");
      }
      if (revision !== undefined && revision !== journalConsentRevision(entry)) throw changed("changed");
      return makeTicket(caseId, entry, { minimumWords, changed, signal });
    }, { signal });
  }

  function makeTicket(caseId, entry, { minimumWords, changed, signal }) {
    const protectedServices = new WeakSet();
    const revision = journalConsentRevision(entry);
    const words = journalConsentWords(entry);
    async function checked(minimum = minimumWords) {
      signal?.throwIfAborted();
      const list = await readList();
      const found = runnerListEntry(list, caseId);
      if (found?.kind !== "client" || !journalConsentCurrent(found.entry)
          || journalConsentRevision(found.entry) !== revision) throw changed("changed");
      if (!journalConsentCurrent(found.entry, { words: Math.max(minimum, minimumWords) })) throw changed("words");
      signal?.throwIfAborted();
      return { list, found, entry: found.entry, ticket };
    }

    const commit = (operation, { minimumWords: minimum = minimumWords, signal: stop = signal } = {}) =>
      lock(async () => operation(await checked(minimum)), { signal: stop });
    const check = (options) => commit((current) => current, options);
    async function read(operation) {
      const current = await check();
      const result = await operation(current);
      await check();
      return result;
    }

    function protectStore(store, { signal: stop = signal, beforeCommit = () => {} } = {}) {
      const atRename = (rename) => commit(async () => {
        await beforeCommit();
        return rename();
      }, { signal: stop });
      return { ...store,
        writeObject: (input) => store.writeObject({ ...input, signal: stop, commit: atRename }),
        writeJsonObject: (input) => store.writeJsonObject({ ...input, signal: stop, commit: atRename }),
        writeChunkedOriginal: (input) => store.writeChunkedOriginal({ ...input, signal: stop, commit: atRename }),
        writeChunkedOriginalStream: (input) => store.writeChunkedOriginalStream({ ...input, signal: stop, commit: atRename })
      };
    }

    function protectService(service, options = {}) {
      if (protectedServices.has(service)) return service;
      const forCase = (id) => { if (id !== caseId) throw changed("changed"); };
      const snapshotCall = (method) => (id, ...args) => {
        forCase(id);
        return read(() => service[method](id, ...args));
      };
      const commitCall = (method) => (id, ...args) => {
        forCase(id);
        const queue = options.queue ?? ((operation) => operation());
        return queue(() => commit(async (current) => {
          await options.beforeCommit?.();
          await options.beforeMutation?.(method, args, current);
          return service[method](id, ...args);
        }, { signal: options.signal }));
      };
      const protectedService = Object.freeze({
        verifyCaseAccess: snapshotCall("verifyCaseAccess"),
        inspectJournalCorpus: snapshotCall("inspectJournalCorpus"),
        createJournalCorpus: commitCall("createJournalCorpus"),
        publishJournalGeneration: commitCall("publishJournalGeneration"),
        withJournalCorpus(id, corpusId, grant, operation, auth) {
          forCase(id);
          return read(() => service.withJournalCorpus(id, corpusId, grant,
            (state) => operation({ ...state, corpusStore: protectStore(state.corpusStore, options) }), auth));
        }
      });
      protectedServices.add(protectedService);
      return protectedService;
    }

    const clearColdTest = (checkBefore = () => {}) => commit(() => removeColdTestReceipts(clientJournalFolder(), checkBefore));
    const clientJournalFolder = () => journalFolder(trialDir, caseId);
    const ticket = Object.freeze({
      caseId, revision, words, check, commit, read, protectStore, protectService,
      readCopyKey: () => read(() => readJournalCopyKey(trialDir, caseId)),
      copyKey: (checkBefore) => commit(() => ensureJournalCopyKeyLocked(trialDir, caseId, checkBefore)),
      copyCorpusId: (input) => commit(() => runnerJournalCopyCorpusId({ ...input, trialDir, caseId })),
      async readSealedCopy(handle) {
        const { readSealedJournalCopy } = await import("../journal-import/journal-copy.mjs");
        return read(() => readSealedJournalCopy(handle));
      },
      async parseSealedCopy(bytes) {
        const { parseSealedJournalCopy } = await import("../journal-import/journal-copy.mjs");
        return read(() => parseSealedJournalCopy(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      },
      async openSealedCopy(sealed, pair) {
        const { openJournalCopy } = await import("../journal-import/journal-copy.mjs");
        return read(() => openJournalCopy(sealed, pair));
      },
      async copySourceDigest(bundle) {
        const { journalCopySourceDigest } = await import("../journal-import/journal-copy.mjs");
        return read(() => journalCopySourceDigest(bundle));
      },
      async importCopy(input) {
        const { importJournalCopy } = await import("../journal-import/journal-copy.mjs");
        return read(() => importJournalCopy({ ...input, caseId, caseAccessService: protectService(input.caseAccessService) }));
      },
      async parseFile(input) {
        const { parseSourceFile } = await import("../journal-import/parsers/index.mjs");
        return read(() => parseSourceFile(input));
      },
      async readUploadBase(input) {
        const { readJournalUploadBase } = await import("../journal-import/journal-copy.mjs");
        return read(() => readJournalUploadBase({ ...input, caseId, caseAccessService: protectService(input.caseAccessService) }));
      },
      openSessionUseReader: ({ caseAccessService, corpusId, ...options }) => read(() =>
        openSessionUseReader({ ...options, caseAccessService: protectService(caseAccessService), corpusId })),
      async readQuestionPassages({ service, ...options }) {
        const [{ readQuestionPassages }, { openPrivateJournalGraph }] = await Promise.all([
          import("./cold-questions.mjs"), import("../journal-import/retrieval.mjs")
        ]);
        return read(() => readQuestionPassages({ ...options, caseId, openGraph: openPrivateJournalGraph, service: protectService(service) }));
      },
      readReadingHeldBack: () => read(() => readReadingHeldBack(trialDir, caseId)),
      readQuestionsHeldBack: () => read(() => readQuestionsHeldBack(trialDir, caseId)),
      addQuestionsHeldBack: (digests) => commit(() => addQuestionsHeldBack(trialDir, caseId, digests, { check: checked })),
      withFingerprintKey: (operation, options) => read(() => withJournalFingerprintKey(trialDir, caseId, operation, options)),
      async withQuestionsFingerprint(operation) {
        const { questionsHoldFingerprint } = await import("./journal-fingerprints.mjs");
        await commit(async () => {
          const held = await readQuestionsHeldBack(trialDir, caseId);
          await ensureJournalFingerprintKey(trialDir, caseId, () => check(), { create: ![...held].some((digest) => digest.startsWith("hmac:")) });
        });
        return withJournalFingerprintKey(trialDir, caseId, (key) => operation((digest) => questionsHoldFingerprint(key, digest)));
      },
      readColdTestReceipt: () => read(() => readColdTestReceipt(trialDir, caseId)),
      readColdTestAttempt: () => read(() => readColdTestAttempt(trialDir, caseId)),
      readColdTestMarker: () => read(() => readColdTestMarker(trialDir, caseId)),
      removeColdTestReceipts: clearColdTest,
      clearColdTest,
      assertUniqueUpload: (list, digest) => read(() => assertUniqueUpload(trialDir, list, caseId, digest)),
      updateJournal: (_observed, journal, options = {}) => commit(({ list, found, entry: current }) => updateRunnerJournal(trialDir, list, found, {
        ...journal, consent: current.journal.consent, tab_consent: current.journal.tab_consent
      }, {
        ...options,
        check: async () => {
          await options.check?.();
          await checked();
        }
      }))
    });
    return ticket;
  }

  async function rollbackSealedCopy({ caseId, corpusId, reserved, source, creating, publication, stagingManifest, tombstone }) {
    return lock(async () => {
      const list = await readList();
      const found = runnerListEntry(list, caseId);
      const journal = found?.entry.journal;
      if (journal?.corpus_id === corpusId) return;
      // Cleanup can only remove this attempt's own unpublished corpus and reservation.
      if (creating) {
        const { caseAccessService, authContext } = tombstone();
        const { reference } = await caseAccessService.inspectJournalCorpus(caseId, corpusId, {
          requiredScope: "case:write", requiredPurpose: "delete"
        }, authContext).catch((error) => {
          if (error?.code !== "PRIVATE_CASE_NOT_FOUND") throw error;
          return { reference: null };
        });
        if (reference) {
          const staging = reference.active_generation === null && reference.manifest_object_id === stagingManifest;
          const published = publication && reference.active_generation === publication.generation
            && reference.manifest_object_id === publication.manifestObjectId;
          if (!staging && !published) throw new RuntimeError("The unfinished server copy changed.", { code: "RUNNER_COPY_IMPORT_FAILED" });
          await caseAccessService.discardUnnamedJournalCopy(caseId, {
            corpusId, expectedGeneration: reference.active_generation, expectedEpoch: reference.visibility_epoch,
            expectedManifest: reference.manifest_object_id
          }, authContext);
        }
      }
      if (reserved && journal?.source_sha256 === source && journal.corpus_id === reserved.corpusId) {
        const restored = { ...journal };
        delete restored.source_sha256;
        await updateRunnerJournal(trialDir, list, found, restored);
      }
    });
  }

  return Object.freeze({
    lock, admit, rollbackSealedCopy,
    clientList: () => readList(),
    cleanupColdTestAttempt: (caseId, attempt, cleanup) => lock(async () => {
      const marked = await readColdTestAttempt(trialDir, caseId);
      if (marked === attempt) await cleanup();
      return marked !== null && marked !== attempt;
    }),
    people: (input) => lock(async () => runnerPeopleView({ ...input, list: await readList() })),
    addClient: (input) => lock(() => addRunnerClientLocked({ ...input, trialDir })),
    recordConsent: (input, afterCommit) => lock(async () => {
      const result = await recordRunnerConsentLocked({ ...input, trialDir });
      afterCommit?.(result);
      return result;
    })
  });
}

// Generic graph reader for the cold-test algorithm and scoped runner tickets.
// Its encrypted input must come from a ticket-protected case service in production.
export async function openSessionUseReader({ caseAccessService, corpusId }) {
  const { SESSION_USE_READER_VERSION, createSessionUseJournalEvidenceProvider } = await import("../journal-import/response-evidence-journal.mjs");
  const provider = createSessionUseJournalEvidenceProvider({ caseAccessService, corpusId, journalNotes: true });
  return Object.freeze({
    version: SESSION_USE_READER_VERSION,
    read: ({ caseId, query, questions = null, addsTo = null, maximumTokens = 8000, maximumBytes = 64000, authContext }) =>
      provider.freezeResponseEvidenceJournal({ caseId, query, questions, addsTo, maximumTokens, maximumBytes, authContext })
  });
}
