import fs from "node:fs/promises";
import { watch } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { RuntimeError } from "../core/errors.mjs";
import { hasSealedJournalCopyPrefix } from "../journal-import/sealed-copy-format.mjs";
import { clientJournalFolder, consentRevision, journalConsentCurrent, removeColdTestReceipts,
  readReadingHeldBack, readRunnerClients, RUNNER_CLIENTS_FILE, runnerListEntry, syncFolder, writeRunnerClients } from "./clients.mjs";
import { ensureJournalCopyKeyLocked, readJournalCopyKey } from "./journal-server-copy.mjs";

export const JOURNAL_UPLOAD_LIMIT = 64 * 1024 * 1024;
export const JOURNAL_PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEWS = 3;
const UPLOAD_KINDS = new Set(["pdf", "text", "docx", "sealed"]);
const PREVIEW_ID = /^[a-f0-9]{64}$/u;
const UPLOAD_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const PARTITION_ORDER = ["month_first", "day_first"];

const FILE_ERRORS = Object.freeze({
  DOCX_INVALID: "This Word file is damaged, encrypted, or too large to open.",
  DOCX_KIND_MISMATCH: "These bytes aren't a Word .docx document.",
  DOCX_XML_DECLARATION: "This Word file contains a document type or an entity the reader can't accept.",
  PDF_PARSE_FAILED: "This PDF couldn't be opened. Check that it isn't damaged or password-protected.",
  SOURCE_NOT_VALID_UTF8: "Save it as UTF-8 text and try again.",
  SOURCE_BYTE_LIMIT_EXCEEDED: "Choose one file no larger than 64 MB.",
  SOURCE_PAGE_LIMIT_EXCEEDED: "This file has too many pages to preview.",
  SOURCE_IMAGE_LIMIT_EXCEEDED: "This file has too many pictures to preview.",
  SOURCE_REPRESENTATION_LIMIT_EXCEEDED: "This file expands to too much text to preview.",
  PARSER_TIMEOUT_EXCEEDED: "The file took longer than 30 seconds to read.",
  PARSER_PROCESS_FAILED: "The file reader stopped or ran out of memory."
});

export const JOURNAL_UPLOAD_STATUS = Object.freeze({
  RUNNER_JOURNAL_KIND: 400,
  RUNNER_JOURNAL_MISMATCH: 400,
  RUNNER_JOURNAL_FILE_INVALID: 400,
  RUNNER_JOURNAL_PREVIEW_GONE: 404,
  RUNNER_JOURNAL_NOT_READY: 409,
  RUNNER_JOURNAL_CONSENT: 409,
  RUNNER_JOURNAL_CONSENT_WORDS: 409,
  RUNNER_JOURNAL_PREVIEWS_FULL: 409,
  RUNNER_JOURNAL_UPLOAD_BUSY: 409,
  RUNNER_JOURNAL_READING_BUSY: 409,
  RUNNER_JOURNAL_UPLOAD_CANCELLED: 409,
  RUNNER_JOURNAL_FILE_OTHER_CASE: 409,
  RUNNER_JOURNAL_BASE_CHANGED: 409,
  RUNNER_JOURNAL_BASE_SERVER: 409,
  RUNNER_JOURNAL_BASE_RESTRICTED: 409,
  RUNNER_COPY_OTHER_RECIPIENT: 400,
  RUNNER_COPY_INVALID: 400,
  RUNNER_COPY_SOURCE_IN_USE: 409,
  RUNNER_COPY_SOURCE_CHANGED: 409,
  RUNNER_COPY_IMPORT_FAILED: 409,
  RUNNER_COPY_CLEANUP_FAILED: 409,
  RUNNER_JOURNAL_KEY_INVALID: 409
});

const error = (code, words) => new RuntimeError(words, { code });
const gone = () => error("RUNNER_JOURNAL_PREVIEW_GONE", "This preview expired, was replaced, or belongs to another person. Add the journal again.");
const cancelled = () => error("RUNNER_JOURNAL_UPLOAD_CANCELLED", "The journal upload was cancelled.");
const consentChanged = () => error("RUNNER_JOURNAL_CONSENT", "This person's journal consent changed. Start the upload again.");
const journalConsentRevision = ({ journal: { consent } }) => JSON.stringify([consent.confirmed_at, consent.withdrawn_at, consent.words]);
const baseChanged = () => error("RUNNER_JOURNAL_BASE_CHANGED", "This person's journal changed meanwhile. Add the journal again.");

function checkKind(kind) {
  if (!UPLOAD_KINDS.has(kind)) throw error("RUNNER_JOURNAL_KIND", "Choose a PDF, UTF-8 text or Markdown, a Word .docx, or a .sealed.json server copy.");
}

function sniff(bytes, kind) {
  const pdf = bytes.subarray(0, 5).equals(Buffer.from("%PDF-"));
  const zip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B &&
    [0x0403, 0x0605, 0x0807].includes(bytes.readUInt16LE(2));
  if ((kind === "pdf" && !pdf) || (kind === "docx" && !zip)
    || (kind === "text" && (pdf || zip || hasSealedJournalCopyPrefix(bytes) || bytes.includes(0)))) {
    throw error("RUNNER_JOURNAL_MISMATCH", "The file's bytes don't match the kind you selected. Check the file's extension.");
  }
}

const entries = (list) => [...list.clients, ...(list.own_journal ? [{ case_id: list.own_journal.case_id, journal: list.own_journal }] : [])];
const newest = (entry) => entry.journal.pending_corpus_id ?? entry.journal.corpus_id;

export function createJournalPreviews({ trialDir, ownCaseId, granted, admit, track, inQueue, inRollback, check, grantFor,
  createStepAccess, parseFile = async (input) => (await import("../journal-import/parsers/index.mjs")).parseSourceFile(input),
  runCopy = (operation) => operation(), readingBusy = () => false, now = Date.now }) {
  const slots = new Map();
  const active = new Set();
  const requests = new Map();

  function drop(caseId, reason = gone()) {
    const slot = slots.get(caseId);
    if (!slot) return;
    slots.delete(caseId);
    clearTimeout(slot.timer);
    slot.consentWatch?.close();
    slot.preview = null;
    slot.controller.abort(reason);
  }

  function expireAfterDelay(caseId, slot) {
    return setTimeout(() => { if (slots.get(caseId) === slot) drop(caseId); }, JOURNAL_PREVIEW_TTL_MS).unref();
  }

  function expire() {
    for (const [caseId, slot] of slots) {
      if (slot.preview && now() >= slot.expires) drop(caseId);
    }
  }

  async function permitted(ticket, kind, guard = () => check(ticket), revision) {
    guard();
    const list = await readRunnerClients(trialDir);
    guard();
    const found = runnerListEntry(list, ticket.caseId, { ownCaseId });
    if (!found || (found.kind === "own" && ticket.caseId !== ownCaseId)) {
      throw error("RUNNER_CASE_UNKNOWN", "This case isn't one of the runner trial's cases.");
    }
    if (found.kind === "client" && !granted.includes(ticket.caseId)) {
      throw error("RUNNER_JOURNAL_NOT_READY", "This person is ready after a restart.");
    }
    if (!journalConsentCurrent(found.entry)) throw error("RUNNER_JOURNAL_CONSENT", "Record this person's journal consent first.");
    if (revision !== undefined && journalConsentRevision(found.entry) !== revision) throw consentChanged();
    if (kind === "file" && !journalConsentCurrent(found.entry, { words: 2 })) {
      throw error("RUNNER_JOURNAL_CONSENT_WORDS", "Ask again in the new words before adding a file.");
    }
    return { list, found };
  }

  function updateJournal(list, found, journal, guard = () => {}, onRenamed) {
    if (found.kind === "own") list.own_journal = { case_id: found.entry.case_id, ...journal };
    else found.entry.journal = journal;
    guard();
    return writeRunnerClients(trialDir, list, { check: guard, onRenamed });
  }

  function access(ticket, step, guard) {
    guard();
    if (typeof createStepAccess !== "function") throw error("RUNNER_COPY_IMPORT_FAILED", "The runner's encrypted journal storage is unavailable.");
    const grant = grantFor(ticket.caseId, step);
    return { caseAccessService: createStepAccess(grant.authorizationProvider), authContext: grant.authContext };
  }

  async function importSealed(ticket, bytes, guard, rereadConsent) {
    const { importJournalCopy, journalCopyCorpusId, journalCopySourceDigest, openJournalCopy, parseSealedJournalCopy } =
      await import("../journal-import/journal-copy.mjs");
    let sealed;
    try { sealed = parseSealedJournalCopy(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw error("RUNNER_COPY_INVALID", "These bytes aren't a .sealed.json copy from the server."); }
    guard();
    const pair = await readJournalCopyKey(trialDir, ticket.caseId);
    if (!pair) throw error("RUNNER_COPY_INVALID", "Show this person's key first and export the journal from the server for it.");
    let bundle;
    try { bundle = openJournalCopy(sealed, pair); }
    catch (failure) {
      if (failure?.code === "JOURNAL_COPY_OTHER_RECIPIENT") throw error("RUNNER_COPY_OTHER_RECIPIENT", "This copy was sealed for another key.");
      throw error("RUNNER_COPY_INVALID", "This sealed copy couldn't be opened with this person's key.");
    }
    guard();
    const source = journalCopySourceDigest(bundle);
    const corpusId = journalCopyCorpusId(bundle);
    const { caseAccessService, authContext } = access(ticket, "copy", guard);
    const locked = (operation) => inQueue(ticket, async () => {
      const state = await rereadConsent();
      return operation(state);
    }, { lock: true });
    function checkSource({ list, found }) {
      if (readingBusy(ticket.caseId) || found.entry.journal.reading) throw error("RUNNER_JOURNAL_READING_BUSY", "Cancel the reading before importing a server copy.");
      if (entries(list).some((person) => person.case_id !== ticket.caseId && person.journal.source_sha256 === source)) {
        throw error("RUNNER_COPY_SOURCE_IN_USE", "This server journal was already copied for another person, or a copy of it was begun.");
      }
      const journal = found.entry.journal;
      if (journal.source_sha256 && journal.source_sha256 !== source) {
        throw error("RUNNER_COPY_SOURCE_CHANGED", "This person's copies come from another server case. Delete their case first to import from a different one.");
      }
    }
    const folder = clientJournalFolder(trialDir, ticket.caseId);
    const clearColdTest = () => removeColdTestReceipts(folder, guard);

    const stagingManifest = `sealed-import-${randomBytes(16).toString("hex")}`;
    let reserved;
    let creating = false;
    let publication;
    let kept;
    let listSynced = false;
    const protectedStore = {
      inspectJournalCorpus(...args) {
        guard();
        return caseAccessService.inspectJournalCorpus(...args);
      },
      createJournalCorpus(...args) {
        return locked(async (state) => {
          checkSource(state);
          guard();
          creating = true;
          return caseAccessService.createJournalCorpus(...args);
        });
      },
      publishJournalGeneration(...args) {
        return locked(async (state) => {
          checkSource(state);
          guard();
          publication = args[1];
          return caseAccessService.publishJournalGeneration(...args);
        });
      },
      withJournalCorpus(caseId, id, options, operation, context) {
        guard();
        return caseAccessService.withJournalCorpus(caseId, id, options, (state) => {
          guard();
          return operation({ ...state, corpusStore: {
            ...state.corpusStore,
            async writeJsonObject(input) {
              await rereadConsent();
              guard();
              return state.corpusStore.writeJsonObject(input);
            },
            writeChunkedOriginal(input) {
              return state.corpusStore.writeChunkedOriginal({ ...input, check: async () => {
                await rereadConsent();
                guard();
              } });
            }
          } });
        }, context);
      }
    };

    try {
      await locked(async (state) => {
        checkSource(state);
        const { list, found } = state;
        const journal = found.entry.journal;
        if (!journal.source_sha256) {
          reserved = { corpusId: journal.corpus_id, pendingId: journal.pending_corpus_id };
          await updateJournal(list, found, { ...journal, source_sha256: source }, guard);
        }
        await clearColdTest();
      });
      const imported = await importJournalCopy({ caseAccessService: protectedStore, caseId: ticket.caseId, corpusId, authContext, bundle, check: guard, stagingManifest });
      const result = { kind: "sealed", records: imported.records_verified, passages: imported.passages_verified };
      await locked(async (state) => {
        checkSource(state);
        const { list, found } = state;
        // The CLI cold test takes this same lock to start and finish. Invalidate its files in the
        // naming hold, including when this import has the same corpus ID as the previous one.
        await clearColdTest();
        const journal = { ...found.entry.journal, source_sha256: source, corpus_id: imported.corpus_id };
        delete journal.copy_counts;
        delete journal.pending_corpus_id;
        await updateJournal(list, found, journal, guard, () => { kept = result; });
        listSynced = true;
      });
      return result;
    } catch (failure) {
      // The list already names the copy. A sync or lock-release failure cannot turn that into a retryable import.
      if (kept) return { ...kept, warning: listSynced ? "lock_left" : "list_not_synced" };
      if (reserved || creating) {
        try {
          await inRollback(ticket.caseId, async () => {
            const list = await readRunnerClients(trialDir);
            const found = runnerListEntry(list, ticket.caseId, { ownCaseId });
            const journal = found?.entry.journal;
            if ([journal?.corpus_id, journal?.pending_corpus_id].includes(corpusId)) return;
            if (creating) {
              const tombstone = access(ticket, "tombstone", () => {});
              // A write can fail after replacing a file. Read back the exact reference before
              // deciding whether this attempt left a staging or a published corpus.
              const { reference } = await tombstone.caseAccessService.inspectJournalCorpus(ticket.caseId, corpusId, {
                requiredScope: "case:write", requiredPurpose: "delete"
              }, tombstone.authContext);
              if (reference) {
                const staging = reference.active_generation === null && reference.manifest_object_id === stagingManifest;
                const published = publication && reference.active_generation === publication.generation
                  && reference.manifest_object_id === publication.manifestObjectId;
                if (!staging && !published) throw error("RUNNER_COPY_IMPORT_FAILED", "The unfinished server copy changed.");
                await tombstone.caseAccessService.discardUnnamedJournalCopy(ticket.caseId, {
                  corpusId, expectedGeneration: reference.active_generation, expectedEpoch: reference.visibility_epoch,
                  expectedManifest: reference.manifest_object_id
                }, tombstone.authContext);
              }
            }
            if (reserved && journal?.source_sha256 === source
              && journal.corpus_id === reserved.corpusId && journal.pending_corpus_id === reserved.pendingId) {
              const restored = { ...journal };
              delete restored.source_sha256;
              await updateJournal(list, found, restored);
            }
          });
        } catch {
          throw error("RUNNER_COPY_CLEANUP_FAILED", "The runner couldn't clean up the unfinished server copy.");
        }
      }
      throw failure;
    }
  }

  async function preview({ caseId, kind, uploadId, readBytes, signal }) {
    checkKind(kind);
    if (uploadId !== undefined && (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId) || requests.has(uploadId))) {
      throw error("VALIDATION_ERROR", "The journal upload ID is invalid or already in use.");
    }
    const ticket = admit(caseId);
    const controller = new AbortController();
    const uploadSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const slot = { controller, preview: null, expires: 0, timer: null };
    let admitted = false;
    const guard = () => { check(ticket); uploadSignal.throwIfAborted(); };
    if (uploadId !== undefined) requests.set(uploadId, { caseId, controller });
    try {
      const result = await track(ticket, async () => {
        const expected = kind === "sealed" ? "sealed" : "file";
        const { found } = await inQueue(ticket, () => permitted(ticket, expected, guard));
        const revision = journalConsentRevision(found.entry);
        const rereadConsent = () => permitted(ticket, expected, guard, revision);
        expire();
        guard();
        const previous = slots.get(caseId);
        if (active.has(caseId)) throw error("RUNNER_JOURNAL_UPLOAD_BUSY", "This person's previous upload is still finishing.");
        if (!previous && new Set([...slots.keys(), ...active]).size >= MAX_PREVIEWS) throw error("RUNNER_JOURNAL_PREVIEWS_FULL", "Cancel one of the three open journal previews first.");
        drop(caseId);
        slots.set(caseId, slot);
        active.add(caseId);
        admitted = true;
        if (kind !== "sealed" && found.entry.journal.source_sha256) {
          throw error("RUNNER_JOURNAL_BASE_SERVER", "Bring this server journal up to date with a newer sealed copy from the server.");
        }
        if (kind !== "sealed") {
          // Watch the folder, since the CLI replaces clients.json with an atomic rename.
          const stop = (failure) => {
            if (!uploadSignal.aborted && slots.get(caseId) === slot) {
              drop(caseId, failure?.code === "RUNNER_JOURNAL_CONSENT" ? failure : consentChanged());
            }
          };
          slot.consentWatch = watch(trialDir, { persistent: false }, (_event, filename) => {
            if (filename === null || filename === RUNNER_CLIENTS_FILE) void rereadConsent().catch(stop);
          });
          slot.consentWatch.on("error", stop);
          await rereadConsent();
        }
        guard();
        const bytes = await readBytes(uploadSignal);
        guard();
        if (bytes.length > JOURNAL_UPLOAD_LIMIT) throw error("RUNNER_JOURNAL_FILE_INVALID", FILE_ERRORS.SOURCE_BYTE_LIMIT_EXCEEDED);
        if (kind === "sealed") {
          try {
            await rereadConsent();
            return await runCopy(() => importSealed(ticket, bytes, guard, rereadConsent));
          } catch (failure) {
            if (failure?.code === "RUNNER_CLOSING" || Object.hasOwn(JOURNAL_UPLOAD_STATUS, failure?.code) || /^RUNNER_(FOLDER|JOURNAL_CASE)_/u.test(failure?.code ?? "")) throw failure;
            throw error("RUNNER_COPY_IMPORT_FAILED", "The server copy couldn't be imported. Try the same copy again or export a new one.");
          }
        }
        sniff(bytes, kind);
        const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
        const { assertUniqueUpload, withReadingKey, readingHoldCandidates } = await import("./journal-reading.mjs");
        const assertUnique = (list) => assertUniqueUpload(trialDir, list, caseId, sourceSha256);
        const basis = await inQueue(ticket, async () => {
          const current = await rereadConsent();
          await assertUnique(current.list);
          if (current.found.entry.journal.source_sha256 || newest(current.found.entry) !== newest(found.entry)) throw baseChanged();
          return newest(current.found.entry);
        });
        guard();
        let parsed;
        try {
          parsed = await parseFile({ inputBytes: bytes, format: kind, byteLimit: JOURNAL_UPLOAD_LIMIT, signal: uploadSignal });
        } catch (failure) {
          guard();
          throw error("RUNNER_JOURNAL_FILE_INVALID", Object.hasOwn(FILE_ERRORS, failure?.code) ? FILE_ERRORS[failure.code] : "This file couldn't be read.");
        }
        guard();
        if (kind === "pdf" && !parsed.representations.some(({ text }) => text.trim())) {
          throw error("RUNNER_JOURNAL_FILE_INVALID", "This PDF has no readable text.");
        }
        if (basis && parsed.pages.some((page, index) => page.image_inventory.length || !parsed.representations[index].text.trim())) {
          const unreadable = parsed.pages.filter((page, index) => page.image_inventory.length || !parsed.representations[index].text.trim()).length;
          throw error("RUNNER_JOURNAL_FILE_INVALID", `${unreadable} PDF pages the reading can't read. Nothing was added.`);
        }
        guard();
        const heldBack = await readReadingHeldBack(trialDir, caseId);
        const base = basis && await (await import("../journal-import/journal-copy.mjs")).readJournalUploadBase({
          ...access(ticket, "preview", guard), caseId, corpusId: basis, check: guard });
        guard();
        const [{ inventoryJournalUpload }, { COLD_QUESTIONS_TOOL }] = await Promise.all([
          import("../journal-import/journal-upload.mjs"), import("./cold-questions.mjs")
        ]);
        guard();
        const inventoryFor = (holdCandidates) => inventoryJournalUpload(parsed, { base, heldBack, holdCandidates, questionFloor: COLD_QUESTIONS_TOOL.floor, check: guard });
        const inventory = heldBack.size ? await withReadingKey(trialDir, caseId, (key) =>
          inventoryFor((digest) => readingHoldCandidates(key, digest))) : await inventoryFor();
        if (!PARTITION_ORDER.some((order) => inventory.summary.dateOrders[order].passages)) {
          throw error("RUNNER_JOURNAL_FILE_INVALID", "This file has no passages to preview.");
        }
        return inQueue(ticket, async () => {
          const current = await rereadConsent();
          await assertUnique(current.list);
          if (current.found.entry.journal.source_sha256 || newest(current.found.entry) !== basis) throw baseChanged();
          if (base) {
            const reading = access(ticket, "preview", guard);
            const latest = await reading.caseAccessService.inspectJournalCorpus(caseId, basis, { requiredScope: "case:read", requiredPurpose: "session_use" }, reading.authContext);
            if (latest.reference?.manifest_object_id !== base.reference.manifest_object_id || latest.reference?.visibility_epoch !== base.reference.visibility_epoch) throw baseChanged();
            await rereadConsent();
          }
          guard();
          const previewId = randomBytes(32).toString("hex");
          slot.preview = { previewId, revision: consentRevision(current.found.entry), sourceSha256, mediaType: parsed.source.mime_type, base: base?.reference ?? null, readings: inventory.readings, summary: inventory.summary };
          slot.expires = now() + JOURNAL_PREVIEW_TTL_MS;
          slot.timer = expireAfterDelay(caseId, slot);
          return { previewId, ...inventory.summary };
        });
      }, { stop: () => controller.abort() });
      if (kind !== "sealed") guard();
      return result;
    } catch (failure) {
      if (failure?.code === "RUNNER_COPY_CLEANUP_FAILED") throw failure;
      guard();
      if (Object.hasOwn(JOURNAL_UPLOAD_STATUS, failure?.code) || ["RUNNER_BODY_TOO_LARGE", "RUNNER_CASE_UNKNOWN", "RUNNER_CLOSING", "VALIDATION_ERROR", "RUNNER_FOLDER_BUSY"].includes(failure?.code)) throw failure;
      throw error("RUNNER_JOURNAL_FILE_INVALID", "The journal couldn't be previewed.");
    } finally {
      requests.delete(uploadId);
      if (admitted) active.delete(caseId);
      if (slots.get(caseId) === slot && (!slot.preview || uploadSignal.aborted)) drop(caseId);
    }
  }

  function getPreview(ticket, previewId, revision) {
    check(ticket);
    expire();
    const slot = slots.get(ticket.caseId);
    if (typeof previewId !== "string" || !PREVIEW_ID.test(previewId) || slot?.preview?.previewId !== previewId) throw gone();
    if (revision !== undefined && slot.preview.revision !== revision) {
      drop(ticket.caseId);
      throw gone();
    }
    return slot.preview;
  }

  function discardPreview({ caseId, previewId }) {
    if (previewId && slots.get(caseId)?.preview?.previewId === previewId) drop(caseId);
  }

  async function cancel({ caseId, previewId, uploadId }) {
    if (uploadId !== undefined) {
      if (previewId !== undefined || typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) {
        throw error("VALIDATION_ERROR", "Name one journal upload to cancel.");
      }
      const request = requests.get(uploadId);
      if (request?.caseId !== caseId) return { stopping: false };
      request.controller.abort(cancelled());
      return { stopping: true };
    }
    const ticket = admit(caseId);
    return track(ticket, () => inQueue(ticket, () => {
      getPreview(ticket, previewId);
      drop(caseId);
      return { cancelled: true };
    }));
  }

  async function copyKey({ caseId }) {
    const ticket = admit(caseId);
    return track(ticket, () => inQueue(ticket, async () => {
      await permitted(ticket, "sealed");
      const publicKey = await ensureJournalCopyKeyLocked(trialDir, caseId, () => check(ticket));
      check(ticket);
      return { publicKey };
    }, { lock: true }));
  }

  return { preview, getPreview, cancel, copyKey, discardPreview, dropPreview: drop, dropAllPreviews: () => { for (const caseId of slots.keys()) drop(caseId); } };
}
