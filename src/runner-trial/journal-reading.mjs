import fs from "node:fs/promises";
import path from "node:path";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { RuntimeError } from "../core/errors.mjs";
import { journalSchema, validateJournalSchema } from "../journal-import/contracts.mjs";
import { readingPageHoldDigests } from "../journal-import/journal-upload.mjs";
import { journalRoleInstruction } from "../journal-import/provider-port.mjs";
import { createReadingFirstPortAdapter, projectPageObservation, RUNNER_PAGE_OBSERVATION_BYTES } from "../journal-import/reading-first-port-adapter.mjs";
import { verifiedReadingFirstSynthesis } from "../journal-import/reading-first-runtime-gate.mjs";
import { produceReadingFirstJournal } from "../journal-import/reading-first-source-producer.mjs";
import { splitQuoteUnits } from "../journal-import/quote-index.mjs";
import { JOURNAL_OBJECT_PAYLOAD_MAX_BYTES } from "../storage/private-journal-corpus.mjs";
import { clientJournalFolder, readPrivateFile, readReadingHeldBack, READING_HELD_BACK_FILE, syncFolder } from "./clients.mjs";
import { writePrivateTrialFile } from "./people.mjs";
import { RETRYABLE_WORKER_FAILURES } from "./worker-failures.mjs";

export const READING_RETRY_REASONS = new Set(["reader_evidence_invalid", "reader_unavailable"]);
const REFUSALS = new Set(["tool_refused", "reader_output_invalid"]);
const PENDING_CODES = {
  tool_refused: "JOURNAL_SOURCE_TOOL_REFUSED",
  reader_output_invalid: "INVALID_STRUCTURED_OUTPUT",
  reader_unavailable: "INFERENCE_RETRY_LIMIT"
};
const STAGING_MANIFEST = "reading-first:staging";
const READING_UPLOAD = "reading-first:upload";
export const READING_RECEIPTS = "reading-first:attested-receipts";
export const readingPageId = (page) => `reading-first:source:${page}`;
export const readingEvidenceId = (page) => `reading-first:page:${page}`;
const sha = (value) => createHash("sha256").update(value).digest("hex");
const jsonSha = (value) => sha(JSON.stringify(value));
export const journalContentFingerprint = (key, domain, value) => createHmac("sha256", key).update(domain).update("\0").update(value).digest("hex");
const pageDigests = (pages) => pages.map((page) => page.sha256).join("");
export const readingFailure = (code) => new RuntimeError(code, { code });
const invariant = (condition, code) => { if (!condition) throw readingFailure(code); };

export const READING_STORAGE = Object.freeze({ requiredScope: "case:write", requiredPurpose: "archive", resumeMatchingObjects: true });
export const READING_READBACK = Object.freeze({ requiredScope: "case:read", requiredPurpose: "session_use" });

export function newReading(preview, pages, dateOrder, key) {
  return {
    token: `reading-${randomBytes(16).toString("hex")}`,
    corpus_id: `journal-upload-${randomBytes(16).toString("hex")}`,
    source_sha256: journalContentFingerprint(key, "source", pageDigests(pages)),
    pages: pages.length,
    date_order: dateOrder,
    media_type: preview.mediaType
  };
}

export function createReadingCorpus(access, caseId, reading) {
  return access.caseAccessService.createJournalCorpus(caseId, { corpusId: reading.corpus_id, manifestObjectId: STAGING_MANIFEST }, access.authContext);
}

async function optionalJson(store, objectId) {
  try { return await store.readJsonObject({ objectId }); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

// Larger encrypted JSON records use the existing authenticated chunk format. Their final descriptor is
// written last, so a cut during staging cannot be mistaken for a complete page or receipt chain.
export async function readReadingObject(store, objectId) {
  const value = await optionalJson(store, objectId);
  if (!value?.reading_chunks) return value;
  const bytes = await store.reassembleOriginal(value.reading_chunks);
  try { return JSON.parse(bytes.toString("utf8")); }
  finally { bytes.fill(0); }
}

async function writeReadingObject(store, objectId, value, beforeWrite, key, signal, commit) {
  const encoded = Buffer.from(JSON.stringify(value), "utf8");
  try {
    if (encoded.length > JOURNAL_OBJECT_PAYLOAD_MAX_BYTES) {
      const reading_chunks = await store.writeChunkedOriginal({ objectId: `${objectId}:data:${journalContentFingerprint(key, "chunks", encoded)}`, bytes: encoded, check: beforeWrite, signal, commit });
      await beforeWrite();
      await store.writeJsonObject({ objectId, value: { reading_chunks }, signal, commit });
    } else {
      await beforeWrite();
      await store.writeJsonObject({ objectId, value, signal, commit });
    }
  } finally { encoded.fill(0); }
}

export async function storeReadingPages(store, reading, pages, uploadDigest, beforeWrite, key, signal, commit) {
  await writeReadingObject(store, READING_UPLOAD, {
    token: reading.token, source_sha256: reading.source_sha256, upload_sha256: uploadDigest
  }, beforeWrite, key, signal, commit);
  for (const page of pages) await writeReadingObject(store, readingPageId(page.pageNumber), page, beforeWrite, key, signal, commit);
}

export async function readStoredPages(store, reading, key, check = () => {}) {
  const pages = [];
  for (let number = 1; number <= reading.pages; number += 1) {
    check();
    const page = await readReadingObject(store, readingPageId(number));
    invariant(page?.pageNumber === number && typeof page.text === "string" && sha(page.text) === page.sha256,
      "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID");
    pages.push(page);
  }
  const digests = pageDigests(pages);
  invariant([journalContentFingerprint(key, "source", digests), sha(digests)].includes(reading.source_sha256), "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID");
  return pages;
}

async function readingKey(trialDir, caseId, { create = false } = {}) {
  const folder = clientJournalFolder(trialDir, caseId);
  const file = path.join(folder, "reading-key.json");
  const stored = await readPrivateFile(file, "The journal reading key");
  if (stored === null && create) {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    await syncFolder(path.dirname(folder));
    await syncFolder(trialDir);
    const key = randomBytes(32);
    try { await writePrivateTrialFile(file, JSON.stringify({ schema_version: 1, key: key.toString("hex") }) + "\n"); }
    finally { key.fill(0); }
    return;
  }
  let value;
  try { value = JSON.parse(stored); } catch { /* fixed error below */ }
  invariant(value?.schema_version === 1 && typeof value.key === "string" && /^[a-f0-9]{64}$/u.test(value.key),
    "JOURNAL_READING_FIRST_ATTESTOR_UNAVAILABLE");
  const key = Buffer.from(value.key, "hex");
  if (!create) return key;
  key.fill(0);
}

export const ensureReadingKey = (trialDir, caseId) => readingKey(trialDir, caseId, { create: true });
export const readReadingKey = (trialDir, caseId) => readingKey(trialDir, caseId);

export async function withReadingKey(trialDir, caseId, operation) {
  const key = await readReadingKey(trialDir, caseId);
  try { return await operation(key); }
  finally { key.fill(0); }
}

export const uploadFingerprint = (key, digest) => journalContentFingerprint(key, "upload", digest);

export async function assertUniqueUpload(trialDir, list, caseId, digest) {
  const people = [...list.clients, ...(list.own_journal ? [{ case_id: list.own_journal.case_id, journal: list.own_journal }] : [])];
  for (const person of people) {
    if (person.case_id === caseId) continue;
    const uploads = person.journal.uploads ?? [];
    const claim = person.journal.upload_claim?.fingerprint;
    if (!uploads.length && !claim) continue;
    if (uploads.includes(digest) || await withReadingKey(trialDir, person.case_id, (key) => {
      const fingerprint = uploadFingerprint(key, digest);
      return fingerprint === claim || uploads.includes(fingerprint);
    })) {
      throw new RuntimeError("This file is already being read or was copied for another person.", { code: "RUNNER_JOURNAL_FILE_OTHER_CASE" });
    }
  }
}

export const questionsHoldFingerprint = (key, digest) => `hmac:${journalContentFingerprint(key, "questions-held-back", digest)}`;

export const readingHoldFingerprint = (key, digest) => journalContentFingerprint(key, "held-back", digest);
export const readingHoldCandidates = (key, digest) => [readingHoldFingerprint(key, digest), digest];

export function pageHoldDigests(page, numericOrder) {
  const units = splitQuoteUnits({ representationId: "reading-page", text: page.text, numericOrder });
  return readingPageHoldDigests(page.text, units.map(({ text }) => text));
}

async function holdPage(trialDir, caseId, page, reason, dateOrder, key, check) {
  const digests = await readReadingHeldBack(trialDir, caseId);
  for (const digest of pageHoldDigests(page, dateOrder)) {
    if (!readingHoldCandidates(key, digest).some((candidate) => digests.has(candidate))) digests.set(readingHoldFingerprint(key, digest), reason);
  }
  invariant(digests.size <= 100_000, "JOURNAL_READING_HELD_BACK_FULL");
  await writePrivateTrialFile(path.join(clientJournalFolder(trialDir, caseId), READING_HELD_BACK_FILE),
    JSON.stringify({ schema_version: 1, kind: "runner_reading_held_back", digests: Object.fromEntries(digests) }) + "\n", { check });
}

const markInstruction = "Return the source-reading-result as reading. In dying_mark list the zero-based indices of its exact_source_anchors that are words about dying, death, suicide, self-harm or not wanting to live. Use an empty list if none, or null if you could not make the mark. The mark is separate from the reading.";
const readerSchema = {
  type: "object", additionalProperties: false, required: ["reading", "dying_mark"],
  properties: {
    reading: journalSchema("source-reading-result"),
    dying_mark: { anyOf: [{ type: "array", items: { type: "integer" } }, { type: "null" }] }
  }
};
const synthesisSchema = journalSchema("source-synthesis-result");

// Codex's output schema uses the structured-output subset. The local check uses the whole role schema.
function workerSchema(schema) {
  if (Array.isArray(schema)) return schema.map(workerSchema);
  if (!schema || typeof schema !== "object") return schema;
  const fields = Object.entries(schema).filter(([key]) => !["$schema", "$id", "uniqueItems", "const"].includes(key));
  return { ...(Object.hasOwn(schema, "const") ? { type: typeof schema.const, enum: [schema.const] } : {}),
    ...Object.fromEntries(fields.map(([key, value]) => [key, workerSchema(value)])) };
}

const sourceSchema = workerSchema(readerSchema);
const summarySchema = workerSchema(synthesisSchema);

function spansFor(mark, observation, text) {
  const anchors = observation.exact_source_anchors;
  if (!Array.isArray(mark) || mark.length > anchors.length || new Set(mark).size !== mark.length
    || mark.some((index) => !Number.isInteger(index) || index < 0 || index >= anchors.length)) return null;
  return mark.map((index) => {
    const { start, end } = anchors[index];
    return { start_byte: Buffer.byteLength(text.slice(0, start)), end_byte: Buffer.byteLength(text.slice(0, end)) };
  });
}

function replayObservation({ observation, model_anchors }) {
  const { page, source_page_sha256, reviewed_modalities, source_specific_understanding, source_findings } = observation;
  return validateJournalSchema("source-reading-result", {
    schema_version: "1.0", page, source_page_sha256, source_read_complete: true,
    reviewed_modalities, source_specific_understanding, source_findings, exact_source_anchors: model_anchors
  });
}

function pendingId(page, index) {
  return `reading-first:pending:${page}:${index}`;
}

export async function readPageLedger(store, pages, check = () => {}) {
  const ledger = new Map();
  for (const page of pages) {
    check();
    const n = page.pageNumber;
    const evidence = await readReadingObject(store, readingEvidenceId(n));
    let entries = 0;
    let reason = page.heldBack ?? page.unavailable;
    if (!evidence && !reason) {
      for (let entry; (entry = await optionalJson(store, pendingId(n, entries + 1)));) {
        check();
        invariant(entry.sha256 === page.sha256 && (REFUSALS.has(entry.reason) || READING_RETRY_REASONS.has(entry.reason)),
          "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID");
        entries += 1;
        reason = entry.reason;
      }
    }
    ledger.set(n, { evidence, entries, reason, shortened: evidence && observationWasShortened(evidence, readingEvidenceId(n)) });
  }
  return ledger;
}

export function ledgerProgress(ledger) {
  let read = 0;
  let shortenedPages = 0;
  const pending = [];
  for (const [page, item] of ledger) {
    if (item.evidence) {
      read += 1;
      shortenedPages += Number(item.shortened);
    } else if (item.reason) pending.push({ page, reason: item.reason, retryable: readingReasonCanRetry(item) });
  }
  return { pages: ledger.size, read, shortenedPages, pending, toRead: ledger.size - read - pending.length };
}

function observationWasShortened({ page, source_page_sha256, observation }, private_reference) {
  const projected = projectPageObservation({ page, source_page_sha256, private_reference }, observation, RUNNER_PAGE_OBSERVATION_BYTES);
  return projected.source_findings.length < observation.source_findings.length;
}

function readingReasonCanRetry({ reason, entries }) {
  return entries > 0 && READING_RETRY_REASONS.has(reason);
}

// The port returns opaque, attempt-local completions. On resume the import verifies its own
// previously normalized observation again. Only this port knows whether the answer came from disk.
export async function runJournalReading({ store, trialDir, caseId, reading, worker, mode, signal,
  check, withSend, commit, callStarted, callEnded, progress }) {
  return withReadingKey(trialDir, caseId, async (signingKey) => {
    const pages = await readStoredPages(store, reading, signingKey, check);
    const ledger = await readPageLedger(store, pages, check);
    const completed = new Map();
    let last = null;
    const report = () => progress(ledgerProgress(ledger));
    report();
    if (mode === "again") {
      const { toRead, pending } = ledgerProgress(ledger);
      invariant(toRead === 0 && pending.some(({ retryable }) => retryable), "RUNNER_JOURNAL_READING_NO_RETRY");
    }
    if (await readReadingObject(store, READING_RECEIPTS)) return true;

    async function rememberPending(page, reason, { alreadyHeld = false } = {}) {
      const item = ledger.get(page.pageNumber);
      if (item.reason === reason) return;
      if (REFUSALS.has(reason) && !alreadyHeld) {
        await commit((guard) => holdPage(trialDir, caseId, page, reason, reading.date_order, signingKey, guard));
      }
      await store.writeJsonObject({ objectId: pendingId(page.pageNumber, item.entries + 1), value: { sha256: page.sha256, reason }, signal });
      item.reason = reason;
      item.entries += 1;
      report();
    }

    const port = {
      async invoke({ role, packet, outputSchema, operationKey }) {
        check();
        const source = role === "source_reader";
        const page = source ? pages[packet.page - 1] : null;
        const previous = source ? ledger.get(packet.page).evidence : null;
        let output, mark, receipt;
        if (previous) {
          invariant(previous.page === packet.page && previous.source_page_sha256 === packet.source_page_sha256
            && previous.generation === reading.token && previous.source_sha256 === reading.source_sha256,
          "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID");
          output = replayObservation(previous);
          receipt = previous.worker_receipt;
        } else {
          let failure;
          const attempts = 3;
          for (let attempt = 0; attempt < attempts; attempt += 1) {
            try {
              await withSend(page);
              check();
              const sent = await worker.call({
                system: journalRoleInstruction(role) + (source ? "\n" + markInstruction : ""),
                user: JSON.stringify(packet), schema: structuredClone(source ? sourceSchema : summarySchema),
                stage: role, timeoutMs: 180_000, signal,
                withSend: (send) => withSend(page, () => {
                  callStarted(packet.page ?? null);
                  return send();
                })
              });
              check();
              output = validateJournalSchema(outputSchema, source ? sent.value?.reading : sent.value);
              mark = source ? sent.value.dying_mark : undefined;
              invariant(sent.receipt?.provider === "openai" && typeof sent.receipt.model === "string"
                && typeof sent.receipt.session_id === "string", "JOURNAL_READING_FIRST_RECEIPT_NOT_TRUSTED");
              receipt = { provider: "openai", model: sent.receipt.model, session_id: sent.receipt.session_id };
              failure = null;
              break;
            } catch (error) {
              if (error?.code === "SUBPROCESS_GROUP_STILL_RUNNING") throw error;
              check();
              failure = error;
              if (error?.heldBack) break;
              if (["REFUSED", "JOURNAL_SOURCE_TOOL_REFUSED", "TIMEOUT"].includes(error?.code)) break;
              if (error?.code !== "JOURNAL_SCHEMA_INVALID" && !RETRYABLE_WORKER_FAILURES.includes(error?.code)) throw error;
            } finally { callEnded(failure === null); }
          }
          if (failure) {
            const reason = failure.heldBack ?? (["REFUSED", "JOURNAL_SOURCE_TOOL_REFUSED"].includes(failure.code) ? "tool_refused"
              : failure.code === "TIMEOUT" ? "reader_unavailable" : "reader_output_invalid");
            if (source) await rememberPending(page, reason, { alreadyHeld: Boolean(failure.heldBack) });
            throw readingFailure(PENDING_CODES[reason]);
          }
        }
        const result = { output, receipt: {
          ...receipt, receipt_id: randomUUID(), completion_status: "completed", target_generation: reading.token, operation_key: operationKey
        } };
        if (source) last = { page, mark, modelAnchors: output.exact_source_anchors, receipt: result.receipt };
        completed.set(operationKey, structuredClone(result));
        return result;
      },
      async getCompletion(operationKey) {
        check();
        const result = completed.get(operationKey);
        completed.delete(operationKey);
        return result ? { ...result, status: "completed" } : null;
      }
    };

    const adapter = createReadingFirstPortAdapter({
      port, grant: { purpose: "organize_search" }, generation: reading.token, sourceSha256: reading.source_sha256,
      readEvidence: (id) => readReadingObject(store, id),
      maxPageObservationBytes: RUNNER_PAGE_OBSERVATION_BYTES,
      knownState: { source_scope: "journal_only", known_vs_new_scope: "imported_journal_only",
        case_history_comparison: "pending_separate_authorized_step" }
    });

    // The producer's advisory callback records the page that failed evidence checks. The next reader
    // (or completion) commits that disposition before doing more work, so a progress error never decides it.
    let invalidPage = null;
    async function flushInvalid() {
      if (invalidPage) await rememberPending(invalidPage, "reader_evidence_invalid");
      invalidPage = null;
    }
    const result = await produceReadingFirstJournal({
      sourceSha256: reading.source_sha256, generation: reading.token, archiveReceiptRef: STAGING_MANIFEST,
      pages: pages.map((page) => ({ page: page.pageNumber, text: page.text, source_page_sha256: page.sha256,
        required_modalities: page.unavailable === "visual_pending" ? "text+image" : "text" })),
      attestationKey: signingKey,
      reader: async (request) => {
        await flushInvalid();
        check();
        last = null;
        const item = ledger.get(request.page);
        if (item.reason && !item.evidence && (!readingReasonCanRetry(item) || mode !== "again")) {
          const code = PENDING_CODES[item.reason] ?? PENDING_CODES.reader_unavailable;
          throw readingFailure(code);
        }
        return adapter.reader(request);
      },
      verifyCompletion: adapter.verifyCompletion,
      async persistEvidence(value) {
        const n = value.page;
        const existing = ledger.get(n)?.evidence;
        if (existing) {
          invariant(jsonSha(existing.observation) === jsonSha(value.observation), "JOURNAL_READING_FIRST_SOURCE_PERSISTENCE_FAILED");
          last = null;
          return { private_reference: readingEvidenceId(n) };
        }
        const id = n ? readingEvidenceId(n) : `reading-first:summary:${journalContentFingerprint(signingKey, "summary", JSON.stringify(value))}`;
        const kept = n ? { ...value, dying_mark: spansFor(last.mark, value.observation, last.page.text),
          model_anchors: last.modelAnchors, worker_receipt: last.receipt } : value;
        await writeReadingObject(store, id, kept, check, signingKey, signal);
        invariant(jsonSha(await readReadingObject(store, id)) === jsonSha(kept), "JOURNAL_READING_FIRST_SOURCE_PERSISTENCE_FAILED");
        if (n) {
          ledger.get(n).evidence = kept;
          ledger.get(n).shortened = observationWasShortened(kept, id);
          report();
          last = null;
        }
        return { private_reference: id };
      },
      synthesize: adapter.synthesize,
      verifySynthesis: adapter.verifySynthesis,
      onProgress({ through_page }) {
        if (last?.page.pageNumber === through_page && !ledger.get(through_page).evidence) invalidPage = last.page;
      }
    });
    await flushInvalid();
    if (result.status !== "SOURCE_SYNTHESIZED") return false;
    await writeReadingObject(store, READING_RECEIPTS, result.receipt_journal, check, signingKey, signal);
    return true;
  });
}

export async function verifyStoredReading(store, reading, key, check) {
  const receiptJournal = await readReadingObject(store, READING_RECEIPTS);
  verifiedReadingFirstSynthesis({ sourceSha256: reading.source_sha256, generation: reading.token,
    pageCount: reading.pages, receiptJournal, attestationKey: key });
  const pages = await readStoredPages(store, reading, key, check);
  const inventory = receiptJournal.transitions[0].receipt.source_pages;
  const dispositions = receiptJournal.transitions[1].receipt.page_dispositions;
  const summaryId = receiptJournal.transitions[2].receipt.synthesis_evidence_ref;
  const summary = await readReadingObject(store, summaryId);
  invariant(summary && [journalContentFingerprint(key, "summary", JSON.stringify(summary)), jsonSha(summary)]
    .some((digest) => summaryId === `reading-first:summary:${digest}`),
    "JOURNAL_READING_FIRST_SOURCE_PERSISTENCE_FAILED");
  const observations = [];
  for (const page of pages) {
    check();
    const n = page.pageNumber;
    invariant(inventory[n - 1]?.source_page_sha256 === page.sha256 && inventory[n - 1]?.required_modalities === "text"
      && !page.unavailable && !page.heldBack, "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID");
    const private_reference = readingEvidenceId(n);
    const evidence = await readReadingObject(store, private_reference);
    invariant(evidence?.page === n && evidence.source_page_sha256 === page.sha256 && evidence.generation === reading.token
      && evidence.source_sha256 === reading.source_sha256 && dispositions[n - 1]?.source_read_receipt_ref === private_reference
      && dispositions[n - 1]?.read_result_sha256 === jsonSha(evidence.observation), "JOURNAL_READING_FIRST_SOURCE_PERSISTENCE_FAILED");
    observations.push({ ...evidence, private_reference });
  }
  const uploadDigest = await readReadingUploadDigest(store, reading);
  const shortenedPages = observations.filter((evidence) => observationWasShortened(evidence, evidence.private_reference)).length;
  return { pages, observations, shortenedPages, uploadDigest };
}

export async function readReadingUploadDigest(store, reading) {
  const upload = await readReadingObject(store, READING_UPLOAD);
  invariant(upload?.token === reading.token && upload.source_sha256 === reading.source_sha256
    && typeof upload.upload_sha256 === "string" && /^[0-9a-f]{64}$/u.test(upload.upload_sha256),
  "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID");
  return upload.upload_sha256;
}
