import { isUtf8 } from "node:buffer";
import { Worker } from "node:worker_threads";
import { runnerPeopleView } from "./people.mjs";
import { JOURNAL_CONSENT_WORDS_VERSION } from "./clients.mjs";
import { RUNNER_TRIAL_CASE_ID_PATTERN } from "./switch.mjs";

export const RUNNER_JOURNAL_PREVIEW_PATH = "/v1/runner/journal/preview";
const MAX_BYTES = 64 * 1024 * 1024;
const PDF_HEADER = Buffer.from("%PDF-");
const ZIP_HEADERS = [0x04034b50, 0x06054b50, 0x08074b50];
const FORMATS = Object.freeze({ pdf: "pdf", txt: "text", md: "text", markdown: "text", docx: "docx" });
const BAD_KIND = "Choose a PDF, UTF-8 text or Markdown file, or a Word document that matches its extension.";

const refusal = (status, code, error) => ({ status, body: { code, error } });
const tooLarge = () => refusal(413, "RUNNER_BODY_TOO_LARGE", "Choose a journal file of at most 64 MB.");
const unreadable = () => refusal(400, "RUNNER_JOURNAL_PREVIEW_PARSE", "The journal file could not be read.");
const badKind = () => refusal(400, "RUNNER_JOURNAL_PREVIEW_KIND", BAD_KIND);
const unknownCase = () => refusal(404, "RUNNER_CASE_UNKNOWN", "This case isn't one of the runner trial's clients.");

// Both loopback listeners admit through this single slot. The slot holds only a boolean.
let previewRunning = false;

function matchesFormat(bytes, format) {
  const pdf = bytes.subarray(0, PDF_HEADER.length).equals(PDF_HEADER);
  const zipHeader = bytes.length >= 4 ? bytes.readUInt32LE(0) : null;
  if (format === "pdf") return pdf;
  if (format === "docx") return zipHeader === ZIP_HEADERS[0];
  return !pdf && !ZIP_HEADERS.includes(zipHeader) && isUtf8(bytes);
}

async function readJournalBytes(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  const upload = Buffer.allocUnsafeSlow(bytes);
  let offset = 0;
  for (const chunk of chunks) offset += chunk.copy(upload, offset);
  return upload;
}

// An isolated thread runs the bounded parser child and counts the result off the request loop.
// Reply after the thread exits, so neither it nor the parser can retain the upload after the response.
function parseAndCount(bytes, format, kind) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./journal-preview-counts.mjs", import.meta.url), {
      workerData: { bytes, byteLimit: MAX_BYTES, format, kind },
      transferList: [bytes.buffer],
      env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      stdout: true, stderr: true
    });
    worker.stdout.resume();
    worker.stderr.resume();
    let summary;
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      void worker.terminate();
    }, 60_000);
    timer.unref();
    worker.once("message", (result) => { summary = result; });
    worker.on("error", () => { /* The exit settles the request with fixed words. */ });
    worker.once("exit", (code) => {
      clearTimeout(timer);
      if (!expired && code === 0 && summary) resolve(summary);
      else reject(new Error("Preview processing failed."));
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
  try {
    const { people } = await runnerPeopleView({ trialDir, grantedCaseIds });
    const client = people.find((person) => person.kind === "client" && person.caseId === caseId);
    if (!client) return unknownCase();
    if (client.journalConsent !== "confirmed" || client.journalConsentWords !== JOURNAL_CONSENT_WORDS_VERSION) {
      return refusal(409, "RUNNER_JOURNAL_CONSENT_REQUIRED", "The preview needs this client's journal consent in the new words.");
    }
    const nowClosing = closing();
    if (nowClosing) return nowClosing;
    const bytes = await readJournalBytes(req);
    if (bytes === null) return tooLarge();
    const format = FORMATS[kind];
    if (!matchesFormat(bytes, format)) return badKind();
    const summary = await parseAndCount(bytes, format, kind);
    if (summary.kindMismatch) return badKind();
    return summary.counts ? { status: 200, body: summary.counts } : unreadable();
  } catch {
    return unreadable();
  } finally {
    previewRunning = false;
  }
}
