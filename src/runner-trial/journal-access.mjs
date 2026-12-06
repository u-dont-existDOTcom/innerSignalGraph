import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { RuntimeError } from "../core/errors.mjs";
import { withPrivateCaseReadGuard } from "../storage/private-case-store.mjs";
import { withOpenedRegularFile } from "../core/opened-regular-file.mjs";
import {
  consentRevision, journalConsentCurrent, journalConsentRevision, journalConsentWords, readColdTestAttempt, readColdTestMarker, readColdTestReceipt, readQuestionsHeldBack,
  readReadingHeldBack, readRunnerClients, removeColdTestReceipts, runnerCasesView, runnerListEntry, runnerPeopleView, updateRunnerJournal,
  addQuestionsHeldBack, clientJournalFolder as journalFolder, readPrivateFile
} from "./clients.mjs";
import { withTrialFolderLock } from "./folder-lock.mjs";
import { COLD_TEST_RULE } from "./cold-test-rule.mjs";
import { assertUniqueUpload, ensureJournalFingerprintKey, withJournalFingerprintKey } from "./journal-fingerprints.mjs";
import { ensureJournalCopyKeyLocked, readJournalCopyKey, runnerJournalCopyCorpusId } from "./journal-server-copy.mjs";
import { addRunnerClientLocked, recordRunnerConsentLocked, writePrivateTrialFile } from "./people.mjs";
import { RUNNER_TRIAL_CASE_ID_PATTERN } from "./switch.mjs";

const DELETION_GENERATIONS_FILE = "case-deletion-generations.json";
const DELETION_GENERATION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const isGeneration = (value) => typeof value === "string" && DELETION_GENERATION.test(value);
export const epochChanged = () => new RuntimeError("This conversation changed: reload.", { code: "RUNNER_CASE_EPOCH_CHANGED" });

const refusal = (reason) => {
  const [message, code] = {
    unknown: ["This case isn't one of the runner trial's clients.", "RUNNER_CASE_UNKNOWN"],
    missing: ["Record this person's journal consent first.", "RUNNER_JOURNAL_CONSENT"],
    words: ["Ask again in the new words before continuing.", "RUNNER_JOURNAL_CONSENT_WORDS"],
    pending: ["This case is being deleted. Retry Delete to finish it.", "RUNNER_JOURNAL_CASE_DELETING"],
    deleted: ["This case was deleted meanwhile: nothing more of it is written.", "RUNNER_JOURNAL_CASE_DELETED"],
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

  const generationFile = path.join(trialDir, DELETION_GENERATIONS_FILE);

  async function deletionGenerations() {
    const invalid = () => new RuntimeError("The trial's case deletion generations can't be read.", { code: "RUNNER_DELETION_GENERATIONS_INVALID" });
    const contents = await readPrivateFile(generationFile, DELETION_GENERATIONS_FILE).catch(() => { throw invalid(); });
    if (contents === null) return {};
    let generations;
    try { generations = JSON.parse(contents); } catch { throw invalid(); }
    if (!generations || Object.getPrototypeOf(generations) !== Object.prototype || Object.entries(generations).some(([id, value]) =>
      !RUNNER_TRIAL_CASE_ID_PATTERN.test(id) || (!isGeneration(value) &&
        !(value && Object.keys(value).length === 2 && isGeneration(value.generation)
          && (value.pending === true || (typeof value.cleared_withdrawal === "string" && value.cleared_withdrawal.length <= 300)))))) throw invalid();
    return generations;
  }

  async function deletionState(caseId) {
    const value = (await deletionGenerations())[caseId];
    return {
      generation: typeof value === "string" ? value : value?.generation ?? null,
      pending: value?.pending === true,
      clearedWithdrawal: value?.cleared_withdrawal
    };
  }

  const writeDeletionGenerations = (generations) => writePrivateTrialFile(generationFile, `${JSON.stringify(generations, null, 2)}\n`);

  // Publish both parts of the deletion fence in one replacement before draining. A later failure
  // leaves the durable mark in place, even if this runner exits before the owner retries Delete.
  function beginDeletion(caseId, { expectedEpoch, ...options } = {}) {
    return lock(async () => {
      if (!RUNNER_TRIAL_CASE_ID_PATTERN.test(caseId)) throw refusal("unknown");
      const generations = await deletionGenerations();
      if (expectedEpoch !== undefined && generations[caseId]?.pending !== true) {
        if (expectedEpoch !== (await caseEpoch(caseId)).epoch) throw epochChanged();
      }
      const generation = randomUUID();
      generations[caseId] = { generation, pending: true };
      await writeDeletionGenerations(generations);
      return generation;
    }, options);
  }

  function finishDeletion(caseId, generation, operation, options) {
    return lock(async () => {
      const generations = await deletionGenerations();
      if (generations[caseId]?.generation !== generation || generations[caseId]?.pending !== true) throw refusal("deleted");
      return operation(async () => {
        const entry = runnerListEntry(await readList(), caseId)?.entry;
        generations[caseId] = entry?.journal?.consent?.withdrawn_at
          ? { generation, cleared_withdrawal: journalConsentRevision(entry) } : generation;
        await writeDeletionGenerations(generations);
      });
    }, options);
  }

  function caseEpoch(caseId, { checkDeletion = () => {}, list } = {}) {
    return lock(async () => {
      checkDeletion();
      const { generation, pending, clearedWithdrawal } = await deletionState(caseId);
      if (pending) throw refusal("pending");
      const found = runnerListEntry(list ?? await readList(), caseId);
      const entry = found?.kind === "client" ? found.entry : null;
      return {
        epoch: createHash("sha256").update(JSON.stringify([caseId, consentRevision(entry), generation])).digest("base64url"),
        binding: entry ? { revision: journalConsentRevision(entry), generation } : undefined,
        withdrawn: Boolean(entry?.journal?.consent?.withdrawn_at) && clearedWithdrawal !== journalConsentRevision(entry)
      };
    });
  }

  async function withCaseEpoch(caseId, expected, operation) {
    return lock(async () => {
      const current = await caseEpoch(caseId);
      if (expected !== current.epoch) throw epochChanged();
      return operation(current);
    });
  }

  async function caseListWithEpoch(view, key, list) {
    const rows = await Promise.all(view[key].map(async (row) => {
      if (key === "cases" && row.kind === "own") return row;
      try { return { ...row, epoch: (await caseEpoch(row.caseId, { list })).epoch }; }
      catch (error) { if (error?.code === "RUNNER_JOURNAL_CASE_DELETING") return row; throw error; }
    }));
    return { ...view, [key]: rows };
  }

  async function requireNoPendingDeletion(caseId) {
    if ((await deletionState(caseId)).pending) throw refusal("pending");
  }

  // Case opens and page publication also need the Delete fence for clients
  // who have no standing journal consent.
  function admitDeletionFence(caseId, checkDeletion) {
    return lock(async () => {
      checkDeletion?.();
      const { generation, pending } = await deletionState(caseId);
      if (pending) throw refusal("pending");
      checkDeletion?.();
      const commit = (operation) => lock(async () => {
        checkDeletion?.();
        const current = await deletionState(caseId);
        if (current.pending || current.generation !== generation) throw refusal("deleted");
        checkDeletion?.();
        return operation();
      });
      return { commit, readCase: (operation) => withPrivateCaseReadGuard(caseId, commit, operation) };
    });
  }

  async function admit(caseId, { minimumWords = 1, optional = false, revision, changed = refusal, signal, checkDeletion = () => {} } = {}) {
    return lock(async () => {
      checkDeletion();
      const { generation, pending } = await deletionState(caseId);
      if (pending) throw refusal("pending");
      const found = runnerListEntry(await readList(), caseId);
      const entry = found?.kind === "client" ? found.entry : null;
      const reason = !entry ? "unknown" : !journalConsentCurrent(entry) ? "missing"
        : !journalConsentCurrent(entry, { words: minimumWords }) ? "words" : null;
      if (reason) {
        if (optional && reason !== "words" && revision === undefined) return null;
        throw changed(revision === undefined ? reason : "changed");
      }
      if (revision !== undefined && revision !== journalConsentRevision(entry)) throw changed("changed");
      checkDeletion();
      return makeTicket(caseId, entry, { minimumWords, changed, signal, generation, checkDeletion });
    }, { signal });
  }

  function makeTicket(caseId, entry, { minimumWords, changed, signal, generation, checkDeletion }) {
    const protectedServices = new WeakSet();
    const revision = journalConsentRevision(entry);
    const words = journalConsentWords(entry);
    async function checked(minimum = minimumWords, stop = signal) {
      stop?.throwIfAborted();
      checkDeletion();
      const list = await readList();
      const found = runnerListEntry(list, caseId);
      if (found?.kind !== "client" || !journalConsentCurrent(found.entry)
          || journalConsentRevision(found.entry) !== revision) throw changed("changed");
      if (!journalConsentCurrent(found.entry, { words: Math.max(minimum, minimumWords) })) throw changed("words");
      const deletion = await deletionState(caseId);
      if (deletion.generation !== generation) throw changed("deleted");
      if (deletion.pending) throw changed("pending");
      checkDeletion();
      stop?.throwIfAborted();
      return { list, found, entry: found.entry, ticket };
    }

    const runCommit = (operation, minimum, stop) => lock(async () => {
      const current = await checked(minimum, stop);
      // The durable fence is stable under the lock. The local Delete mark can
      // rise before it gets that lock, so call the operation in the same turn.
      checkDeletion();
      stop?.throwIfAborted();
      return operation(current);
    }, { signal: stop });
    const commit = (operation, { minimumWords: minimum = minimumWords, signal: stop = signal } = {}) =>
      runCommit(operation, minimum, stop);
    // A completed naming may be acknowledged after Cancel. Reuse the original
    // consent and Delete fence, with only the receipt's own cancellation signal.
    const commitNamedResult = (operation, { signal: stop = null } = {}) => runCommit(operation, minimumWords, stop);
    const check = (options) => commit((current) => current, options);
    async function read(operation) {
      const current = await check();
      const result = await operation(current);
      await check();
      return result;
    }
    const readRegularFile = (file, readOpened) => read(() =>
      withOpenedRegularFile(file, readOpened, { openWithin: (open) => commit(open) }));

    function protectStore(store, { signal: stop = signal, beforeCommit = () => {} } = {}) {
      const writeWithin = (write) => commit(async () => {
        await beforeCommit();
        return write();
      }, { signal: stop });
      // Admission and the actual open are one action. The store reads through
      // that handle after release, then takes a fresh ticket hold for each shard.
      const openOptions = { openWithin: (open) => commit(open, { signal: stop }) };
      const writeOptions = { signal: stop, stage: writeWithin, commit: writeWithin };
      return { ...store,
        readObject: (input) => store.readObject(input, openOptions),
        readJsonObject: (input) => store.readJsonObject(input, openOptions),
        iterateOriginal: (manifest) => store.iterateOriginal(manifest, openOptions),
        reassembleOriginal: (manifest) => store.reassembleOriginal(manifest, openOptions),
        writeObject: (input) => store.writeObject({ ...input, ...writeOptions }),
        writeJsonObject: (input) => store.writeJsonObject({ ...input, ...writeOptions }),
        writeChunkedOriginal: (input) => store.writeChunkedOriginal({ ...input, ...writeOptions }),
        writeChunkedOriginalStream: (input) => store.writeChunkedOriginalStream({ ...input, ...writeOptions })
      };
    }

    function protectService(service, options = {}) {
      if (protectedServices.has(service)) return service;
      const forCase = (id) => { if (id !== caseId) throw changed("changed"); };
      const openWithin = (open) => commit(open, { signal: options.signal });
      const readCase = (operation) => read(() => withPrivateCaseReadGuard(caseId, openWithin, operation));
      const snapshotCall = (method) => (id, ...args) => {
        forCase(id);
        return readCase(() => service[method](id, ...args));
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
          return readCase(() => service.withJournalCorpus(id, corpusId, grant,
            (state) => operation({ ...state, corpusStore: protectStore(state.corpusStore, options) }), auth));
        }
      });
      protectedServices.add(protectedService);
      return protectedService;
    }

    const clearColdTest = (checkBefore = () => {}) => commit(() => removeColdTestReceipts(clientJournalFolder(), checkBefore));
    const clientJournalFolder = () => journalFolder(trialDir, caseId);
    const ticket = Object.freeze({
      caseId, revision, words, generation, check, commit, commitNamedResult, read, readRegularFile, protectStore, protectService,
      readCopyKey: () => commit(() => readJournalCopyKey(trialDir, caseId)),
      copyKey: (checkBefore) => commit(() => ensureJournalCopyKeyLocked(trialDir, caseId, checkBefore)),
      copyCorpusId: (input) => commit(() => runnerJournalCopyCorpusId({ ...input, trialDir, caseId })),
      async readSealedCopy(file, checkFile) {
        const { readSealedJournalCopy } = await import("../journal-import/journal-copy.mjs");
        return readRegularFile(file, (handle, stat) => {
          checkFile?.(stat);
          return readSealedJournalCopy(handle);
        });
      },
      async parseSealedCopy(bytes) {
        const { parseSealedJournalCopy } = await import("../journal-import/journal-copy.mjs");
        return read(() => parseSealedJournalCopy(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      },
      async openSealedCopy(sealed, pair) {
        const { decryptJournalCopy, parseJournalCopyPlaintext } = await import("../journal-import/journal-copy.mjs");
        let plaintext;
        try {
          await commit(() => { plaintext = decryptJournalCopy(sealed, pair); });
          const bundle = parseJournalCopyPlaintext(plaintext);
          await check();
          return bundle;
        } finally { plaintext?.fill(0); }
      },
      async preflightServerCopy(sealed, pair, signal) {
        const { decryptJournalCopy, preflightServerJournalCopy } = await import("../journal-import/journal-copy.mjs");
        let plaintext;
        try {
          await commit(() => { plaintext = decryptJournalCopy(sealed, pair); }, { signal });
          return await read(() => preflightServerJournalCopy({ inputBytes: plaintext, caseId, signal,
            commitHandoff: (send) => commit(send, { signal }) }));
        } finally { plaintext?.fill(0); }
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
        return read(() => parseSourceFile({ ...input, commitHandoff: (send) => commit(send) }));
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
      readReadingHeldBack: () => commit(() => readReadingHeldBack(trialDir, caseId)),
      readQuestionsHeldBack: () => commit(() => readQuestionsHeldBack(trialDir, caseId)),
      addQuestionsHeldBack: (digests) => commit(() => addQuestionsHeldBack(trialDir, caseId, digests, { check: checked })),
      withFingerprintKey: (operation, options) => read(() =>
        withJournalFingerprintKey(trialDir, caseId, operation, { ...options, openWithin: (open) => commit(open) })),
      async withQuestionsFingerprint(operation) {
        const { questionsHoldFingerprint } = await import("./journal-fingerprints.mjs");
        await commit(async () => {
          const held = await readQuestionsHeldBack(trialDir, caseId);
          await ensureJournalFingerprintKey(trialDir, caseId, () => check(), { create: ![...held].some((digest) => digest.startsWith("hmac:")) });
        });
        return read(() => withJournalFingerprintKey(trialDir, caseId, (key) => operation((digest) => questionsHoldFingerprint(key, digest)),
          { openWithin: (open) => commit(open) }));
      },
      readColdTestReceipt: () => commit(() => readColdTestReceipt(trialDir, caseId)),
      readColdTestAttempt: () => commit(() => readColdTestAttempt(trialDir, caseId)),
      readColdTestMarker: () => commit(() => readColdTestMarker(trialDir, caseId)),
      removeColdTestReceipts: clearColdTest,
      clearColdTest,
      assertUniqueUpload: (list, digest) => read(() => assertUniqueUpload(trialDir, list, caseId, digest,
        { openWithin: (open) => commit(open) })),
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
    lock, admit, caseEpoch, withCaseEpoch, admitDeletionFence, beginDeletion, finishDeletion, requireNoPendingDeletion, rollbackSealedCopy,
    clientList: () => readList(),
    cleanupColdTestAttempt: (caseId, attempt, cleanup) => lock(async () => {
      const marked = await readColdTestAttempt(trialDir, caseId);
      if (marked === attempt) await cleanup();
      return marked !== null && marked !== attempt;
    }),
    people: (input) => lock(async () => {
      const list = await readList();
      return caseListWithEpoch(runnerPeopleView({ ...input, list }), "people", list);
    }),
    async conversationCases({ ownCaseId, grantedCaseIds }, publish) {
      let entered = false;
      try {
        return await lock(async () => {
          entered = true;
          const list = await readList();
          const { clients } = list;
          const passed = new Set();
          for (const client of clients) {
            if (!grantedCaseIds.includes(client.case_id) || client.journal.corpus_id === null) continue;
            const ticket = await admit(client.case_id, { optional: true }).catch(() => null);
            const receipt = await ticket?.readColdTestReceipt().catch(() => null);
            if (receipt?.rule === COLD_TEST_RULE.version && receipt.corpus_id === client.journal.corpus_id) passed.add(client.case_id);
          }
          return publish(await caseListWithEpoch(runnerCasesView({ ownCaseId, clients, grantedCaseIds, receiptsFor: (caseId) => passed.has(caseId) }), "cases", list));
        });
      } catch (error) {
        // An acquisition refusal must not hide the owner or expose a client list
        // read outside the lock. A release failure has already sent its response.
        if (!ownCaseId || entered || !["RUNNER_FOLDER_LOCKED", "RUNNER_FOLDER_BUSY", "RUNNER_FOLDER_LOCK_LEFT"].includes(error?.code)) throw error;
        return publish(runnerCasesView({ ownCaseId, clients: [], grantedCaseIds: [] }));
      }
    },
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
