import test from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { createSpeechPlaybackController, deriveSpeechPlaybackUi } from "../apps/web/speech-playback.js";
import { initSupervisorPanel } from "../apps/web/supervisor-panel.js";
import { addClient, prepareTrialFolder, setJournalConsent } from "../scripts/runner-trial-start.mjs";
import { loadConfig } from "../src/core/config.mjs";
import { createStoredZip } from "../src/core/zip.mjs";
import { exportJournalCopy, journalCopyCorpusId, openJournalCopy } from "../src/journal-import/journal-copy.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { COLD_TEST_ATTEMPT_FILE, COLD_TEST_RECEIPT_FILE, clientJournalFolder, readRunnerClients, runnerClientsPath } from "../src/runner-trial/clients.mjs";
import { TRIAL_FOLDER_LOCK_FILE } from "../src/runner-trial/folder-lock.mjs";
import { createJournalAccess } from "../src/runner-trial/journal-access.mjs";
import { journalStepGrant } from "../src/runner-trial/journal-steps.mjs";
import { CLIENT_COPY_KEY_FILE } from "../src/runner-trial/journal-server-copy.mjs";
import { SealedClaudeWorker } from "../src/runner-trial/sealed-claude.mjs";
import { SealedCodexWorker } from "../src/runner-trial/sealed-codex.mjs";
import { createInnerSignalServer } from "../src/server/create-server.mjs";
import { createPrivateCaseAccessService, loadDevelopmentPrivateCaseProviders } from "../src/storage/private-case-access.mjs";
import { inventedPages, persistInventedJournal } from "./helpers/invented-journal.mjs";

const localRoutes = new Set([
  "GET /health",
  "GET /v1/case/state",
  "GET /v1/runner/clients",
  "POST /v1/runner/reconcile",
  "GET /v1/runner/people",
  "POST /v1/runner/people/add",
  "POST /v1/runner/consent",
  "POST /v1/runner/journal/preview",
  "POST /v1/runner/journal/preview/status",
  "POST /v1/runner/journal/cancel",
  "POST /v1/runner/journal/copy-key"
]);
const parserChild = fileURLToPath(new URL("../src/journal-import/parsers/parser-child.mjs", import.meta.url));

function guardInference(t, providers) {
  const blocked = [];
  const pageRequests = [];
  const refuse = (boundary) => {
    blocked.push(boundary);
    throw new Error(`Unexpected inference boundary: ${boundary}`);
  };
  const browserFetch = globalThis.fetch;
  const browserRequest = new AsyncLocalStorage();
  t.mock.method(globalThis, "fetch", () => refuse("server fetch"));
  for (const [name, network] of Object.entries({ http, https })) {
    for (const method of ["request", "get"]) t.mock.method(network, method, () => refuse(`node:${name}.${method}`));
  }
  t.mock.method(http2, "connect", () => refuse("node:http2.connect"));
  for (const method of ["connect", "createConnection"]) {
    const connect = net[method];
    t.mock.method(net, method, (...args) => browserRequest.getStore() ? connect(...args) : refuse(`node:net.${method}`));
  }
  const socketConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, "connect", function (...args) {
    return browserRequest.getStore() ? socketConnect.apply(this, args) : refuse("node:net.Socket.connect");
  });
  t.mock.method(tls, "connect", () => refuse("node:tls.connect"));
  for (const method of ["exec", "execSync", "execFile", "execFileSync", "spawnSync"]) {
    t.mock.method(childProcess, method, () => refuse(`child_process.${method}`));
  }
  for (const [name, provider] of Object.entries(providers)) {
    t.mock.method(provider, "generate", () => refuse(`provider ${name}`));
  }
  for (const Worker of [SealedClaudeWorker, SealedCodexWorker]) {
    for (const method of ["capabilities", "call"]) {
      t.mock.method(Worker.prototype, method, () => refuse(`${Worker.name}.${method}`));
    }
  }
  const { fork, spawn } = childProcess;
  // JSDOM does not load browser resources. The parent-process probes cover
  // the listed transports and do not intercept DNS or UDP.
  // The parser starts in a separate process, so these parent-process probes
  // cannot see its transports. The shared guard is exercised inside a child
  // by "the running Word and text children restrict reads, reject
  // writes, and block network loaders and globals" in runner-journal-upload.test.mjs.
  let parserRuns = 0;
  t.mock.method(childProcess, "fork", (file, ...args) => {
    if (file !== parserChild) return refuse("non-parser fork");
    parserRuns += 1;
    return fork(file, ...args);
  });
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    if (command !== "flock" || args[0] !== "--exclusive" || args.at(-1) !== "3") return refuse("non-lock subprocess");
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  const assertSafe = () => assert.deepEqual(blocked, [], "no model, sealed worker, network request or inference process was reached");
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assertSafe();
  });
  return {
    assertSafe,
    parserRuns: () => parserRuns,
    pageRequests,
    pageFetch(base, route, options = {}) {
      const url = new URL(route, base);
      const request = `${options.method ?? "GET"} ${url.pathname}`;
      if (url.origin !== base || !localRoutes.has(request)) return refuse("unlisted page route");
      pageRequests.push(request);
      // The test browser connects only to this fixture. Its scope does not cross
      // the socket into the production request handler.
      return browserRequest.run(true, () => browserFetch(url, { ...options, headers: { ...options.headers, origin: base }, redirect: "error" }));
    }
  };
}

async function fileDigests(home) {
  const files = await fs.readdir(home, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(files.filter((file) => file.isFile()).map(async (file) => {
    const absolute = path.join(file.parentPath, file.name);
    return [path.relative(home, absolute), createHash("sha256").update(await fs.readFile(absolute)).digest("hex")];
  })));
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sealedPassage = "This invented journal describes an ochre origami canoe.";

function inventedPdf(lines) {
  const body = ["BT /F1 12 Tf 20 600 Td", ...lines.flatMap((line) => [`(${line}) Tj`, "0 -22 Td"]), "ET"].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

function inventedWord(lines) {
  const paragraphs = lines.map((line) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join("");
  return createStoredZip([{ name: "word/document.xml", data: Buffer.from(
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}</w:body></w:document>`
  ) }]);
}

async function inventedServerCopy({ access, caseId, authContext, recipientPublicKey }) {
  const corpusId = "invented-no-model";
  await access.createJournalCorpus(caseId, { corpusId, manifestObjectId: "staging" }, authContext);
  const built = await access.withJournalCorpus(caseId, corpusId, { requiredScope: "case:write", requiredPurpose: "archive" },
    ({ corpusStore }) => persistInventedJournal({ corpusStore, caseId, corpusId,
      pages: inventedPages([sealedPassage]) }), authContext);
  await access.publishJournalGeneration(caseId, { corpusId, generation: built.generation, manifestObjectId: built.persisted.manifest_object_id }, authContext);
  return exportJournalCopy({ caseAccessService: access, caseId, corpusId, authContext, recipientPublicKey });
}

async function runnerFixture(t, { closePage = () => {}, beforeListen = async () => {} } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "runner-journal-no-model-"));
  let development, server;
  t.after(async () => {
    closePage();
    if (server?.listening) await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    development?.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  await prepareTrialFolder({ home, provider: "codex" });
  await addClient({ home, label: "Invented journal client" });
  const prepared = await prepareTrialFolder({ home, provider: "codex" });
  development = await loadDevelopmentPrivateCaseProviders(prepared.credentialsPath);
  const caseAccess = (authorizationProvider) => createPrivateCaseAccessService({
    rootDir: development.rootDir, authorizationProvider, keyProvider: development.keyProvider, allowDevelopmentFileProvider: true
  });
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false,
    runnerTrialEnabled: true, runnerTrialCaseId: prepared.caseId, runnerTrialDir: home,
    runnerTrialSettingsPath: null, runnerClaudeConfigDir: null, runnerRulesRoot: null, responseEvidenceEnforced: false });
  const providers = createProviders(config);
  const guard = guardInference(t, providers);
  const clientAuth = new Map(Object.entries(prepared.clientTokens).map(([caseId, bearerToken]) => [caseId, { bearerToken }]));
  const [clientCaseId] = clientAuth.keys();
  await beforeListen(home, clientCaseId);
  server = createInnerSignalServer({ config, providers, privateCaseAccessService: caseAccess(development.authorizationProvider),
    privateAuthContext: { bearerToken: prepared.token }, privateCaseAuthContexts: clientAuth, createJournalStepAccess: caseAccess });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  const request = (route, options) => guard.pageFetch(base, route, options);
  const post = (route, json) => request(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) });
  const epochAccess = createJournalAccess({ trialDir: home, underLock: (operation) => operation() });
  const uploadSealed = async (sealed) => request("/v1/runner/journal/preview", { method: "POST", headers: {
    "content-type": "application/octet-stream", "x-runner-case": clientCaseId, "x-runner-journal-kind": "sealed",
    "x-runner-epoch": (await epochAccess.caseEpoch(clientCaseId)).epoch
  }, body: JSON.stringify(sealed) });
  const makeSealed = async (recipientPublicKey) => {
    const grant = journalStepGrant(prepared.caseId, "copy");
    const access = caseAccess({ async authorize(input) {
      const result = await grant.authorizationProvider.authorize(input);
      return { ...result, purposes: [...result.purposes, "export"] };
    } });
    return inventedServerCopy({ access, caseId: prepared.caseId, authContext: grant.authContext, recipientPublicKey });
  };
  return { home, base, clientCaseId, guard, request, post, uploadSealed, makeSealed };
}

async function sealedSetup(t) {
  const fixture = await runnerFixture(t);
  await setJournalConsent({ home: fixture.home, number: 1, action: "confirm" });
  const keyResponse = await fixture.post("/v1/runner/journal/copy-key", { caseId: fixture.clientCaseId });
  assert.equal(keyResponse.status, 200);
  const { publicKey } = await keyResponse.json();
  const file = path.join(clientJournalFolder(fixture.home, fixture.clientCaseId), CLIENT_COPY_KEY_FILE);
  const { private_key: privateKey } = JSON.parse(await fs.readFile(file, "utf8"));
  const sealed = await fixture.makeSealed(publicKey);
  return { fixture, sealed, bundle: openJournalCopy(sealed, { publicKey, privateKey }) };
}

test("Production People, Add journal and all four file previews never call a model or a sealed worker", { timeout: 30_000 }, async (t) => {
  let dom;
  const fixture = await runnerFixture(t, { closePage: () => dom?.window.close() });
  const { home, base, guard, clientCaseId } = fixture;
  const [html, app] = await Promise.all(["index.html", "app.js"].map((file) => fs.readFile(new URL(`../apps/web/${file}`, import.meta.url), "utf8")));
  dom = new JSDOM(html, { url: base, runScripts: "outside-only" });
  const { document, Event } = dom.window;
  const waitFor = (assertion) => t.waitFor(() => { guard.assertSafe(); return assertion(); }, { timeout: 5_000 });
  const $ = (selector) => document.querySelector(selector);
  let holdUploadBody = false;
  let uploadReading = false;
  const watch = nodeFs.watch.bind(nodeFs);
  t.mock.method(nodeFs, "watch", (file, ...args) => {
    const watcher = watch(file, ...args);
    if (holdUploadBody && file === home) uploadReading = true;
    return watcher;
  });
  syncBuiltinESMExports();
  const pageFetch = (route, options) => {
    if (!holdUploadBody || route !== "/v1/runner/journal/preview") return fixture.request(route, options);
    // Feed the real HTTP intake without ending the request body. Cancel has
    // its own request and the upload must report the outcome on this one.
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode("Invented unfinished upload."));
    } });
    return fixture.request(route, { ...options, body, duplex: "half" });
  };
  Object.assign(dom.window, {
    createSpeechPlaybackController, deriveSpeechPlaybackUi, AbortController, TextDecoder,
    initSupervisorPanel: (options) => initSupervisorPanel({ ...options, document, fetchImpl: pageFetch }),
    confirm: () => true, fetch: pageFetch
  });
  let readyPreviewPoll;
  let pollsScheduled = 0;
  const setTimeout = dom.window.setTimeout.bind(dom.window);
  t.mock.method(dom.window, "setTimeout", (callback, delay, ...args) => {
    if (delay !== 2_000) return setTimeout(callback, delay, ...args);
    pollsScheduled += 1;
    readyPreviewPoll = callback;
    return -1;
  });
  // JSDOM does not load module scripts. Supply the actual imports above, then run the
  // entire production entry point, including its health startup and afterChange wiring.
  dom.window.eval(app.replace(/^import .+;\n/gmu, "").replace(/^export (?=function )/gmu, ""));
  await waitFor(() => assert.equal($("#runner-client").options.length, 3));
  $("#runner-client").value = clientCaseId;
  $("#runner-client").dispatchEvent(new Event("change"));
  await waitFor(() => assert.ok(guard.pageRequests.includes("POST /v1/runner/reconcile")));
  await waitFor(() => assert.equal($("#therapy-send").disabled, false, "the real reconcile has finished"));
  document.querySelector('[data-tab="people"]').click();
  await waitFor(() => assert.match($("#runner-people").textContent, /Invented journal client/u));
  const action = (words) => {
    const row = [...document.querySelectorAll("#runner-people li")].find((person) =>
      person.querySelector("h3").textContent.includes("Invented journal client"));
    return [...(row?.querySelectorAll("button") ?? [])].find((button) => button.textContent === words);
  };
  const pick = (file) => {
    action("Add journal").click();
    const input = $("#runner-journal-file");
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change"));
  };

  const listLoads = () => guard.pageRequests.filter((route) => route === "GET /v1/runner/clients").length;
  const beforeAdd = listLoads();
  $("#runner-add-client-label").value = "Invented second client";
  $("#runner-add-client-button").click();
  await waitFor(() => assert.match($("#runner-people").textContent, /Invented second client/u));
  await waitFor(() => assert.equal(listLoads(), beforeAdd + 1, "adding a client refreshes the conversation case list"));

  const beforeConsent = listLoads();
  action("Record consent").click();
  const consents = [...document.querySelectorAll("#runner-consent-questions input")];
  assert.equal(consents.length, 2);
  for (const consent of consents) consent.checked = true;
  $("#runner-consent-record").click();
  await waitFor(() => assert.ok(action("Add journal"), "consent saved and upload available"));
  await waitFor(() => assert.equal(listLoads(), beforeConsent + 1, "recording consent refreshes the conversation case list"));

  const beforePreview = await waitFor(async () => {
    const digests = await fileDigests(home);
    assert.equal(Object.hasOwn(digests, TRIAL_FOLDER_LOCK_FILE), false);
    return digests;
  });
  holdUploadBody = true;
  pick(new File(["Invented unfinished upload."], "unfinished.txt"));
  await waitFor(() => assert.equal(uploadReading, true, "the runner registered the in-progress upload"));
  const cancels = () => guard.pageRequests.filter((route) => route === "POST /v1/runner/journal/cancel").length;
  const beforeCancel = cancels();
  $("#runner-journal-cancel").click();
  await waitFor(() => assert.match($("#runner-journal-status").textContent, /The journal upload was cancelled/u));
  assert.ok(cancels() > beforeCancel);
  assert.equal(guard.parserRuns(), 0, "the partial body stopped before any parser launch");
  await waitFor(async () => assert.deepEqual(await fileDigests(home), beforePreview));
  holdUploadBody = false;

  const inputFiles = [
    [new File(["20 March 2020\n\nAn invented blue paper boat sailed past Québec.\n\n03/04/2020\n\nThe boat returned."], "invented.txt"), "2020-03-20", "blue paper boat"],
    [new File(["# 21 March 2020\n\nAn invented green paper boat sails next."], "invented.md"), "2020-03-21", "green paper boat"],
    [new File([inventedPdf(["March 22, 2020", "An invented orange paper boat sails away."])], "invented.pdf"), "2020-03-22", "orange paper boat"],
    [new File([inventedWord(["23 March 2020", "An invented purple paper boat sails home."])], "invented.docx"), "2020-03-23", "purple paper boat"]
  ];
  for (const [file, date, phrase] of inputFiles) {
    pick(file);
    await waitFor(() => assert.ok($("#runner-journal-counts").textContent.includes(date), `${file.name}: ${$("#runner-journal-status").textContent}`));
    assert.equal($("#runner-journal-preview").hidden, false, file.name);
    assert.match($("#runner-journal-preview").textContent, /next build/iu);
    assert.equal($("#runner-journal-preview").textContent.includes(phrase), false, file.name);
    await waitFor(async () => assert.deepEqual(await fileDigests(home), beforePreview, `${file.name} preview left no files or changed content`));
    if (file.name === "invented.txt") {
      const countStatus = () => guard.pageRequests.filter((route) => route === "POST /v1/runner/journal/preview/status").length;
      const dates = $("#runner-journal-date-order");
      const counts = $("#runner-journal-counts");
      assert.equal($("#runner-journal-date-choice").hidden, false);
      assert.equal(dates.value, "day_first");
      assert.match(counts.textContent, /Last date: 2020-04-03/u);
      dates.value = "month_first";
      dates.dispatchEvent(new Event("change"));
      assert.doesNotMatch(counts.textContent, /Last date: 2020-04-03/u);
      assert.match(counts.textContent, /Dates left out of order: 1/u);
      guard.assertSafe();

      const beforeChecks = countStatus();
      assert.equal(typeof readyPreviewPoll, "function", "the ready preview schedules a poll");
      const poll = readyPreviewPoll;
      readyPreviewPoll = null;
      await poll();
      assert.equal(countStatus(), beforeChecks + 1, "the poll checks the live preview route");
      assert.equal(typeof readyPreviewPoll, "function", "a successful status check schedules the next poll");
      assert.equal($("#runner-journal-preview").hidden, false);
      const beforeFocus = pollsScheduled;
      dom.window.dispatchEvent(new Event("focus"));
      await waitFor(() => assert.equal(countStatus(), beforeChecks + 2, "focus checks the live preview route"));
      await waitFor(() => assert.equal(pollsScheduled, beforeFocus + 1, "focus confirms the ready preview is still active"));
      assert.equal($("#runner-journal-preview").hidden, false);
      await waitFor(async () => assert.deepEqual(await fileDigests(home), beforePreview, "date-order changes and status checks left no journal data on disk"));
    }
    $("#runner-journal-cancel").click();
    assert.equal($("#runner-journal-counts").textContent, "", "Cancel clears counts before the request returns");
    assert.equal($("#runner-journal-date-choice").hidden, true, "Cancel clears the date choice before the request returns");
    await waitFor(() => assert.ok($("#runner-journal-preview").hidden));
  }
  assert.equal(guard.parserRuns(), 4, "each of the four files reaches the genuine sandboxed parser");
  action("Key for a copy from the server").click();
  const key = await waitFor(() => {
    const output = $("#runner-people output:not([hidden])");
    assert.ok(output?.textContent);
    return output.textContent;
  });
  const sealed = await fixture.makeSealed(key);
  const beforeSealed = listLoads();
  pick(new File([JSON.stringify(sealed)], "invented.sealed.json"));
  await waitFor(() => assert.match($("#runner-journal-status").textContent, /Server copy imported/u));
  assert.ok((await readRunnerClients(home)).clients[0].journal.corpus_id);
  assert.equal(guard.parserRuns(), 5, "the sealed copy used the sandboxed import preflight");
  await waitFor(() => assert.equal(listLoads(), beforeSealed + 1, "sealing refreshes the conversation case list"));

  const beforeWithdraw = listLoads();
  action("Withdraw journal consent").click();
  await waitFor(() => assert.equal(action("Add journal"), undefined));
  await waitFor(() => assert.equal(listLoads(), beforeWithdraw + 1, "withdrawing consent refreshes the conversation case list"));
  const { journal } = (await readRunnerClients(home)).clients[0];
  assert.ok(journal.consent.withdrawn_at);
  assert.equal(journal.tab_consent.withdrawn_at, null);
});


test("A sealed import persists no planted plaintext or unkeyed content fingerprint outside the documented envelope digest", { timeout: 15_000 }, async (t) => {
  const { fixture, sealed, bundle } = await sealedSetup(t);
  const response = await fixture.uploadSealed(sealed);
  assert.equal(response.status, 200, await response.text());
  const { journal } = (await readRunnerClients(fixture.home)).clients[0];
  assert.ok(journal.corpus_id);
  const rawDigests = [
    bundle.content_sha256,
    journalCopyCorpusId(bundle).replace("journal-copy-", ""),
    sha256(JSON.stringify(sealed)),
    ...Object.values(bundle.source_representations).map(sha256),
    sha256(sealedPassage)
  ];
  const forbidden = [sealedPassage, Buffer.from(sealedPassage).toString("base64"), ...rawDigests];
  const files = await fs.readdir(fixture.home, { recursive: true, withFileTypes: true });
  let importedObjects = 0;
  for (const file of files.filter((entry) => entry.isFile())) {
    const absolute = path.join(file.parentPath, file.name);
    const relative = path.relative(fixture.home, absolute);
    const bytes = await fs.readFile(absolute, "utf8");
    let visible = bytes;
    if (file.name.endsWith(".journal-object.json")) {
      const envelope = JSON.parse(bytes);
      if (envelope.corpus_id === journal.corpus_id) {
        assert.equal(envelope.case_id, fixture.clientCaseId);
        importedObjects += 1;
      }
      // The pre-existing encrypted envelope carries one unkeyed checksum of the
      // exact object bytes. The same digest anywhere else still fails the scan.
      assert.match(envelope.payload.sha256, /^[0-9a-f]{64}$/u);
      delete envelope.payload.sha256;
      visible = JSON.stringify(envelope);
    }
    for (const marker of forbidden) {
      assert.ok(!relative.includes(marker) && !visible.includes(marker), `journal plaintext or an unkeyed content fingerprint in ${relative}`);
    }
  }
  assert.ok(importedObjects > 0, "scanned the imported journal's encrypted object files");
});

// Suppress notifications so these faults are detected by the writer at the
// mutation boundary, without help from the earlier upload watcher.
function suspendConsentWatch(t, home) {
  const watch = nodeFs.watch.bind(nodeFs);
  t.mock.method(nodeFs, "watch", (file, ...args) => {
    if (file !== home) return watch(file, ...args);
    return Object.assign(new EventEmitter(), { close() {} });
  });
  syncBuiltinESMExports();
}

test("Add journal after restart returns the pending Delete conflict", async (t) => {
  const fixture = await runnerFixture(t, {
    async beforeListen(home, clientId) {
      await setJournalConsent({ home, number: 1, action: "confirm" });
      await createJournalAccess({ trialDir: home }).beginDeletion(clientId);
    }
  });
  const response = await fixture.request("/v1/runner/journal/preview", { method: "POST", headers: {
    "content-type": "application/octet-stream", "x-runner-case": fixture.clientCaseId, "x-runner-journal-kind": "text"
  }, body: "An invented journal." });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    code: "RUNNER_JOURNAL_CASE_DELETING", error: "This case is being deleted. Retry Delete to finish it."
  });
  assert.equal(fixture.guard.parserRuns(), 0);
});

test("a sealed upload withdrawn just before staging never creates a temporary journal envelope", { timeout: 15_000 }, async (t) => {
  const { fixture, sealed } = await sealedSetup(t);
  suspendConsentWatch(t, fixture.home);
  const { access, open } = fs;
  let withdrew = false;
  const isObject = (file) => String(file).endsWith(".journal-object.json");
  const temporaryOpens = [];
  t.mock.method(fs, "access", async (file, ...args) => {
    if (!withdrew && isObject(file)) {
      withdrew = true;
      await setJournalConsent({ home: fixture.home, number: 1, action: "withdraw" });
    }
    return access(file, ...args);
  });
  t.mock.method(fs, "open", async (file, ...args) => {
    if (String(file).includes(".journal-object.json.") && String(file).endsWith(".tmp")) temporaryOpens.push(file);
    return open(file, ...args);
  });
  const result = await fixture.uploadSealed(sealed);
  assert.equal(result.status, 409);
  assert.equal((await result.json()).code, "RUNNER_JOURNAL_CONSENT");
  assert.equal(withdrew, true, "withdrawal committed after the last read and before the first object could be staged");
  assert.deepEqual(temporaryOpens, []);
});

test("A sealed upload with a stale ticket preserves the receipt and attempt at the invalidation step", { timeout: 15_000 }, async (t) => {
  const { fixture, sealed } = await sealedSetup(t);
  const folder = clientJournalFolder(fixture.home, fixture.clientCaseId);
  const receiptPath = path.join(folder, COLD_TEST_RECEIPT_FILE);
  const attemptPath = path.join(folder, COLD_TEST_ATTEMPT_FILE);
  const receipt = '{"synthetic":"prior receipt"}';
  const attempt = '{"synthetic":"prior attempt"}';
  await Promise.all([fs.writeFile(receiptPath, receipt, { mode: 0o600 }), fs.writeFile(attemptPath, attempt, { mode: 0o600 })]);
  suspendConsentWatch(t, fixture.home);

  const listPath = runnerClientsPath(fixture.home);
  const rename = fs.rename.bind(fs);
  let withdrawalStamp;
  t.mock.method(fs, "rename", async (from, to) => {
    await rename(from, to);
    if (to !== listPath || withdrawalStamp) return;
    const list = await readRunnerClients(fixture.home);
    const { journal } = list.clients[0];
    if (!journal.source_sha256 || journal.corpus_id) return;
    // The reservation has landed. Model a changed list precisely before the
    // following deletion of the receipt and attempt.
    withdrawalStamp = new Date().toISOString();
    journal.consent.withdrawn_at = withdrawalStamp;
    const withdrawal = `${listPath}.injected-withdrawal`;
    await fs.writeFile(withdrawal, JSON.stringify(list), { mode: 0o600 });
    await rename(withdrawal, listPath);
  });

  const response = await fixture.uploadSealed(sealed);
  assert.ok(withdrawalStamp, "injected a withdrawal after the source reservation was made");
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "RUNNER_JOURNAL_CONSENT");
  assert.equal(await fs.readFile(receiptPath, "utf8"), receipt, "the old ticket cannot invalidate the receipt");
  assert.equal(await fs.readFile(attemptPath, "utf8"), attempt, "the old ticket cannot invalidate the attempt");
  const { journal } = (await readRunnerClients(fixture.home)).clients[0];
  assert.equal(journal.corpus_id, null);
  assert.equal(journal.source_sha256, undefined, "the failed import rolled back its reservation");
  assert.equal(journal.consent.withdrawn_at, withdrawalStamp);
});

test("The final sealed-copy list rename rechecks the consent ticket after staging and syncing its replacement", { timeout: 15_000 }, async (t) => {
  const { fixture, sealed } = await sealedSetup(t);
  const listPath = runnerClientsPath(fixture.home);
  suspendConsentWatch(t, fixture.home);
  const open = fs.open.bind(fs);
  const rename = fs.rename.bind(fs);
  let stagedPublication;
  let published = false;
  let withdrawalStamp;
  t.mock.method(fs, "rename", async (from, to) => {
    if (from === stagedPublication && to === listPath) published = true;
    return rename(from, to);
  });
  t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (typeof file !== "string" || !file.startsWith(`${listPath}.`) || !file.endsWith(".tmp")) return handle;
    let namesCopy = false;
    return {
      writeFile(data, ...options) {
        namesCopy = !!JSON.parse(data).clients[0].journal.corpus_id;
        return handle.writeFile(data, ...options);
      },
      sync: () => handle.sync(),
      async close() {
        await handle.close();
        if (!namesCopy || stagedPublication) return;
        stagedPublication = file;
        // The real withdrawal command uses the same lock as this publication.
        // Fault-inject an atomic list replacement at the last possible write seam.
        const list = await readRunnerClients(fixture.home);
        withdrawalStamp = new Date().toISOString();
        list.clients[0].journal.consent.withdrawn_at = withdrawalStamp;
        const withdrawal = `${listPath}.injected-withdrawal`;
        await fs.writeFile(withdrawal, JSON.stringify(list), { mode: 0o600 });
        await rename(withdrawal, listPath);
      }
    };
  });
  const response = await fixture.uploadSealed(sealed);
  assert.ok(stagedPublication, "injected the withdrawal after staging the named copy");
  assert.equal(published, false, "the final rename did not publish a copy under the stale ticket");
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "RUNNER_JOURNAL_CONSENT");
  const { journal } = (await readRunnerClients(fixture.home)).clients[0];
  assert.equal(journal.corpus_id, null);
  assert.equal(journal.consent.withdrawn_at, withdrawalStamp);
  await assert.rejects(fs.stat(stagedPublication), { code: "ENOENT" });
});
