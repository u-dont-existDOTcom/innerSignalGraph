/* The journal is always read by GPT through the trial's sealed Codex worker, whatever the
 * conversation arrangement. R1 takes that worker as a parameter. R2 constructs it only from
 * the trial's Codex settings. No application entry point reaches this module. */
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ValidationError } from "../core/errors.mjs";
import { journalSchema, validateJournalSchema } from "../journal-import/contracts.mjs";
import { journalRoleInstruction } from "../journal-import/provider-port.mjs";
import { createReadingFirstPortAdapter } from "../journal-import/reading-first-port-adapter.mjs";
import { produceReadingFirstJournal } from "../journal-import/reading-first-source-producer.mjs";
import { RETRYABLE_WORKER_FAILURES } from "./worker-failures.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const failure = (code) => new ValidationError(code, { code });
function checkAbort(signal) {
  if (signal.aborted) throw failure("ABORTED");
}

const markInstruction = "Put the complete source-reading-result in reading. In marked_anchors, give the zero-based indices of its quotations about dying, death, suicide, self-harm or not wanting to live. Give an empty list if none.";
function pageEnvelope({ $schema, $id, ...reading }) {
  return {
    type: "object", additionalProperties: false, required: ["reading", "marked_anchors"],
    properties: { reading, marked_anchors: { type: "array", items: { type: "integer" } } }
  };
}

// Only the producer locates quotations. A mark selects its verified spans, including the
// chosen occurrence and any source whitespace the producer restored. null means no valid mark.
function markedSpans(indices, anchors) {
  if (!Array.isArray(indices) || indices.length > anchors.length || new Set(indices).size !== indices.length ||
      !indices.every((i) => Number.isInteger(i) && i >= 0 && i < anchors.length)) return null;
  return indices.map((i) => ({ start: anchors[i].start, end: anchors[i].end }));
}

function rebuildReading(record, text) {
  const { page, source_page_sha256, observation } = record;
  const exact_source_anchors = observation.exact_source_anchors.map(({ start, end, exact_text }, i) => {
    if (text.slice(start, end) !== exact_text || !exact_text.length) throw failure("KEPT_READING_INVALID");
    // A short model quote can match a much longer span after the import resolves whitespace.
    // In that case keep the accepted spelling rather than submitting an overlong quotation.
    if (record.quoteSpellings?.[i]) return record.quoteSpellings[i];
    let occurrence = 0;
    for (let at = text.indexOf(exact_text); at >= 0 && at < start; at = text.indexOf(exact_text, at + 1)) occurrence++;
    return { exact_text, occurrence };
  });
  return validateJournalSchema("source-reading-result", {
    schema_version: "1.0", page, source_page_sha256, source_read_complete: true,
    reviewed_modalities: observation.reviewed_modalities, source_specific_understanding: observation.source_specific_understanding,
    exact_source_anchors, source_findings: observation.source_findings
  });
}

function readingPort({ worker, generation, kept, pageAnswers, signal, timeoutMs, startCall, finishCall, summaryDone }) {
  const completions = new Map();
  async function call(role, packet, schemaName) {
    const page = role === "source_reader";
    const schema = journalSchema(schemaName);
    const args = {
      system: journalRoleInstruction(role) + (page ? "\n\n" + markInstruction : ""),
      user: JSON.stringify(packet), schema: page ? pageEnvelope(schema) : schema, timeoutMs, stage: role, signal
    };
    let invalidAnswers = 0, workerFailures = 0;
    for (;;) {
      checkAbort(signal);
      const started = performance.now();
      startCall(page ? packet.page : null);
      try {
        const { value, receipt } = await worker.call(args);
        checkAbort(signal);
        const output = validateJournalSchema(schemaName, page ? value?.reading : value);
        return { output, indices: page ? value.marked_anchors : null, receipt };
      } catch (error) {
        checkAbort(signal);
        const code = error?.code;
        if (code === "REFUSED") throw failure("JOURNAL_SOURCE_TOOL_REFUSED");
        const schemaFailure = code === "JOURNAL_SCHEMA_INVALID";
        if (!schemaFailure && !RETRYABLE_WORKER_FAILURES.includes(code)) throw error;
        if (schemaFailure || code === "PROVIDER_MALFORMED") {
          if (++invalidAnswers === 3) throw failure("INVALID_STRUCTURED_OUTPUT");
        } else if (++workerFailures === 3) {
          if (page) throw failure("INFERENCE_RETRY_LIMIT");
          throw error;
        }
      } finally {
        finishCall(performance.now() - started);
      }
    }
  }

  return {
    async invoke({ role, packet, outputSchema, operationKey }) {
      checkAbort(signal);
      const page = role === "source_reader";
      const previous = page && kept.get(packet.page);
      const { output, indices, receipt: origin } = previous
        ? { output: rebuildReading(previous, packet.text), receipt: previous.workerReceipt }
        : await call(role, packet, outputSchema);
      if (origin?.provider !== "openai" || !origin.model || !origin.session_id) throw failure("JOURNAL_READING_FIRST_RECEIPT_NOT_TRUSTED");
      const workerReceipt = { provider: origin.provider, model: origin.model, session_id: origin.session_id };
      if (!page) summaryDone();
      const receipt = { ...workerReceipt, completion_status: "completed", target_generation: generation, receipt_id: randomUUID() };
      completions.set(operationKey, structuredClone({ status: "completed", receipt, output }));
      if (page && !previous) pageAnswers.set(packet.page, { indices, anchors: output.exact_source_anchors, workerReceipt });
      return { output, receipt };
    },
    async getCompletion(operationKey) {
      checkAbort(signal);
      return structuredClone(completions.get(operationKey));
    }
  };
}

/** Run one attempt. persistEvidence(record) returns { private_reference } after the write,
 * using the opaque key supplied on the record. A missing acknowledgment stops the run. Pass back
 * only acknowledged page records in keptReadings. Both callbacks and all storage belong to
 * the caller. Marks use half-open UTF-16 offsets into the exact reading page. */
export async function runJournalReading({ pages, readingToken, attestationKey, persistEvidence,
  keptReadings = [], heldBackPages = [], worker, signal, onStatus, timeoutMs = 900_000 }) {
  if (typeof readingToken !== "string" || !/^reading-[a-f0-9]{32}$/u.test(readingToken) || typeof persistEvidence !== "function")
    throw failure("JOURNAL_READING_INPUT_INVALID");
  checkAbort(signal);
  const sourceSha256 = hash(pages.map((p) => p.source_page_sha256).join(""));
  const pageRef = (page) => "reading-first:page:" + hash(readingToken + ":" + sourceSha256 + ":" + page);
  const kept = new Map();
  for (const record of keptReadings) {
    const page = pages[record.page - 1];
    if (!page || record.generation !== readingToken || record.source_sha256 !== sourceSha256 ||
        record.source_page_sha256 !== page.source_page_sha256 || record.private_reference !== pageRef(record.page) ||
        kept.has(record.page)) throw failure("KEPT_READING_INVALID");
    kept.set(record.page, record);
  }

  // Within this reading only. R2 owns any cross-upload matching and retention.
  const heldBack = new Map();
  for (const { page, reason } of heldBackPages) {
    if (!Number.isSafeInteger(page) || pages[page - 1]?.required_modalities !== "text" ||
        !pages[page - 1].text.trim() || !["tool_refused", "reader_output_invalid"].includes(reason) ||
        kept.has(page) || heldBack.has(page)) throw failure("HELD_BACK_PAGE_INVALID");
    heldBack.set(page, reason);
  }
  const evidence = new Map();
  const marks = {};
  const pageAnswers = new Map();
  const started = performance.now();
  const status = { pagesRead: 0, pagesNotRead: 0, pagesToRead: pages.length, currentPage: null, callsMade: 0, notRead: [] };
  let callTime = 0, finishedCalls = 0, finishedSummaries = 0;
  // Estimate the normal twelve-page batches and their higher levels. Already-kept pages
  // need no page call. Actual batches may be smaller when findings are long.
  let summaries = 0;
  for (let width = pages.length; width > 0;) {
    width = Math.ceil(width / 12);
    summaries += width;
    if (width === 1) break;
  }
  let pageCallsLeft = pages.filter((p) => p.required_modalities === "text" && p.text.trim() &&
    p.text.length <= 60_000 && !kept.has(p.page) && !heldBack.has(p.page)).length;
  const snapshot = () => {
    const remaining = pageCallsLeft + (status.pagesNotRead ? 0 : Math.max(0, summaries - finishedSummaries));
    return { ...status, minutesSoFar: (performance.now() - started) / 60_000,
      minutesLeft: finishedCalls < 3 ? null : remaining * callTime / finishedCalls / 60_000 };
  };
  function notify() {
    if (!onStatus) return;
    try {
      Promise.resolve(onStatus(structuredClone(snapshot()))).catch(() => {});
    } catch { /* Progress is advisory, including at call start and attempt end. */ }
  }
  const port = readingPort({ worker, generation: readingToken, kept, pageAnswers, signal, timeoutMs,
    startCall(page) { status.currentPage = page; status.callsMade++; notify(); },
    finishCall(ms) { callTime += ms; finishedCalls++; },
    summaryDone() { finishedSummaries++; } });
  const adapter = createReadingFirstPortAdapter({
    port, generation: readingToken, sourceSha256, grant: { purpose: "organize_search" },
    readEvidence: (ref) => evidence.get(ref),
    knownState: { source_scope: "journal_only", known_vs_new_scope: "imported_journal_only",
      case_history_comparison: "pending_separate_authorized_step" }
  });

  async function keep(record) {
    checkAbort(signal);
    // A stopped attempt can leave its summary in a write-once store. A resumed attempt
    // verifies and writes a fresh summary while retaining the original page references.
    const ref = record.page ? pageRef(record.page) : "reading-first:synthesis:" + readingToken + ":" + randomUUID();
    const previous = kept.get(record.page);
    if (record.page && !previous) {
      const { indices, anchors, workerReceipt } = pageAnswers.get(record.page);
      const verified = record.observation.exact_source_anchors;
      const mark = markedSpans(indices, verified);
      const quoteSpellings = {};
      verified.forEach((anchor, i) => {
        if (anchor.exact_text.length > 1200) quoteSpellings[i] = anchors[i];
      });
      record = { ...record, mark, workerReceipt, ...(Object.keys(quoteSpellings).length ? { quoteSpellings } : {}) };
    }
    if (previous) {
      if (!isDeepStrictEqual(record.observation, previous.observation)) throw failure("KEPT_READING_INVALID");
    } else {
      const saved = await persistEvidence(structuredClone({ ...record, private_reference: ref }));
      if (saved?.private_reference !== ref) throw failure("JOURNAL_READING_FIRST_SOURCE_PERSISTENCE_FAILED");
    }
    checkAbort(signal);
    if (record.page) {
      evidence.set(ref, record);
      marks[record.page] = previous ? previous.mark : record.mark;
      pageAnswers.delete(record.page);
    }
    return { private_reference: ref };
  }

  // The producer alone settles a page. Its live event gives the pending count, while its
  // complete result gives the reasons. In this serial adapter, a settled pending text page
  // either had a failed call, or its returned evidence did not pass the producer's checks.
  let readerFailed, failureCode;
  async function reader(request) {
    readerFailed = false;
    failureCode = null;
    try {
      checkAbort(signal);
      if (heldBack.has(request.page)) throw failure(heldBack.get(request.page) === "tool_refused"
        ? "JOURNAL_SOURCE_TOOL_REFUSED" : "INVALID_STRUCTURED_OUTPUT");
      return await adapter.reader(request);
    } catch (error) {
      readerFailed = true;
      failureCode = error?.code;
      throw error;
    } finally {
      if (!kept.has(request.page) && !heldBack.has(request.page) && request.text.length <= 60_000) pageCallsLeft--;
    }
  }
  function pendingReason(page) {
    if (page.required_modalities !== "text") return "visual_pending";
    if (!page.text.trim()) return "source_unavailable";
    if (!readerFailed) return "reader_evidence_invalid";
    if (failureCode === "JOURNAL_SOURCE_TOOL_REFUSED") return "tool_refused";
    if (failureCode === "INVALID_STRUCTURED_OUTPUT") return "reader_output_invalid";
    return "reader_unavailable";
  }
  function onProgress(event) {
    if (event.waiting_on_page) status.currentPage = event.waiting_on_page;
    else {
      if (event.pending > status.pagesNotRead) {
        const page = pages[event.through_page - 1];
        status.notRead.push({ page: page.page, reason: pendingReason(page) });
      }
      status.currentPage = null;
      status.pagesRead = event.read;
      status.pagesNotRead = event.pending;
      status.pagesToRead = pages.length - event.through_page;
    }
    notify();
  }
  let result;
  try {
    result = await produceReadingFirstJournal({
      pages, sourceSha256, generation: readingToken, archiveReceiptRef: "reading-first:source:" + sourceSha256,
      attestationKey, ...adapter, persistEvidence: keep, reader, onProgress
    });
    checkAbort(signal);
  } finally {
    status.currentPage = null;
    notify();
  }
  return { result, marks, status: snapshot() };
}
