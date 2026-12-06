import { watch } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { RuntimeError } from "../core/errors.mjs";
import { hasSealedJournalCopyPrefix } from "../journal-import/sealed-copy-format.mjs";
import { RUNNER_CLIENTS_FILE } from "./clients.mjs";
import { readingHoldCandidates } from "./journal-fingerprints.mjs";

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
  RUNNER_CASE_EPOCH_CHANGED: 409,
  RUNNER_JOURNAL_PREVIEW_GONE: 404,
  RUNNER_JOURNAL_NOT_READY: 409,
  RUNNER_JOURNAL_CASE_DELETING: 409,
  RUNNER_JOURNAL_CASE_DELETED: 409,
  RUNNER_JOURNAL_CONSENT: 409,
  RUNNER_JOURNAL_CONSENT_WORDS: 409,
  RUNNER_JOURNAL_PREVIEWS_FULL: 409,
  RUNNER_JOURNAL_UPLOAD_BUSY: 409,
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

const newest = (entry) => entry.journal.corpus_id;

export function createJournalPreviews({ trialDir, granted, admit, track, inQueue, inRollback, check, grantFor,
  createStepAccess, parseFile, journalAccess, runCopy = (operation) => operation(), now = Date.now }) {
  const slots = new Map();
  const active = new Set();
  const requests = new Map();

  function drop(caseId, reason = gone()) {
    const slot = slots.get(caseId);
    if (!slot) return;
    slots.delete(caseId);
    slot.preview = null;
    slot.controller.abort(reason);
    queueMicrotask(() => {
      clearTimeout(slot.timer);
      slot.consentWatch?.close();
    });
  }

  function expireAfterDelay(caseId, slot) {
    return setTimeout(() => { if (slots.get(caseId) === slot) drop(caseId); }, JOURNAL_PREVIEW_TTL_MS).unref();
  }

  function expire() {
    for (const [caseId, slot] of slots) {
      if (slot.preview && now() >= slot.expires) drop(caseId);
    }
  }

  function requireReady(ticket) {
    if (!granted.includes(ticket.caseId)) {
      throw error("RUNNER_JOURNAL_NOT_READY", "This person is ready after a restart.");
    }
  }

  function access(ticket, step, guard) {
    guard();
    if (typeof createStepAccess !== "function") throw error("RUNNER_COPY_IMPORT_FAILED", "The runner's encrypted journal storage is unavailable.");
    const grant = grantFor(ticket.caseId, step);
    return { caseAccessService: createStepAccess(grant.authorizationProvider), authContext: grant.authContext };
  }

  async function importSealed(ticket, consent, bytes, guard, signal) {
    let sealed;
    try { sealed = await consent.parseSealedCopy(bytes); }
    catch (failure) {
      if (["RUNNER_JOURNAL_CONSENT", "RUNNER_JOURNAL_CASE_DELETED", "RUNNER_JOURNAL_CASE_DELETING"].includes(failure?.code)) throw failure;
      throw error("RUNNER_COPY_INVALID", "These bytes aren't a .sealed.json copy from the server.");
    }
    guard();
    const pair = await consent.readCopyKey();
    if (!pair) throw error("RUNNER_COPY_INVALID", "Show this person's key first and export the journal from the server for it.");
    let bundle;
    try { bundle = await consent.preflightServerCopy(sealed, pair, signal); }
    catch (failure) {
      guard();
      if (["RUNNER_JOURNAL_CONSENT", "RUNNER_JOURNAL_CASE_DELETED", "RUNNER_JOURNAL_CASE_DELETING", "SUBPROCESS_GROUP_STILL_RUNNING"].includes(failure?.code)) throw failure;
      if (failure?.code === "JOURNAL_COPY_OTHER_RECIPIENT") throw error("RUNNER_COPY_OTHER_RECIPIENT", "This copy was sealed for another key.");
      if (failure?.code === "JOURNAL_COPY_BUILD_INVALID") throw error("RUNNER_COPY_IMPORT_FAILED", "The journal in this sealed copy couldn't be built. Export a new copy.");
      throw error("RUNNER_COPY_INVALID", "This sealed copy couldn't be opened with this person's key.");
    }
    guard();
    const source = await consent.copySourceDigest(bundle);
    let corpusId;
    const { caseAccessService, authContext } = access(ticket, "copy", guard);
    const locked = (operation) => inQueue(ticket, () => consent.commit(operation));
    function checkSource({ list, found }) {
      if (list.clients.some((person) => person.case_id !== ticket.caseId && person.journal.source_sha256 === source)) {
        throw error("RUNNER_COPY_SOURCE_IN_USE", "This server journal was already copied for another person, or a copy of it was begun.");
      }
      const journal = found.entry.journal;
      if (journal.source_sha256 && journal.source_sha256 !== source) {
        throw error("RUNNER_COPY_SOURCE_CHANGED", "This person's copies come from another server case. Delete their case first to import from a different one.");
      }
    }
    const stagingManifest = `sealed-import-${randomBytes(16).toString("hex")}`;
    let reserved;
    let creating = false;
    let publication;
    let kept;
    let listSynced = false;
    const protectedService = consent.protectService(caseAccessService, {
      signal, beforeCommit: guard, queue: (operation) => inQueue(ticket, operation),
      beforeMutation(method, args, state) {
        checkSource(state);
        guard();
        if (method === "createJournalCorpus") creating = true;
        if (method === "publishJournalGeneration") publication = args[0];
      }
    });

    try {
      await locked(async (state) => {
        checkSource(state);
        const { found } = state;
        const journal = found.entry.journal;
        corpusId = await consent.copyCorpusId({ bundle, caseAccessService: protectedService, authContext, check: guard });
        if (!journal.source_sha256) {
          reserved = { corpusId: journal.corpus_id };
          await consent.updateJournal(state, { ...journal, source_sha256: source }, { check: guard });
        }
        await consent.clearColdTest(guard);
      });
      const imported = await consent.importCopy({ caseAccessService: protectedService, corpusId, authContext, bundle, check: guard, stagingManifest });
      const result = { kind: "sealed", records: imported.records_verified, passages: imported.passages_verified };
      await locked(async (state) => {
        checkSource(state);
        const { found } = state;
        // The CLI cold test takes this same lock to start and finish. Invalidate its files in the
        // naming hold, including when this import has the same corpus ID as the previous one.
        await consent.clearColdTest(guard);
        const journal = { ...found.entry.journal, source_sha256: source, corpus_id: imported.corpus_id };
        await consent.updateJournal(state, journal, { check: guard, onRenamed: () => { kept = result; } });
        listSynced = true;
      });
      return result;
    } catch (failure) {
      // The list already names the copy. A sync or lock-release failure cannot turn that into a retryable import.
      if (kept) return { ...kept, warning: listSynced ? "lock_left" : "list_not_synced" };
      if (reserved || creating) {
        try {
          await inRollback(ticket.caseId, () => journalAccess.rollbackSealedCopy({
            caseId: ticket.caseId, corpusId, reserved, source, creating, publication, stagingManifest,
            tombstone: () => access(ticket, "tombstone", () => {})
          }));
        } catch {
          throw error("RUNNER_COPY_CLEANUP_FAILED", "The runner couldn't clean up the unfinished server copy.");
        }
      }
      throw failure;
    }
  }

  async function publishSealedOutcome(consent, result, publish, publishCurrent) {
    let sent = false;
    if (result.warning !== "lock_left") {
      try {
        await consent.commitNamedResult(async () => {
          await publishCurrent(result);
          sent = true;
        }, { signal: AbortSignal.timeout(1_500) });
      } catch { /* An unverifiable count disclosure falls back to a fixed acknowledgment. */ }
    }
    if (sent) return result;
    const kept = { kind: "sealed", kept: true, ...(result.warning ? { warning: result.warning } : {}) };
    publish(kept);
    return kept;
  }

  async function preview({ caseId, kind, uploadId, readBytes, signal, requireEpoch = false, epoch, publish = () => {} }) {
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
    const publishCurrent = async (data) => {
      const current = requireEpoch ? await journalAccess.caseEpoch(caseId) : null;
      if (kind !== "sealed") guard();
      return publish(data, current?.epoch);
    };
    if (uploadId !== undefined) requests.set(uploadId, { caseId, controller });
    try {
      const result = await track(ticket, async () => {
        const admitConsent = () => journalAccess.admit(caseId, {
          minimumWords: kind === "sealed" ? 1 : 2, signal: uploadSignal, checkDeletion: () => check(ticket)
        });
        const consent = await (requireEpoch ? journalAccess.withCaseEpoch(caseId, epoch, admitConsent) : admitConsent());
        requireReady(ticket);
        slot.consent = consent;
        const rereadConsent = async () => {
          const state = await consent.check();
          guard();
          return state;
        };
        const { found } = await consent.commit((current) => {
          guard();
          if (kind !== "sealed" && current.found.entry.journal.source_sha256) {
            throw error("RUNNER_JOURNAL_BASE_SERVER", "Bring this server journal up to date with a newer sealed copy from the server.");
          }
          expire();
          const previous = slots.get(caseId);
          if (active.has(caseId)) throw error("RUNNER_JOURNAL_UPLOAD_BUSY", "This person's previous upload is still finishing.");
          if (!previous && new Set([...slots.keys(), ...active]).size >= MAX_PREVIEWS) throw error("RUNNER_JOURNAL_PREVIEWS_FULL", "Cancel one of the three open journal previews first.");
          drop(caseId);
          slots.set(caseId, slot);
          active.add(caseId);
          admitted = true;
          // Watch the folder, since the CLI replaces clients.json with an atomic rename.
          const stop = (failure) => {
            if (!uploadSignal.aborted && slots.get(caseId) === slot) {
              drop(caseId, failure?.code === "RUNNER_JOURNAL_CONSENT" ? failure : consentChanged());
            }
          };
          slot.consentWatch = watch(trialDir, { persistent: false }, (_event, filename) => {
            if (filename === null || filename === RUNNER_CLIENTS_FILE) {
              void track(ticket, rereadConsent, { kind: "preview", stop: () => controller.abort() }).catch(stop);
            }
          });
          slot.consentWatch.on("error", stop);
          return current;
        });
        guard();
        const bytes = await consent.read(() => readBytes(uploadSignal));
        guard();
        if (bytes.length > JOURNAL_UPLOAD_LIMIT) throw error("RUNNER_JOURNAL_FILE_INVALID", FILE_ERRORS.SOURCE_BYTE_LIMIT_EXCEEDED);
        if (kind === "sealed") {
          try {
            await rereadConsent();
            return await runCopy(async () => {
              const result = await importSealed(ticket, consent, bytes, guard, uploadSignal);
              return publishSealedOutcome(consent, result, publish, publishCurrent);
            });
          } catch (failure) {
            if (failure?.code === "RUNNER_CLOSING" || Object.hasOwn(JOURNAL_UPLOAD_STATUS, failure?.code) || /^RUNNER_(FOLDER|JOURNAL_CASE)_/u.test(failure?.code ?? "")) throw failure;
            throw error("RUNNER_COPY_IMPORT_FAILED", "The server copy couldn't be imported. Try the same copy again or export a new one.");
          }
        }
        sniff(bytes, kind);
        const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
        const basis = await inQueue(ticket, async () => {
          const current = await rereadConsent();
          await consent.assertUniqueUpload(current.list, sourceSha256);
          if (current.found.entry.journal.source_sha256 || newest(current.found.entry) !== newest(found.entry)) throw baseChanged();
          return newest(current.found.entry);
        });
        guard();
        let parsed;
        try {
          const input = { inputBytes: bytes, format: kind, byteLimit: JOURNAL_UPLOAD_LIMIT, signal: uploadSignal };
          parsed = parseFile ? await consent.read(() => parseFile(input)) : await consent.parseFile(input);
        } catch (failure) {
          guard();
          if (["RUNNER_JOURNAL_CONSENT", "RUNNER_JOURNAL_CASE_DELETED", "RUNNER_JOURNAL_CASE_DELETING"].includes(failure?.code)) throw failure;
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
        const heldBack = await consent.readReadingHeldBack();
        const base = basis && await consent.readUploadBase({ ...access(ticket, "preview", guard), corpusId: basis, check: guard });
        guard();
        const { inventoryJournalUpload } = await import("../journal-import/journal-upload.mjs");
        const { COLD_QUESTIONS_TOOL } = await import("./cold-questions.mjs");
        guard();
        const inventoryFor = (holdCandidates) => inventoryJournalUpload(parsed, { base, heldBack, holdCandidates, questionFloor: COLD_QUESTIONS_TOOL.floor, check: guard });
        const inventory = heldBack.size ? await consent.withFingerprintKey((key) =>
          inventoryFor((digest) => readingHoldCandidates(key, digest)), { optional: true }) : await inventoryFor();
        if (!PARTITION_ORDER.some((order) => inventory.summary.dateOrders[order].passages)) {
          throw error("RUNNER_JOURNAL_FILE_INVALID", "This file has no passages to preview.");
        }
        return inQueue(ticket, () => consent.commit(async (current) => {
          await consent.assertUniqueUpload(current.list, sourceSha256);
          if (current.found.entry.journal.source_sha256 || newest(current.found.entry) !== basis) throw baseChanged();
          if (base) {
            const reading = access(ticket, "preview", guard);
            const service = consent.protectService(reading.caseAccessService);
            const latest = await service.inspectJournalCorpus(caseId, basis, { requiredScope: "case:read", requiredPurpose: "session_use" }, reading.authContext);
            if (latest.reference?.manifest_object_id !== base.reference.manifest_object_id || latest.reference?.visibility_epoch !== base.reference.visibility_epoch) throw baseChanged();
          }
          guard();
          const previewId = randomBytes(32).toString("hex");
          slot.preview = { previewId, readings: inventory.readings };
          slot.expires = now() + JOURNAL_PREVIEW_TTL_MS;
          slot.timer = expireAfterDelay(caseId, slot);
          const result = { previewId, ...inventory.summary };
          await publishCurrent(result);
          return result;
        }));
      }, { kind: "preview", stop: () => controller.abort() });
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

  function getPreviewSlot(ticket, previewId) {
    check(ticket);
    expire();
    const slot = slots.get(ticket.caseId);
    if (typeof previewId !== "string" || !PREVIEW_ID.test(previewId) || slot?.preview?.previewId !== previewId) throw gone();
    return slot;
  }

  async function previewStatus({ caseId, previewId }, publish = (status) => status) {
    const ticket = admit(caseId);
    const slot = getPreviewSlot(ticket, previewId);
    try {
      return await track(ticket, () => slot.consent.commit(() => {
        getPreviewSlot(ticket, previewId);
        return publish({ active: true });
      }));
    } catch (failure) {
      if (slots.get(caseId) === slot) drop(caseId);
      if (["RUNNER_JOURNAL_CONSENT", "RUNNER_JOURNAL_CONSENT_WORDS", "RUNNER_CASE_UNKNOWN"].includes(failure?.code)) throw gone();
      throw failure;
    }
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
    getPreviewSlot(ticket, previewId);
    drop(caseId);
    return { cancelled: true };
  }

  async function copyKey({ caseId }) {
    const ticket = admit(caseId);
    return track(ticket, async () => {
      const consent = await journalAccess.admit(caseId);
      requireReady(ticket);
      return inQueue(ticket, () => consent.commit(async () => {
        check(ticket);
        const publicKey = await consent.copyKey(() => check(ticket));
        check(ticket);
        return { publicKey };
      }));
    });
  }

  return { preview, previewStatus, cancel, copyKey, discardPreview, dropPreview: drop, dropAllPreviews: () => { for (const caseId of slots.keys()) drop(caseId); } };
}
