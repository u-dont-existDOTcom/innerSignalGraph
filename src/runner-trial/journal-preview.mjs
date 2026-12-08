import { isUtf8 } from "node:buffer";
import { on } from "node:events";
import { Worker } from "node:worker_threads";
import { runnerPeopleView } from "./people.mjs";
import { JOURNAL_CONSENT_WORDS_VERSION } from "./clients.mjs";
import { RUNNER_TRIAL_CASE_ID_PATTERN } from "./switch.mjs";

export const RUNNER_JOURNAL_PREVIEW_PATH = "/v1/runner/journal/preview";
const MAX_BYTES = 64 * 1024 * 1024;
const PDF_HEADER = Buffer.from("%PDF-");
const ZIP_HEADERS = Object.freeze(["504b0304", "504b0506", "504b0708"].map((hex) => Buffer.from(hex, "hex")));
const FORMATS = Object.freeze({ pdf: "pdf", txt: "text", md: "text", markdown: "text", docx: "docx" });
const BAD_KIND = "Choose a PDF, UTF-8 text or Markdown file, or a Word document that matches its extension.";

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

// Parsing finishes first. Counting still runs off the request loop, and the route waits for
// this thread to end on success, failure or cancellation before answering or releasing its slot.
function countPreview(parsed, kind, sizeBytes, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./journal-preview-counts.mjs", import.meta.url), {
      workerData: { parsed, kind, sizeBytes },
      env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      stdout: true, stderr: true
    });
    worker.stdout.resume();
    worker.stderr.resume();
    let summary;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      void worker.terminate();
    };
    const timer = setTimeout(stop, 30_000);
    timer.unref();
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", (result) => { summary = result; });
    worker.on("error", () => { /* The exit settles the request with fixed words. */ });
    worker.once("exit", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (!stopped && code === 0 && summary) resolve(summary);
      else reject(new Error("Preview counting failed."));
    });
  });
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
    const { parseJournalPreview } = await import("./journal-preview-parser.mjs");
    cancelIfClosing();
    const { kindMismatch, parsed } = await parseJournalPreview(upload, format, MAX_BYTES, signal);
    cancelIfClosing();
    signal.throwIfAborted();
    if (kindMismatch) return badKind();
    if (!parsed) return unreadable();
    const counts = await countPreview(parsed, kind, upload.length, signal);
    cancelIfClosing();
    signal.throwIfAborted();
    return { status: 200, body: counts };
  } catch {
    cancelIfClosing();
    return signal.reason?.status ? signal.reason : unreadable();
  } finally {
    clearInterval(stopWatching);
    req.socket.removeListener("close", disconnected);
    previewRunning = false;
  }
}
