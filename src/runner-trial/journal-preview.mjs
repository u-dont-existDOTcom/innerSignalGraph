import { isUtf8 } from "node:buffer";
import { on } from "node:events";
import { runnerPeopleView } from "./people.mjs";
import { JOURNAL_CONSENT_WORDS_VERSION } from "./clients.mjs";
import { RUNNER_TRIAL_CASE_ID_PATTERN } from "./switch.mjs";

export const RUNNER_JOURNAL_PREVIEW_PATH = "/v1/runner/journal/preview";
const MAX_BYTES = 64 * 1024 * 1024;
const PDF_HEADER = Buffer.from("%PDF-");
const ZIP_HEADERS = Object.freeze(["504b0304", "504b0506", "504b0708"].map((hex) => Buffer.from(hex, "hex")));
const FORMATS = Object.freeze({ pdf: "pdf", txt: "text", md: "text", markdown: "text", docx: "docx" });
const BAD_KIND = "Choose a PDF, UTF-8 text or Markdown file, or a Word document that matches its extension.";
const SUMMARY_FIELDS = Object.freeze(["kind", "firstDate", "lastDate", "numericDateOrder", "coldTestPossible"]);
const NUMERIC_FIELDS = Object.freeze([
  "sizeBytes", "entries", "passages", "undatedEntries", "ambiguousDates", "writingDays",
  "readingPages", "unreadablePages", "readingCalls", "readingSecondsMin", "readingSecondsMax"
]);
const PDF_FIELDS = Object.freeze(["pdfPages", "pdfPagesWithoutText", "pdfPagesWithPictures", "pdfPagesReadingOrderReview"]);

const refusal = (status, code, error) => ({ status, body: { code, error } });
const tooLarge = () => refusal(413, "RUNNER_BODY_TOO_LARGE", "Choose a journal file of at most 64 MB.");
const unreadable = () => refusal(400, "RUNNER_JOURNAL_PREVIEW_PARSE", "The journal file could not be read.");
const badKind = () => refusal(400, "RUNNER_JOURNAL_PREVIEW_KIND", BAD_KIND);
const unknownCase = () => refusal(404, "RUNNER_CASE_UNKNOWN", "This case isn't one of the runner trial's clients.");

// Both loopback listeners admit through this single slot. The slot holds only a boolean.
let previewRunning = false;

function prefixDecision(prefix, format) {
  const required = format === "pdf" ? PDF_HEADER : format === "docx" ? ZIP_HEADERS[0] : null;
  if (required) {
    if (!required.subarray(0, prefix.length).equals(prefix)) return false;
    return prefix.length === required.length ? true : null;
  }
  for (const magic of [PDF_HEADER, ...ZIP_HEADERS]) {
    if (magic.subarray(0, prefix.length).equals(prefix)) return prefix.length === magic.length ? false : null;
  }
  return true;
}

async function readJournalBytes(req, format, signal) {
  const prefix = Buffer.alloc(PDF_HEADER.length);
  let prefixLength = 0;
  let length = 0;
  let accepted = null;
  const chunks = [];
  const readable = on(req, "readable", { signal, close: ["end"] });
  for await (const [] of readable) {
    signal.throwIfAborted();
    while (accepted === null) {
      const byte = req.read(1);
      if (byte === null) break;
      prefix[prefixLength++] = byte[0];
      length += 1;
      accepted = prefixDecision(prefix.subarray(0, prefixLength), format);
      if (accepted === false) return { refusal: badKind() };
    }
    if (!accepted) continue;
    for (let chunk = req.read(); chunk !== null; chunk = req.read()) {
      length += chunk.length;
      if (length > MAX_BYTES) return { refusal: tooLarge() };
      chunks.push(chunk);
    }
  }

  if (!accepted && format !== "text") return { refusal: badKind() };
  // The upload owns its backing store, including for files small enough for Node's Buffer pool.
  const upload = Buffer.allocUnsafeSlow(length);
  let offset = prefix.copy(upload, 0, 0, prefixLength);
  for (const chunk of chunks) offset += chunk.copy(upload, offset);
  if (format === "text" && !isUtf8(upload)) return { refusal: badKind() };
  return { upload };
}

function isPreviewDate(value) {
  if (value === null) return true;
  if (typeof value !== "string" || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/u.test(value)) return false;
  // The date reader also returns headings that give only a year or a month.
  const day = value + "-01-01".slice(0, 10 - value.length);
  const date = new Date(day + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

function isPreviewCounts(counts, kind) {
  if (counts === null || typeof counts !== "object" || Array.isArray(counts)) return false;
  const numbers = kind === "pdf" ? [...NUMERIC_FIELDS, ...PDF_FIELDS] : NUMERIC_FIELDS;
  const fields = [...SUMMARY_FIELDS, ...numbers];
  return Object.keys(counts).length === fields.length &&
    fields.every((field) => Object.hasOwn(counts, field)) &&
    numbers.every((field) => Number.isSafeInteger(counts[field]) && counts[field] >= 0) &&
    counts.kind === kind &&
    isPreviewDate(counts.firstDate) && isPreviewDate(counts.lastDate) &&
    (counts.numericDateOrder === "month-first" || counts.numericDateOrder === "day-first") &&
    typeof counts.coldTestPossible === "boolean";
}

export async function previewRunnerJournal(req, { trialDir, ownerCaseId, grantedCaseIds, closingState, closingWords }) {
  const closing = () => {
    const state = closingState();
    return state === "open" ? null : refusal(503, "RUNNER_CLOSING", closingWords[state]);
  };
  const alreadyClosing = closing();
  if (alreadyClosing) return alreadyClosing;
  if (previewRunning) return refusal(409, "RUNNER_JOURNAL_PREVIEW_BUSY", "A journal preview is being read: try again in a moment.");
  const kind = req.headers["x-journal-kind"];
  if (typeof kind !== "string" || !Object.hasOwn(FORMATS, kind)) return badKind();
  if (req.headers["content-type"] !== "application/octet-stream") {
    return refusal(415, "RUNNER_JOURNAL_PREVIEW_MEDIA_TYPE", "Send the journal file as application/octet-stream.");
  }
  if (Number(req.headers["content-length"]) > MAX_BYTES) return tooLarge();
  const caseId = req.headers["x-runner-case-id"];
  if (typeof caseId !== "string" || caseId === ownerCaseId || !RUNNER_TRIAL_CASE_ID_PATTERN.test(caseId)) return unknownCase();

  previewRunning = true;
  const controller = new AbortController();
  const { signal } = controller;
  const disconnected = () => controller.abort();
  req.socket.once("close", disconnected);
  // Both the launcher's work gate and the terminal's shutdown flag are existing read-only
  // signals. A stalled upload has no events of its own to wake it when either starts closing.
  const cancelIfClosing = () => {
    const refusal = closing();
    if (refusal) controller.abort(refusal);
  };
  const stopWatching = setInterval(cancelIfClosing, 25);
  stopWatching.unref();
  try {
    const { people } = await runnerPeopleView({ trialDir, grantedCaseIds });
    const client = people.find((person) => person.kind === "client" && person.caseId === caseId);
    if (!client) return unknownCase();
    if (client.journalConsent !== "confirmed" || client.journalConsentWords !== JOURNAL_CONSENT_WORDS_VERSION) {
      return refusal(409, "RUNNER_JOURNAL_CONSENT_REQUIRED", "The preview needs this client's journal consent in the new words.");
    }
    const nowClosing = closing();
    if (nowClosing) return nowClosing;
    const format = FORMATS[kind];
    const { upload, refusal: readRefusal } = await readJournalBytes(req, format, signal);
    cancelIfClosing();
    signal.throwIfAborted();
    if (readRefusal) return readRefusal;
    const { runJournalPreviewChild } = await import("./journal-preview-parser.mjs");
    cancelIfClosing();
    const reply = await runJournalPreviewChild(upload, format, kind, MAX_BYTES, signal);
    cancelIfClosing();
    signal.throwIfAborted();
    if (reply === null || typeof reply !== "object" || Array.isArray(reply) || Object.keys(reply).length !== 1) return unreadable();
    if (kind === "docx" && Object.hasOwn(reply, "code") && reply.code === "DOCX_KIND_MISMATCH") return badKind();
    return Object.hasOwn(reply, "counts") && isPreviewCounts(reply.counts, kind)
      ? { status: 200, body: reply.counts }
      : unreadable();
  } catch {
    cancelIfClosing();
    return signal.reason?.status ? signal.reason : unreadable();
  } finally {
    clearInterval(stopWatching);
    req.socket.removeListener("close", disconnected);
    previewRunning = false;
  }
}
