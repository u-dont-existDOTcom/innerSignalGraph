import assert from "node:assert/strict";
import childProcesses from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import timers from "node:timers";
import { serialize } from "node:v8";
import { createStoredZip } from "../src/core/zip.mjs";
import { JOURNAL_SCHEMA_NAMES } from "../src/journal-import/contracts.mjs";
import { MockProvider } from "../src/providers/mock.mjs";
import { readRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";
import { createRunnerPeopleWrites } from "../src/runner-trial/people.mjs";
import { createEncryptedPrivateCaseStore } from "../src/storage/private-case-store.mjs";
import { runnerPeopleServer } from "./helpers/runner-people-server.mjs";

const PREVIEW = "/v1/runner/journal/preview";
const PEOPLE = "/v1/runner/people";
const CONSENT = "/v1/runner/consent";
const MARKER = "mock-journal-excerpt-must-stay-private-49f7";
const UNKNOWN_CASE = "case-00000000-0000-4000-8000-000000000000";
const MIB = 1024 * 1024;

async function currentClient(server) {
  const response = await server.request(PEOPLE);
  assert.equal(response.status, 200);
  return (await response.json()).people[1];
}

async function setConsent(server, action) {
  const { caseId, journalRecord } = await currentClient(server);
  const response = await server.request(CONSENT, {
    caseId, part: "journal", expected: journalRecord, action, ...(action === "confirm" ? { words: 2 } : {})
  });
  assert.equal(response.status, 200, await response.text());
  return caseId;
}

function previewHeaders(server, caseId, kind = "txt") {
  return { origin: server.base, "content-type": "application/octet-stream", "x-runner-case-id": caseId, "x-journal-kind": kind };
}

// The caller can deliberately leave a chunked upload unfinished. A refusal that waits for the
// body cannot finish this request, so the timeout catches reading before admission.
function beginPreview(server, headers, method = "POST", timeoutMs = 5_000) {
  const pending = Promise.withResolvers();
  const request = http.request(server.base + PREVIEW, { method, headers, agent: false }, async (response) => {
    try {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      pending.resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(raw), raw });
    } catch (error) { pending.reject(error); }
  });
  request.on("error", (error) => pending.reject(error));
  request.setTimeout(timeoutMs, () => request.destroy(new Error("The journal preview didn't answer.")));
  return { request, result: pending.promise };
}

async function postPreview(server, caseId, kind, bytes, timeoutMs) {
  const body = Buffer.from(bytes);
  const pending = beginPreview(server, { ...previewHeaders(server, caseId, kind), "content-length": body.length }, "POST", timeoutMs);
  pending.request.end(body);
  return pending.result;
}

async function refuseBeforeBody(server, headers, status, code, method) {
  const pending = beginPreview(server, { "transfer-encoding": "chunked", ...headers }, method);
  pending.request.flushHeaders();
  try {
    const response = await pending.result;
    assertResponse(response, status, code);
    return response.body;
  } finally { pending.request.destroy(); }
}

function assertResponse(response, status, code) {
  assert.equal(response.status, status, response.raw);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.body.code, code);
  assert.ok(!response.raw.includes(MARKER));
}

function observePreviewForks(t, onStart = () => {}, changeOptions = (options) => options) {
  const { fork } = childProcesses;
  let calls = 0;
  childProcesses.fork = (script, args, options) => {
    if (!String(script).endsWith("/runner-trial/journal-preview-child.mjs")) return fork(script, args, options);
    calls += 1;
    const child = fork(script, args, changeOptions(options, calls));
    onStart(child, calls, options);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcesses.fork = fork;
    syncBuiltinESMExports();
  });
  return { callCount: () => calls };
}

function stubPreviewChild(t, script, observe = () => {}) {
  const started = Promise.withResolvers();
  const forks = observePreviewForks(t, (child, count) => {
    if (count !== 1) return;
    t.after(() => child.kill("SIGKILL"));
    const exit = once(child, "exit");
    const closed = once(child, "close");
    child.stdout.once("data", () => started.resolve({ child, exit, closed }));
    observe(child);
  }, (options, count) => count === 1 ? {
    ...options, execArgv: ["--eval", script], stdio: ["ignore", "pipe", "ignore", "ipc"]
  } : options);
  const waitUntilStarted = (preview) => Promise.race([
    started.promise, preview.then((response) => assert.fail(`The preview child did not start: ${response.raw}`))
  ]);
  return { forks, waitUntilStarted };
}

function stalledPreviewChild(t, { reply = false, exitEarly = false, phase = "parse", observe } = {}) {
  const textAdapter = new URL("../src/journal-import/parsers/text-adapter.mjs", import.meta.url).href;
  const script = String.raw`
    process.once("message", async ({ inputBytes, byteLimit }) => {
      if (!inputBytes.byteLength) process.exit(3);
      ${phase === "count" ? `await (await import(${JSON.stringify(textAdapter)})).parseUtf8File({ inputBytes, byteLimit });` : ""}
      ${reply ? 'process.send({ code: "PREVIEW_FAILED" });' : ""}
      process.stdout.write("active\n");
      ${exitEarly ? 'process.exitCode = 5; process.disconnect();' : 'setInterval(() => {}, 1000);'}
    });
  `;
  return stubPreviewChild(t, script, observe);
}

function virtualPreviewBudget(t) {
  const { setTimeout, clearTimeout } = timers;
  const durations = [];
  const pending = new Map();
  let elapsed = 0;
  timers.setTimeout = (callback, duration, ...args) => {
    if (duration !== 30_000 && duration !== 60_000) return setTimeout(callback, duration, ...args);
    durations.push(duration);
    const handle = setTimeout(() => {}, duration);
    pending.set(handle, { dueAt: elapsed + duration, expire: () => callback(...args) });
    return handle;
  };
  timers.clearTimeout = (handle) => {
    pending.delete(handle);
    clearTimeout(handle);
  };
  syncBuiltinESMExports();
  t.after(() => {
    for (const handle of pending.keys()) clearTimeout(handle);
    timers.setTimeout = setTimeout;
    timers.clearTimeout = clearTimeout;
    syncBuiltinESMExports();
  });
  return {
    durations,
    advance(advanceMs) {
      elapsed += advanceMs;
      for (const [handle, { dueAt, expire }] of pending) {
        if (elapsed < dueAt) continue;
        timers.clearTimeout(handle);
        expire();
      }
    }
  };
}

function holdLauncherClose(child) {
  const allowClose = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const register = child.once.bind(child);
  child.once = (event, listener) => event === "close"
    ? register(event, (...args) => {
      void allowClose.promise.then(() => {
        listener(...args);
        delivered.resolve();
      });
    })
    : register(event, listener);
  return { release: allowClose.resolve, delivered: delivered.promise };
}

const entries = (body) => ({
  entries: body.entries, passages: body.passages, undatedEntries: body.undatedEntries,
  firstDate: body.firstDate, lastDate: body.lastDate, writingDays: body.writingDays,
  ambiguousDates: body.ambiguousDates, numericDateOrder: body.numericDateOrder
});

const reading = (body) => ({
  readingPages: body.readingPages, unreadablePages: body.unreadablePages, readingCalls: body.readingCalls,
  readingSecondsMin: body.readingSecondsMin, readingSecondsMax: body.readingSecondsMax, coldTestPossible: body.coldTestPossible
});

const shortEstimate = Object.freeze({
  readingPages: 1, unreadablePages: 0, readingCalls: 2, readingSecondsMin: 30, readingSecondsMax: 90, coldTestPossible: false
});

const validTextCounts = Object.freeze({
  kind: "txt", sizeBytes: Buffer.byteLength(MARKER), entries: 1, passages: 1, undatedEntries: 1,
  ambiguousDates: 0, writingDays: 0, firstDate: null, lastDate: null, numericDateOrder: "month-first",
  ...shortEstimate
});

function streamObject(content, dictionary = "") {
  const bytes = Buffer.from(content);
  return Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${bytes.length} >>\nstream\n`), bytes, Buffer.from("\nendstream")]);
}

function pdfWithPageStreams(streams) {
  const page = (contents) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]
    /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents ${contents} 0 R >>`;
  const kids = streams.map((_, index) => `${5 + index * 2} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${streams.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    streamObject([255, 0, 0], "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8"),
    ...streams.flatMap((stream, index) => [page(6 + index * 2), streamObject(stream)])
  ];
  const chunks = [Buffer.from("%PDF-1.7\n")];
  let offset = chunks[0].length;
  const xref = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f "];
  for (const [index, value] of objects.entries()) {
    xref.push(`${String(offset).padStart(10, "0")} 00000 n `);
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(value), Buffer.from("\nendobj\n")]);
    chunks.push(object);
    offset += object.length;
  }
  xref.push("trailer", `<< /Size ${objects.length + 1} /Root 1 0 R >>`, "startxref", String(offset), "%%EOF", "");
  return Buffer.concat([...chunks, Buffer.from(xref.join("\n"))]);
}

function inventedPdf() {
  const image = "q 40 0 0 40 72 500 cm /Im1 Do Q";
  const lines = (day, body, top = 700) => `BT /F1 12 Tf 72 ${top} Td (Date: ${day} March 2019) Tj 0 -30 Td (${body}) Tj ET`;
  return pdfWithPageStreams([
    lines(3, "First invented note."), "", `${image}\n${lines(4, "The illustrated entry.")}`,
    `${lines(5, "Lower invented lines.", 140)}\nBT /F1 12 Tf 72 690 Td (Higher line read later.) Tj ET`, image
  ]);
}

function inventedWord() {
  const document = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const para = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const tracked = (kind, text, node = "t") => `<w:p><w:${kind}><w:r><w:${node}>${text}</w:${node}></w:r></w:${kind}></w:p>`;
  return createStoredZip([
    { name: "word/document.xml", data: `<w:document xmlns:w="${document}"><w:body>
      ${para("Date: 3 March 2019")}${para("First entry with prose.")}
      ${tracked("del", "Date: 1 January 2019", "delText")}
      ${tracked("moveFrom", "Date: 1 January 2020")}
      ${tracked("ins", "Date: 4 March 2019")}${para("A new note after a revision.")}
      <w:tbl><w:tr><w:tc>${tracked("moveTo", "Date: 5 March 2019")}</w:tc>
      <w:tc>${para("Invented table entry.")}</w:tc></w:tr></w:tbl>
    </w:body></w:document>` },
    { name: "word/header1.xml", data: `<w:hdr xmlns:w="${document}">${para("Date: 1 January 2018")}</w:hdr>` },
    { name: "word/footnotes.xml", data: `<w:footnotes xmlns:w="${document}"><w:footnote w:id="1">${para("Date: 1 January 2017")}</w:footnote></w:footnotes>` }
  ]);
}

test("journal preview counts Text and both Markdown kinds using the quote index's date rules", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const bytes = Buffer.from([
    `\ufeffInvented preface ${MARKER}.`, "## 18 April 2020", "The first invented entry.",
    "Date: 4/5/2020", "Another invented entry.", "Monday", "An entry with no date of its own.",
    "Date: 27 May 2020", "A note on the last day.", "## 27 May 2020", "A second note on the last day."
  ].join("\n\n"));
  for (const kind of ["txt", "md", "markdown"]) {
    await t.test(kind, async () => {
      const response = await postPreview(server, caseId, kind, bytes);
      assertResponse(response, 200);
      assert.equal(response.body.kind, kind);
      assert.equal(response.body.sizeBytes, bytes.length);
      assert.deepEqual(entries(response.body), {
        entries: 6, passages: 11, undatedEntries: 2, firstDate: "2020-04-18", lastDate: "2020-05-27",
        writingDays: 3, ambiguousDates: 1, numericDateOrder: "day-first"
      });
      assert.deepEqual(reading(response.body), shortEstimate);
    });
  }
});

test("journal preview counts writing beside a date or under a date-only heading", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  for (const [text, passages, writingDays] of [
    ["3 March 2019 — I walked home.", 1, 1],
    ["## 3 March 2019\n\nI walked home.", 2, 1],
    ["## 3 March 2019", 1, 0],
    ["2019-03-03T21:40:00+00:00", 1, 0]
  ]) {
    const response = await postPreview(server, caseId, "md", text);
    assertResponse(response, 200);
    assert.deepEqual(entries(response.body), {
      entries: 1, passages, undatedEntries: 0, firstDate: "2019-03-03", lastDate: "2019-03-03",
      writingDays, ambiguousDates: 0, numericDateOrder: "month-first"
    }, text);
  }
});

test("yearless date headings keep their clock separate from writing and recognize a required final dot", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const journal = "2019\n\n3 March, 9:40 pm\n\n4 March, 21h30 — Waited.\n\n3.10. — Continued.";
  const response = await postPreview(server, caseId, "txt", journal);
  assertResponse(response, 200);
  assert.equal(response.body.entries, 4);
  assert.equal(response.body.writingDays, 2);
});

test("every accepted date heading needs a letter or digit besides its first clock", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  for (const [heading, yearless, day, writingDays] of [
    ["4 Mar., 9:40 pm", true, "2019-03-04", 0],
    ["4 Mar., at 9:40 pm", true, "2019-03-04", 0],
    ["4 mars, à 21h", true, "2019-03-04", 0],
    ["4 mars, a\u0300 21h", true, "2019-03-04", 0],
    ["3 March 2019, 9:40 pm", false, "2019-03-03", 0],
    ["le 1er août, 21h", true, "2019-08-01", 0],
    ["2019-03-03T09:40Z", false, "2019-03-03", 0],
    ["3 March 2019 — I walked home.", false, "2019-03-03", 1],
    ["4 Mar., 9:40 pm, I walked home.", true, "2019-03-04", 1],
    ["3 March 2019, à 9.40 p.m. — …", false, "2019-03-03", 0],
    ["2019-03-03, 09:40, 21h", false, "2019-03-03", 1],
    ["2019-03-03T0940Z", false, "2019-03-03", 0],
    ["2019-03-03T09:40Z — ٣", false, "2019-03-03", 1],
    ["2019-03-03\n\n… !", false, "2019-03-03", 0]
  ]) {
    const text = yearless ? "2019\n\n" + heading : heading;
    const response = await postPreview(server, caseId, "txt", text);
    assertResponse(response, 200);
    assert.equal(response.body.entries, yearless ? 2 : 1, heading);
    assert.equal(response.body.lastDate, day, heading);
    assert.equal(response.body.writingDays, writingDays, heading);
  }
});

test("journal preview counts blank, illustrated and reading-order PDF pages and their union for the estimate", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const bytes = inventedPdf();
  const response = await postPreview(server, caseId, "pdf", bytes);
  assertResponse(response, 200);
  const { kind, sizeBytes, pdfPages, pdfPagesWithoutText, pdfPagesWithPictures, pdfPagesReadingOrderReview } = response.body;
  assert.deepEqual({ kind, sizeBytes, pdfPages, pdfPagesWithoutText, pdfPagesWithPictures, pdfPagesReadingOrderReview }, {
    kind: "pdf", sizeBytes: bytes.length, pdfPages: 5, pdfPagesWithoutText: 2, pdfPagesWithPictures: 2, pdfPagesReadingOrderReview: 1
  });
  assert.deepEqual(entries(response.body), {
    entries: 3, passages: 6, undatedEntries: 0, firstDate: "2019-03-03", lastDate: "2019-03-05",
    writingDays: 3, ambiguousDates: 0, numericDateOrder: "month-first"
  });
  assert.deepEqual(reading(response.body), {
    readingPages: 5, unreadablePages: 3, readingCalls: 3, readingSecondsMin: 60, readingSecondsMax: 180, coldTestPossible: false
  });
});

test("journal preview counts a text-only PDF page past 60,000 characters as unreadable", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const streams = [60_000, 60_001].map((length) => `BT /F1 .01 Tf 72 700 Td (${"x".repeat(length)}) Tj ET`);
  const response = await postPreview(server, caseId, "pdf", pdfWithPageStreams(streams));
  assertResponse(response, 200);
  assert.equal(response.body.pdfPagesWithoutText, 0);
  assert.equal(response.body.pdfPagesWithPictures, 0);
  assert.deepEqual(reading(response.body), {
    readingPages: 2, unreadablePages: 1, readingCalls: 2, readingSecondsMin: 30, readingSecondsMax: 90, coldTestPossible: true
  });
});

test("journal preview counts Word's kept changes and table cells and skips the header and footnote", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const bytes = inventedWord();
  const response = await postPreview(server, caseId, "docx", bytes);
  assertResponse(response, 200);
  assert.equal(response.body.kind, "docx");
  assert.equal(response.body.sizeBytes, bytes.length);
  assert.deepEqual(entries(response.body), {
    entries: 3, passages: 6, undatedEntries: 0, firstDate: "2019-03-03", lastDate: "2019-03-05",
    writingDays: 3, ambiguousDates: 0, numericDateOrder: "month-first"
  });
  assert.deepEqual(reading(response.body), shortEstimate);
});

test("journal preview pins the 24-passage threshold, both reading-page caps, and calls per twelve pages", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const paragraphs = (count, length) => Array.from({ length: count }, (_, i) => `Invented passage ${i}. ${"notes ".repeat(length)}End.`).join("\n\n");
  for (const count of [23, 24]) {
    const response = await postPreview(server, caseId, "txt", paragraphs(count, 24));
    assertResponse(response, 200);
    assert.equal(response.body.passages, count);
    assert.equal(response.body.coldTestPossible, count === 24);
  }
  const tinyHeadings = Array.from({ length: 41 }, (_, i) => `Date: ${1 + i % 27} ${i < 27 ? "March" : "April"} 2019`).join("\n\n");
  const short = await postPreview(server, caseId, "txt", tinyHeadings);
  assertResponse(short, 200);
  assert.equal(short.body.passages, 41);
  assert.equal(short.body.readingPages, 2);

  const long = await postPreview(server, caseId, "txt", paragraphs(52, 160));
  assertResponse(long, 200);
  assert.equal(long.body.passages, 52);
  assert.deepEqual(reading(long.body), {
    readingPages: 13, unreadablePages: 0, readingCalls: 15, readingSecondsMin: 390, readingSecondsMax: 1170, coldTestPossible: true
  });
});

test("journal preview refuses the wrong kind or bytes before it starts its parser", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const parsers = observePreviewForks(t);
  await refuseBeforeBody(server, previewHeaders(server, caseId, MARKER), 400, "RUNNER_JOURNAL_PREVIEW_KIND");
  for (const [kind, bytes] of [
    ["pdf", Buffer.from(MARKER)], ["docx", Buffer.from(MARKER)], ["txt", Buffer.from(`%PDF-${MARKER}`)],
    ["md", inventedWord()], ["markdown", Buffer.concat([Buffer.from(MARKER), Buffer.from([0xff])])]
  ]) {
    assertResponse(await postPreview(server, caseId, kind, bytes), 400, "RUNNER_JOURNAL_PREVIEW_KIND");
  }
  assert.equal(parsers.callCount(), 0);
});

test("wrong file signatures are refused before a stalled body finishes", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const parsers = observePreviewForks(t);
  for (const [kind, chunks] of [
    ["pdf", ["X"]], ["docx", ["P", "DF"]], ["md", ["%P", "DF-"]], ["txt", [Buffer.from([0x50, 0x4b]), Buffer.from([0x03, 0x04])]]
  ]) {
    const pending = beginPreview(server, { ...previewHeaders(server, caseId, kind), "transfer-encoding": "chunked" });
    try {
      for (const chunk of chunks) pending.request.write(chunk);
      assertResponse(await pending.result, 400, "RUNNER_JOURNAL_PREVIEW_KIND");
    } finally { pending.request.destroy(); }
  }
  assert.equal(parsers.callCount(), 0);
});

test("journal preview checks trial and owner-channel access, the exact content type, and the current client consent before reading", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const { caseId } = await currentClient(server);
  const parsers = observePreviewForks(t);
  const headers = previewHeaders(server, caseId);
  const denied = (changes, status, code) => refuseBeforeBody(server, { ...headers, ...changes }, status, code);
  await denied({ origin: "http://127.0.0.1:1" }, 403, "SUPERVISOR_ORIGIN_REFUSED");
  await denied({ host: "example.invalid", origin: "http://example.invalid" }, 403, "SUPERVISOR_ORIGIN_REFUSED");
  await denied({ authorization: `Bearer ${MARKER}` }, 403, "SUPERVISOR_ORIGIN_REFUSED");
  for (const type of ["text/plain", "application/octet-stream; charset=utf-8", "Application/Octet-Stream"]) {
    await denied({ "content-type": type }, 415, "RUNNER_JOURNAL_PREVIEW_MEDIA_TYPE");
  }
  await refuseBeforeBody(server, headers, 404, undefined, "GET");
  for (const unknown of [server.caseId, UNKNOWN_CASE]) {
    await denied({ "x-runner-case-id": unknown }, 404, "RUNNER_CASE_UNKNOWN");
  }
  await denied({}, 409, "RUNNER_JOURNAL_CONSENT_REQUIRED");
  const list = await readRunnerClients(server.home);
  list.clients[0].journal.consent = { confirmed_at: "2020-01-01T00:00:00.000Z", withdrawn_at: null };
  await writeRunnerClients(server.home, list);
  assert.equal((await currentClient(server)).journalConsentWords, 1);
  await denied({}, 409, "RUNNER_JOURNAL_CONSENT_REQUIRED");
  await setConsent(server, "confirm");
  const records = path.join(server.home, "people", "consents.json");
  await fs.chmod(records, 0o644);
  assert.equal((await currentClient(server)).journalConsentWords, null);
  await denied({}, 409, "RUNNER_JOURNAL_CONSENT_REQUIRED");
  await fs.chmod(records, 0o600);
  await setConsent(server, "withdraw");
  await denied({}, 409, "RUNNER_JOURNAL_CONSENT_REQUIRED");

  const disabled = await runnerPeopleServer(t, { enabled: false });
  await refuseBeforeBody(disabled, previewHeaders(disabled, caseId), 404);
  assert.equal(parsers.callCount(), 0);
});

test("journal preview refuses an oversized length up front and a chunked body before its end", { timeout: 20_000 }, async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const parsers = observePreviewForks(t);
  const headers = previewHeaders(server, caseId);
  const oversized = beginPreview(server, { ...headers, "content-length": 64 * MIB + 1 });
  oversized.request.flushHeaders();
  try { assertResponse(await oversized.result, 413, "RUNNER_BODY_TOO_LARGE"); }
  finally { oversized.request.destroy(); }

  const chunked = beginPreview(server, { ...headers, "transfer-encoding": "chunked" });
  try {
    const chunk = Buffer.alloc(MIB, "a");
    for (let index = 0; index < 64; index += 1) {
      await Promise.race([
        new Promise((resolve, reject) => chunked.request.write(chunk, (error) => error ? reject(error) : resolve())),
        chunked.result.then((response) => assert.fail(`The preview refused the body within its limit: ${response.raw}`))
      ]);
    }
    chunked.request.write("x");
    assertResponse(await chunked.result, 413, "RUNNER_BODY_TOO_LARGE");
  } finally { chunked.request.destroy(); }
  assert.equal(parsers.callCount(), 0);
});

test("journal preview receives one small IPC message with just the counts for a 1,000-page PDF", { timeout: 25_000 }, async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const messages = [];
  let exited = false;
  let forkOptions;
  const forks = observePreviewForks(t, (child, _, options) => {
    forkOptions = options;
    child.on("message", (message) => messages.push(message));
    child.once("exit", () => { exited = true; });
  });
  const page = `BT /F1 12 Tf 72 700 Td (Date: 3 March 2019) Tj 0 -30 Td (${MARKER}) Tj ET`;
  const response = await postPreview(server, caseId, "pdf", pdfWithPageStreams(Array(1000).fill(page)), 20_000);
  assertResponse(response, 200);
  assert.equal(response.body.pdfPages, 1000);
  assert.equal(response.body.passages, 2000);
  assert.equal(forks.callCount(), 1);
  assert.equal(exited, true);
  assert.deepEqual(forkOptions.env, {});
  assert.deepEqual(forkOptions.stdio, ["ignore", "ignore", "ignore", "ipc"]);
  const files = [
    "src/runner-trial/journal-preview-child.mjs", "src/runner-trial/journal-preview-counts.mjs",
    "src/journal-import/parsers", "src/journal-import/quote-index.mjs", "src/journal-import/graph.mjs",
    "src/journal-import/contracts.mjs", "src/journal-import/schema-names.mjs", "src/journal-import/anchors.mjs", "src/journal-import/lexical.mjs",
    "src/core/errors.mjs", "src/storage/private-journal-corpus.mjs", "src/storage/journal-object-crypto.mjs",
    "node_modules", "schemas/journal-import/contracts.json",
    ...JOURNAL_SCHEMA_NAMES.map((name) => `schemas/journal-import/${name}.schema.json`)
  ];
  const readFlag = (file) => `--allow-fs-read=${fileURLToPath(new URL("../" + file, import.meta.url))}`;
  assert.ok(!forkOptions.execArgv.includes(readFlag("schemas/journal-import")));
  assert.deepEqual(forkOptions.execArgv, ["--max-old-space-size=512", "--permission", ...files.map(readFlag)]);
  assert.deepEqual(messages, [{ counts: response.body }]);
  assert.deepEqual(Object.keys(messages[0].counts).sort(), [
    "ambiguousDates", "coldTestPossible", "entries", "firstDate", "kind", "lastDate", "numericDateOrder", "passages",
    "pdfPages", "pdfPagesReadingOrderReview", "pdfPagesWithPictures", "pdfPagesWithoutText",
    "readingCalls", "readingPages", "readingSecondsMax", "readingSecondsMin", "sizeBytes", "undatedEntries", "unreadablePages", "writingDays"
  ].sort());
  assert.ok(serialize(messages[0]).length < 4096);
});

test("journal preview refuses replies without exactly the counts and their types", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const { readingCalls, ...missingField } = validTextCounts;
  for (const [description, reply] of [
    ["missing field", { counts: missingField }],
    ["extra field", { counts: { ...validTextCounts, pdfPages: 1 } }],
    ["wrong numeric type", { counts: { ...validTextCounts, readingCalls: String(readingCalls) } }],
    ["negative number", { counts: { ...validTextCounts, entries: -1 } }],
    ["fractional number", { counts: { ...validTextCounts, readingSecondsMin: 0.5 } }],
    ["invalid date", { counts: { ...validTextCounts, firstDate: "2019-02-29" } }],
    ["incorrect kind", { counts: { ...validTextCounts, kind: "markdown" } }],
    ["unknown date order", { counts: { ...validTextCounts, numericDateOrder: "year-first" } }],
    ["wrong boolean type", { counts: { ...validTextCounts, coldTestPossible: 0 } }],
    ["extra reply field", { counts: validTextCounts, code: "PREVIEW_FAILED" }]
  ]) {
    await t.test(description, async (t) => {
      const { waitUntilStarted } = stubPreviewChild(t, `
        process.once("message", () => {
          process.stdout.write("active\\n");
          process.send(${JSON.stringify(reply)}, () => process.disconnect());
        });
      `);
      const preview = postPreview(server, caseId, "txt", MARKER);
      const { closed } = await waitUntilStarted(preview);
      const response = await preview;
      assertResponse(response, 400, "RUNNER_JOURNAL_PREVIEW_PARSE");
      assert.equal(response.body.error, "The journal file could not be read.");
      assert.deepEqual(await closed, [0, null]);
    });
  }
});

test("reading and counting share a single 60-second limit", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const budget = virtualPreviewBudget(t);
  const { waitUntilStarted, forks } = stubPreviewChild(t, String.raw`
    process.once("message", ({ inputBytes }) => {
      if (!inputBytes.byteLength) process.exit(3);
      process.once("message", () => {
        process.once("message", () => {
          process.send({ counts: ${JSON.stringify(validTextCounts)} }, () => process.disconnect());
        });
        process.stdout.write("counting\n");
      });
      process.stdout.write("reading\n");
    });
  `);
  const first = postPreview(server, caseId, "txt", MARKER);
  const { child, exit } = await waitUntilStarted(first);
  assert.deepEqual(budget.durations, [60_000]);
  budget.advance(35_000);
  const counting = once(child.stdout, "data");
  child.send("count");
  await counting;
  budget.advance(10_000);
  child.send("finish");
  assertResponse(await first, 200);
  assert.deepEqual(budget.durations, [60_000]);
  assert.deepEqual(await exit, [0, null]);
  assert.equal(forks.callCount(), 1);
});

test("the shared deadline kills the preview child and waits for it to exit", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const budget = virtualPreviewBudget(t);
  const { waitUntilStarted } = stalledPreviewChild(t);
  const first = postPreview(server, caseId, "txt", MARKER);
  const { child, exit } = await waitUntilStarted(first);
  assert.deepEqual(budget.durations, [60_000]);
  budget.advance(60_000);
  assertResponse(await first, 400, "RUNNER_JOURNAL_PREVIEW_PARSE");
  assert.equal(child.signalCode, "SIGKILL");
  assert.deepEqual(await exit, [null, "SIGKILL"]);
});

test("journal preview admits one request across listeners and holds the slot after an early IPC message", { timeout: 12_000 }, async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const peer = await server.addListener();
  const reported = Promise.withResolvers();
  const { waitUntilStarted, forks } = stalledPreviewChild(t, {
    reply: true, observe: (child) => child.once("message", reported.resolve)
  });
  const first = postPreview(server, caseId, "txt", MARKER);
  const { child, exit } = await waitUntilStarted(first);
  try {
    assert.deepEqual(await reported.promise, { code: "PREVIEW_FAILED" });
    assert.deepEqual(await refuseBeforeBody(peer, previewHeaders(peer, caseId), 409, "RUNNER_JOURNAL_PREVIEW_BUSY"), {
      code: "RUNNER_JOURNAL_PREVIEW_BUSY", error: "A journal preview is being read: try again in a moment."
    });
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.equal(forks.callCount(), 1);
  } finally { child.kill("SIGKILL"); }
  assertResponse(await first, 400, "RUNNER_JOURNAL_PREVIEW_PARSE");
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  assertResponse(await postPreview(peer, caseId, "txt", "A different invented journal."), 200);
  assert.equal(forks.callCount(), 2);
});

test("an abnormal preview child exit is refused and releases the slot", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const { waitUntilStarted, forks } = stalledPreviewChild(t, { exitEarly: true });
  const first = postPreview(server, caseId, "txt", MARKER);
  const { exit } = await waitUntilStarted(first);
  assertResponse(await first, 400, "RUNNER_JOURNAL_PREVIEW_PARSE");
  assert.deepEqual(await exit, [5, null]);
  assertResponse(await postPreview(server, caseId, "txt", MARKER), 200);
  assert.equal(forks.callCount(), 2);
});

test("disconnecting kills the preview child before another upload is admitted", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  let heldClose;
  const { waitUntilStarted, forks } = stalledPreviewChild(t, { observe: (child) => { heldClose = holdLauncherClose(child); } });
  const first = beginPreview(server, previewHeaders(server, caseId));
  first.request.end(MARKER);
  const { exit } = await waitUntilStarted(first.result);
  const disconnected = assert.rejects(first.result, { code: "ECONNRESET" });
  first.request.destroy();
  await disconnected;
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  try {
    assertResponse(await postPreview(server, caseId, "txt", MARKER), 409, "RUNNER_JOURNAL_PREVIEW_BUSY");
    assert.equal(forks.callCount(), 1);
  } finally { heldClose.release(); }
  await heldClose.delivered;
  assertResponse(await postPreview(server, caseId, "txt", MARKER), 200);
});

test("a fresh preview gets closing words while the admitted preview still holds the slot", async (t) => {
  for (const [action, error] of [
    ["restart", "The runner is restarting: send it again once the page is back."],
    ["stop", "The runner is stopping."]
  ]) {
    await t.test(action, async (t) => {
      const server = await runnerPeopleServer(t, { labels: ["Invented client"], launcher: { ask: async () => {} } });
      const peer = await server.addListener();
      const caseId = await setConsent(server, "confirm");
      let heldClose;
      const { waitUntilStarted, forks } = stalledPreviewChild(t, { observe: (child) => {
        heldClose = holdLauncherClose(child);
      } });
      const first = postPreview(server, caseId, "txt", MARKER);
      const { exit } = await waitUntilStarted(first);
      try {
        const control = await server.request(`/v1/runner/${action}`, { confirmed: true });
        assert.equal(control.status, 202);
        await control.text();
        assert.deepEqual(await exit, [null, "SIGKILL"]);
        assert.deepEqual(await refuseBeforeBody(peer, previewHeaders(peer, caseId), 503, "RUNNER_CLOSING"), {
          code: "RUNNER_CLOSING", error
        });
        assert.equal(forks.callCount(), 1);
        const answered = await Promise.race([first.then(() => true), delay(50, false)]);
        assert.equal(answered, false, "The admitted preview answered before its child closed.");
      } finally { heldClose.release(); }
      assertResponse(await first, 503, "RUNNER_CLOSING");
    });
  }
});

test("runner closing cancels an admitted preview and lets the real loopback listeners close", { timeout: 25_000 }, async (t) => {
  for (const phase of ["stalled upload", "stalled parse", "stalled count"]) {
    await t.test(phase, { timeout: 8_000 }, async (t) => {
      const peopleWrites = createRunnerPeopleWrites();
      const asked = [];
      let listenersClosed;
      const server = await runnerPeopleServer(t, {
        labels: ["Invented client"], loopback: true, runnerPeopleWrites: peopleWrites,
        // Match the CLI path on Stop, and exercise the actual runner control gate on Restart.
        launcher: { ask: async (action) => { asked.push(action); listenersClosed = server.closeListeners(); } }
      });
      const caseId = await setConsent(server, "confirm");
      let first;
      let activeChild;
      let request;
      if (phase === "stalled upload") {
        const pending = beginPreview(server, { ...previewHeaders(server, caseId), "transfer-encoding": "chunked" });
        request = pending.request;
        first = pending.result;
        request.write("3 March 2019");
        // Wait until the incomplete request has acquired the slot.
        let occupied = false;
        for (let attempt = 0; attempt < 10 && !occupied; attempt += 1) {
          const peer = await postPreview(server, caseId, "txt", "A second invented journal.");
          occupied = peer.status === 409;
        }
        assert.ok(occupied, "The unfinished upload acquired the preview slot.");
      } else {
        const { waitUntilStarted } = stalledPreviewChild(t, { phase: phase === "stalled count" ? "count" : "parse" });
        first = postPreview(server, caseId, "txt", MARKER);
        activeChild = await waitUntilStarted(first);
      }
      try {
        if (phase === "stalled upload") {
          peopleWrites.stop();
          listenersClosed = server.closeListeners();
        } else {
          const control = await server.request("/v1/runner/restart", { confirmed: true });
          assert.equal(control.status, 202);
          await control.text();
          assert.deepEqual(asked, ["restart"]);
        }
        const response = await first;
        assertResponse(response, 503, "RUNNER_CLOSING");
        assert.equal(response.body.error, phase === "stalled upload"
          ? "The runner is stopping."
          : "The runner is restarting: send it again once the page is back.");
        if (activeChild) {
          assert.equal(activeChild.child.signalCode, "SIGKILL");
          assert.deepEqual(await activeChild.exit, [null, "SIGKILL"]);
        }
        await listenersClosed;
      } finally { request?.destroy(); }
    });
  }
});

async function snapshot(dir) {
  const contents = new Map();
  async function visit(relative) {
    const entries = await fs.readdir(path.join(dir, relative), { withFileTypes: true });
    for (const entry of entries) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        contents.set(name, "directory");
        await visit(name);
      } else {
        const bytes = await fs.readFile(path.join(dir, name));
        assert.ok(!bytes.includes(MARKER), `a file in the trial contains the planted marker: ${name}`);
        contents.set(name, createHash("sha256").update(bytes).digest("hex"));
      }
    }
  }
  await visit("");
  return contents;
}

test("journal preview answers with only counts and dates, leaks no marked content, and leaves the trial and vault byte-identical", async (t) => {
  let workerCalls = 0;
  const server = await runnerPeopleServer(t, {
    labels: ["Invented client"], evidence: true,
    beforeStart: async ({ prepared }) => {
      const [client] = Object.keys(prepared.clientTokens);
      const { root_dir: rootDir, case_keys: keys } = JSON.parse(await fs.readFile(prepared.credentialsPath, "utf8"));
      const store = createEncryptedPrivateCaseStore({
        rootDir, routineKek: Buffer.from(keys[client].routine_kek_base64, "base64"),
        recoverySecretBytes: Buffer.from(keys[client].recovery_secret_base64, "base64"), developmentExternalCredentialAuthorized: true
      });
      try { await store.loadOrCreate(client); }
      finally { await store.close(); }
    },
    reader: async () => {
      workerCalls += 1;
      assert.fail("The preview reached a sealed worker.");
    }
  });
  const caseId = await setConsent(server, "confirm");
  const provider = t.mock.method(MockProvider.prototype, "generate", () => assert.fail("The preview reached a model."));
  const messages = [];
  for (const method of ["log", "info", "warn", "error", "debug"]) {
    t.mock.method(console, method, (...args) => messages.push(format(...args)));
  }

  const before = await snapshot(server.home);
  assert.ok(before.has("clients.json"));
  assert.ok([...before].some(([name, value]) => name.startsWith(`vault${path.sep}`) && value !== "directory"));
  const okay = await postPreview(server, caseId, "txt", `3 March 2019\n\n${MARKER}`);
  assertResponse(okay, 200);
  assert.deepEqual(Object.keys(okay.body).sort(), [
    "ambiguousDates", "coldTestPossible", "entries", "firstDate", "kind", "lastDate", "numericDateOrder", "passages",
    "readingCalls", "readingPages", "readingSecondsMax", "readingSecondsMin", "sizeBytes", "undatedEntries", "unreadablePages", "writingDays"
  ].sort());
  assert.deepEqual(await snapshot(server.home), before);

  const refused = await postPreview(server, caseId, "pdf", `%PDF-1.7\n${MARKER}`);
  assertResponse(refused, 400, "RUNNER_JOURNAL_PREVIEW_PARSE");
  assert.deepEqual(Object.keys(refused.body).sort(), ["code", "error"]);
  assert.deepEqual(await snapshot(server.home), before);
  assert.ok(messages.every((line) => !line.includes(MARKER)));
  assert.equal(workerCalls, 0);
  assert.equal(provider.mock.callCount(), 0);
});

async function assertPreviewLeavesNoRetainedUpload(t, { kind, status, code }) {
  const marker = `journal-preview-heap-${randomUUID()}`;
  const firstDate = "1987-06-05";
  // A single blank line of padding keeps the large text fixture inexpensive to count. The PDF
  // starts with the correct magic bytes so refusal happens only after the entire file is read.
  const upload = Buffer.alloc(16 * MIB, 0x20);
  upload.write(`${kind === "pdf" ? "%PDF-1.7\n" : ""}5 June 1987\n\n${marker}\n\n`);
  const sha256 = createHash("sha256").update(upload).digest("hex");
  // Send these bytes only over HTTP. The search values live in this test process, outside the
  // heap being checked. Each outcome gets a server with its own baseline and snapshot.
  const child = childProcesses.fork(new URL("./helpers/runner-preview-heap.mjs", import.meta.url), [], {
    execArgv: ["--expose-gc"], stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  t.after(() => child.kill("SIGKILL"));
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = once(child, "exit");
  const waitForMessage = () => Promise.race([
    once(child, "message"), exited.then(() => assert.fail(stderr || "The heap test server exited before reporting."))
  ]);
  const [address] = await waitForMessage();
  assert.ok(Number.isSafeInteger(address.before), "The server reported its array-buffer baseline.");

  const response = await postPreview({ base: address.base }, address.caseId, kind, upload);
  assertResponse(response, status, code);
  if (status === 200) assert.equal(response.body.firstDate, firstDate);
  const collected = waitForMessage();
  child.send("snapshot");
  const [{ after }] = await collected;
  assert.ok(Number.isSafeInteger(after), "The server reported its collected array-buffer memory.");
  assert.ok(after <= address.before + MIB, `Server array-buffer memory remained ${after - address.before} bytes over baseline.`);

  const targets = [
    [Buffer.from(marker), "journal marker"],
    [Buffer.from(sha256), "journal digest"],
    [Buffer.from(firstDate), "preview's first date"]
  ];
  const longest = Math.max(...targets.map(([value]) => value.length));
  let overlap = Buffer.alloc(0);
  let length = 0;
  for await (const chunk of child.stdout) {
    length += chunk.length;
    const scan = Buffer.concat([overlap, chunk]);
    for (const [value, name] of targets) assert.ok(!scan.includes(value), `The server heap still contains the ${name}.`);
    overlap = scan.subarray(Math.max(0, scan.length - longest + 1));
  }
  assert.ok(length > 1024, "The server produced a heap snapshot.");
  assert.deepEqual(await exited, [0, null], stderr);
}

test("completed previews release buffers, text, digest and counts on success and refusal", { timeout: 50_000 }, async (t) => {
  await t.test("successful large text file", (t) => assertPreviewLeavesNoRetainedUpload(t, { kind: "txt", status: 200 }));
  await t.test("refused unreadable large PDF", (t) => assertPreviewLeavesNoRetainedUpload(t, {
    kind: "pdf", status: 400, code: "RUNNER_JOURNAL_PREVIEW_PARSE"
  }));
});

test("the preview route and its parser launcher have only the declared module state", async () => {
  const expected = {
    "journal-preview.mjs": [
      "const:RUNNER_JOURNAL_PREVIEW_PATH", "const:MAX_BYTES", "const:PDF_HEADER", "const:ZIP_HEADERS", "const:FORMATS",
      "const:BAD_KIND", "const:SUMMARY_FIELDS", "const:NUMERIC_FIELDS", "const:PDF_FIELDS",
      "const:refusal", "const:tooLarge", "const:unreadable", "const:badKind", "const:unknownCase",
      "let:previewRunning"
    ],
    "journal-preview-parser.mjs": [
      "const:projectRoot", "const:childModule", "const:zipModule", "const:schemaDirectory", "const:readPermissions"
    ]
  };
  for (const [filename, declarations] of Object.entries(expected)) {
    const source = await fs.readFile(new URL(`../src/runner-trial/${filename}`, import.meta.url), "utf8");
    // These modules use unindented top-level declarations and local state inside their functions.
    // Treat adding even a const collection as a change to the state contract.
    const actual = [...source.matchAll(/^(?:export )?(const|let|var|class)\s+([^\s=]+)/gmu)]
      .map(([, kind, name]) => `${kind}:${name}`);
    assert.deepEqual(actual, declarations, filename);
    assert.doesNotMatch(source, /\bglobalThis\b/u, filename);
  }
});

test("the contracts re-export the frozen schema list that names every schema file", async () => {
  const { JOURNAL_SCHEMA_NAMES: names } = await import("../src/journal-import/schema-names.mjs");
  const files = await fs.readdir(new URL("../schemas/journal-import/", import.meta.url));
  assert.equal(JOURNAL_SCHEMA_NAMES, names);
  assert.ok(Object.isFrozen(names));
  assert.deepEqual(names.map((name) => name + ".schema.json"), files.filter((name) => name.endsWith(".schema.json")).sort());
});
