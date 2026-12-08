import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { format } from "node:util";
import { queryObjects } from "node:v8";
import workerThreads from "node:worker_threads";
import { createStoredZip } from "../src/core/zip.mjs";
import { MockProvider } from "../src/providers/mock.mjs";
import { readRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";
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
function beginPreview(server, headers, method = "POST") {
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
  request.setTimeout(5_000, () => request.destroy(new Error("The journal preview didn't answer.")));
  return { request, result: pending.promise };
}

async function postPreview(server, caseId, kind, bytes) {
  const body = Buffer.from(bytes);
  const pending = beginPreview(server, { ...previewHeaders(server, caseId, kind), "content-length": body.length });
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

function observePreviewWorkers(t, onStart = () => {}) {
  const { Worker } = workerThreads;
  let calls = 0;
  workerThreads.Worker = class extends Worker {
    constructor(url, options) {
      assert.match(String(url), /\/journal-preview-counts\.mjs$/u);
      super(url, options);
      calls += 1;
      onStart(this, options.workerData);
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    workerThreads.Worker = Worker;
    syncBuiltinESMExports();
  });
  return { callCount: () => calls };
}

function pausePreviewWorker(t) {
  const started = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const workers = observePreviewWorkers(t, (worker) => {
    const once = worker.once.bind(worker);
    // Hold the worker's teardown notification until the other request gets its answer.
    worker.once = (event, listener) => {
      if (event !== "exit") return once(event, listener);
      return once(event, (...args) => { void proceed.promise.then(() => listener(...args)); });
    };
    started.resolve();
  });
  return {
    workers,
    waitUntilWorking: (request) => Promise.race([
      started.promise, request.then((response) => assert.fail(`No preview worker started: ${response.raw}`))
    ]),
    resume: proceed.resolve
  };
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
  readingPages: 1, unreadablePages: 0, readingCalls: 2, readingSecondsMin: 60, readingSecondsMax: 180, coldTestPossible: false
});

function streamObject(content, dictionary = "") {
  const bytes = Buffer.from(content);
  return Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${bytes.length} >>\nstream\n`), bytes, Buffer.from("\nendstream")]);
}

function inventedPdf() {
  const page = (contents) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]
    /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents ${contents} 0 R >>`;
  const image = "q 40 0 0 40 72 500 cm /Im1 Do Q";
  const lines = (day, body, top = 700) => `BT /F1 12 Tf 72 ${top} Td (Date: ${day} March 2019) Tj 0 -30 Td (${body}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [5 0 R 7 0 R 9 0 R 11 0 R 13 0 R] /Count 5 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    streamObject([255, 0, 0], "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8"),
    page(6), streamObject(lines(3, "First invented note.")),
    page(8), streamObject(""),
    page(10), streamObject(`${image}\n${lines(4, "The illustrated entry.")}`),
    page(12), streamObject(`${lines(5, "Lower invented lines.", 140)}\nBT /F1 12 Tf 72 690 Td (Higher line read later.) Tj ET`),
    page(14), streamObject(image)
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
    readingPages: 5, unreadablePages: 3, readingCalls: 3, readingSecondsMin: 90, readingSecondsMax: 270, coldTestPossible: false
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
    readingPages: 13, unreadablePages: 0, readingCalls: 15, readingSecondsMin: 450, readingSecondsMax: 1350, coldTestPossible: true
  });
});

test("journal preview refuses the wrong kind or bytes before it starts its parser", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const workers = observePreviewWorkers(t);
  await refuseBeforeBody(server, previewHeaders(server, caseId, MARKER), 400, "RUNNER_JOURNAL_PREVIEW_KIND");
  for (const [kind, bytes] of [
    ["pdf", Buffer.from(MARKER)], ["docx", Buffer.from(MARKER)], ["txt", Buffer.from(`%PDF-${MARKER}`)],
    ["md", inventedWord()], ["markdown", Buffer.concat([Buffer.from(MARKER), Buffer.from([0xff])])]
  ]) {
    assertResponse(await postPreview(server, caseId, kind, bytes), 400, "RUNNER_JOURNAL_PREVIEW_KIND");
  }
  assert.equal(workers.callCount(), 0);
});

test("journal preview checks trial and owner-channel access, the exact content type, and the current client consent before reading", async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const { caseId } = await currentClient(server);
  const workers = observePreviewWorkers(t);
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
  assert.equal(workers.callCount(), 0);
});

test("journal preview refuses an oversized length up front and a chunked body before its end", { timeout: 20_000 }, async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const workers = observePreviewWorkers(t);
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
  assert.equal(workers.callCount(), 0);
});

test("journal preview admits one request across listeners and releases the slot after its answer", { timeout: 12_000 }, async (t) => {
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");
  const peer = await server.addListener();
  const { workers, waitUntilWorking, resume } = pausePreviewWorker(t);
  const first = postPreview(server, caseId, "txt", MARKER);
  try {
    await waitUntilWorking(first);
    assert.deepEqual(await refuseBeforeBody(peer, previewHeaders(peer, caseId), 409, "RUNNER_JOURNAL_PREVIEW_BUSY"), {
      code: "RUNNER_JOURNAL_PREVIEW_BUSY", error: "A journal preview is being read: try again in a moment."
    });
    assert.equal(workers.callCount(), 1);
  } finally { resume(); }
  assertResponse(await first, 200);
  const next = await postPreview(peer, caseId, "txt", "A different invented journal.");
  assertResponse(next, 200);
  assert.equal(workers.callCount(), 2);
});

test("journal preview leaves Restart and Stop free and then refuses admission with the People closing words", { timeout: 18_000 }, async (t) => {
  const scenarios = [
    ["restart", "The runner is restarting: send it again once the page is back."],
    ["stop", "The runner is stopping."]
  ];
  for (const [action, error] of scenarios) {
    await t.test(action, async (t) => {
      const asked = [];
      const server = await runnerPeopleServer(t, { labels: ["Invented client"], launcher: { ask: async (name) => { asked.push(name); } } });
      const caseId = await setConsent(server, "confirm");
      const { workers, waitUntilWorking, resume } = pausePreviewWorker(t);
      const first = postPreview(server, caseId, "txt", MARKER);
      try {
        await waitUntilWorking(first);
        const response = await server.request(`/v1/runner/${action}`, { confirmed: true });
        assert.equal(response.status, 202, await response.text());
        assert.deepEqual(asked, [action]);
        assert.deepEqual(await refuseBeforeBody(server, previewHeaders(server, caseId), 503, "RUNNER_CLOSING"), {
          code: "RUNNER_CLOSING", error
        });
        assert.equal(workers.callCount(), 1);
      } finally { resume(); }
      assertResponse(await first, 200);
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

test("the journal preview module releases the actual upload buffer and parsed text after success and refusal", async (t) => {
  class PreviewUpload extends Buffer {}
  let taggedUploads = 0;
  let exited = 0;
  const messages = [];
  const server = await runnerPeopleServer(t, { labels: ["Invented client"] });
  const caseId = await setConsent(server, "confirm");

  // V8 counts live tagged buffers after a full collection without the test holding a reference.
  // Text stays in the one-use thread, which must exit before either answer.
  observePreviewWorkers(t, (worker, { bytes }) => {
    Object.setPrototypeOf(bytes, PreviewUpload.prototype);
    taggedUploads += 1;
    worker.on("message", (message) => messages.push(JSON.stringify(message)));
    worker.once("exit", () => { exited += 1; });
  });

  assertResponse(await postPreview(server, caseId, "txt", MARKER), 200);
  assert.deepEqual([taggedUploads, exited], [1, 1]);
  await setImmediate();
  assert.equal(queryObjects(PreviewUpload), 0, "the route still retains the file buffer");

  assertResponse(await postPreview(server, caseId, "pdf", `%PDF-1.7\n${MARKER}`), 400, "RUNNER_JOURNAL_PREVIEW_PARSE");
  assert.deepEqual([taggedUploads, exited], [2, 2]);
  await setImmediate();
  assert.equal(queryObjects(PreviewUpload), 0, "the route still retains a refused file buffer");
  assert.ok(messages.length > 0 && messages.every((message) => !message.includes(MARKER)));
});
