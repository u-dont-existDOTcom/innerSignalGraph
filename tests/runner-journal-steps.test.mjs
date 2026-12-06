import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { Readable } from "node:stream";
import { EventEmitter, once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import childProcess, { fork } from "node:child_process";
import * as fsSync from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { loadConfig } from "../src/core/config.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { loadTherapyProtocol } from "../src/protocol/therapy-protocol.mjs";
import { createInnerSignalServer } from "../src/server/create-server.mjs";
import { JOURNAL_BINARY_CHUNK_BYTES, privateJournalCorpusDirectory } from "../src/storage/private-journal-corpus.mjs";
import { createPrivateCaseAccessService, loadDevelopmentPrivateCaseProviders } from "../src/storage/private-case-access.mjs";
import { cutRuleParts } from "../src/runner-trial/rule-parts.mjs";
import { validateRunnerTrialSettings } from "../src/runner-trial/settings.mjs";
import { createRunnerTrialController } from "../src/runner-trial/trial-controller.mjs";
import { acquireTrialFolderLock, TRIAL_FOLDER_LOCK_FILE } from "../src/runner-trial/folder-lock.mjs";
import {
  JOURNAL_CONSENT_WORDS, TAB_CONSENT_WORDS, consentRevision, forgetClientCopy, journalConsentCurrent, readRunnerClients, tabConsentCounts, upgradeRunnerClients, validateRunnerClients,
  writeRunnerClients
} from "../src/runner-trial/clients.mjs";
import { JOURNAL_PREVIEW_TTL_MS, JOURNAL_UPLOAD_LIMIT } from "../src/runner-trial/journal-previews.mjs";
import { createStoredZip } from "../src/core/zip.mjs";
import { exportJournalCopy, journalCopyCorpusId, journalCopySourceDigest, openJournalCopy, sealJournalCopy } from "../src/journal-import/journal-copy.mjs";
import { inventoryJournalUpload } from "../src/journal-import/journal-upload.mjs";
import { parseSourceFile } from "../src/journal-import/parsers/index.mjs";
import { hasSealedJournalCopyPrefix, MAX_SEALED_BYTES } from "../src/journal-import/sealed-copy-format.mjs";
import { JOURNAL_GRAPH_CONTRACT } from "../src/journal-import/contracts.mjs";
import { persistInventedJournal, inventedPages, inventedParagraphs } from "./helpers/invented-journal.mjs";
import { clientJournalFolder, COLD_TEST_ATTEMPT_FILE, COLD_TEST_RECEIPT_FILE } from "../src/runner-trial/clients.mjs";
import { JOURNAL_STEP_WORDS, createRunnerJournalSteps, journalStepGrant } from "../src/runner-trial/journal-steps.mjs";
import { recordRunnerConsentLocked } from "../src/runner-trial/people.mjs";
import { addClient, prepareTrialFolder, runListCommand, setJournalConsent } from "../scripts/runner-trial-start.mjs";
import { createJournalAccess } from "../src/runner-trial/journal-access.mjs";
import { journalContentFingerprint } from "../src/runner-trial/journal-fingerprints.mjs";
import { importClientJournal, runClientColdTest } from "../scripts/runner-trial-journal.mjs";

// The journal steps' stage 1 (docs/superpowers/specs/2026-11-26-runner-journal-upload-and-tab-design.md, 4.1, 4.2, 4.3 and 4.10;
// 4.4 and 4.5): the service's lock order and Delete wins, its one-time grants, adding a
// client and recording consent from the page in version 2's words, and the People tab. Every label is invented, with planted words
// looked for where none may be; no journal is read and no model is called.

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const parts = cutRuleParts(loadTherapyProtocol({ boxGuidance: true }));
const PLANTED = "Quillabrandt";
const LABEL = `Synthetic ${PLANTED} one`;
const T0 = "2026-11-28T08:00:00.000Z";
const CASE_A = "case-11111111-1111-4111-8111-111111111111";
const CASE_B = "case-22222222-2222-4222-8222-222222222222";
const OWN = "case-33333333-3333-4333-8333-333333333333";

const trialsOf = new WeakMap();
const journalEpochsByBase = new Map();
async function tempDir(t, label, { expectedShutdownError } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `inner-signal-${label}-`));
  trialsOf.set(t, trialsOf.get(t) ?? []);
  t.after(async () => {
    try {
      await Promise.all(trialsOf.get(t).map(async (trial) => {
        const shutdown = trial.controller.shutdown();
        if (expectedShutdownError) await assert.rejects(shutdown, { code: expectedShutdownError });
        else await shutdown;
        await trial.flushLogs();
      }));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  return dir;
}
const unwanted = () => { throw new Error("No worker may be called here."); };
const noWorkers = () => ({ call: unwanted });

// A trial folder made the start script's way, with its clients, and the trial's controller and server over its real vault.
async function trialServer(t, { labels = [LABEL, "Synthetic client two"], launcher = null, wrapStepAccess = (service) => service, parseFile,
  expectedShutdownError } = {}) {
  const home = await tempDir(t, "runner-steps", { expectedShutdownError });
  await prepareTrialFolder({ home, provider: "codex" });
  for (const label of labels) await addClient({ home, label, now: () => new Date(T0) });
  const prepared = await prepareTrialFolder({ home, provider: "codex" });
  const providers = await loadDevelopmentPrivateCaseProviders(prepared.credentialsPath);
  t.after(() => providers.close());
  const service = createPrivateCaseAccessService({ rootDir: providers.rootDir, authorizationProvider: providers.authorizationProvider, keyProvider: providers.keyProvider, allowDevelopmentFileProvider: true });
  const caseAuthContexts = new Map(Object.entries(prepared.clientTokens).map(([caseId, token]) => [caseId, Object.freeze({ bearerToken: token })]));
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: true, runnerTrialCaseId: prepared.caseId, runnerTrialDir: home, runnerTrialSettingsPath: null, runnerClaudeConfigDir: null, runnerRulesRoot: null, responseEvidenceEnforced: false });
  const order = [];
  let refuseNextDelete = false;
  const source = Object.create(service, { deletePrivateCase: { value: async (...args) => {
    if (refuseNextDelete) {
      refuseNextDelete = false;
      order.push("vault refused");
      throw Object.assign(new Error("A synthetic refusal."), { code: "PRIVATE_CASE_ACCESS_DENIED" });
    }
    order.push("vault");
    return service.deletePrivateCase(...args);
  } } });
  const trial = createRunnerTrialController({ privateCaseSource: source, config, clientCaseIds: [...caseAuthContexts.keys()], settings: validateRunnerTrialSettings({ writerMode: "whole", checkerMode: "whole" }), parts, workerFor: noWorkers, createJournalStepAccess: (authorizationProvider) => wrapStepAccess(createPrivateCaseAccessService({
    rootDir: providers.rootDir, authorizationProvider, keyProvider: providers.keyProvider, allowDevelopmentFileProvider: true })) });
  trialsOf.set(t, [...(trialsOf.get(t) ?? []), trial]);
  const controller = parseFile ? { ...trial.controller, journalSteps: createRunnerJournalSteps({ trialDir: home,
    grantedCaseIds: [...caseAuthContexts.keys()], inCaseQueue: (_id, fn) => fn(), parseFile }) } : trial.controller;
  const server = createInnerSignalServer({ config, providers: createProviders(config), privateCaseAccessService: service, privateAuthContext: Object.freeze({ bearerToken: prepared.token }), privateCaseAuthContexts: caseAuthContexts,
    privateTherapyController: controller, runnerTrialEvents: trial.events, ...(launcher ? { runnerLauncher: launcher } : {}) });
  const base = localServer(t, server);
  // Read the same epoch as the page without acquiring the lock under test.
  journalEpochsByBase.set(base, createJournalAccess({ trialDir: home, underLock: (operation) => operation() }));
  t.after(() => journalEpochsByBase.delete(base));
  return { home, prepared, trial, service, base, order, refuseNextDelete: () => { refuseNextDelete = true; }, ownCase: prepared.caseId, clientCases: Object.keys(prepared.clientTokens),
    authFor: (caseId) => caseAuthContexts.get(caseId) ?? { bearerToken: prepared.token } };
}
// The consent revision the People tab shows for a case now.
async function revisionOf(base, caseId) {
  return (await people(base)).json.people.find((person) => person.caseId === caseId).revision;
}

async function post(base, route, body, headers = {}) {
  const response = await request(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", origin: base, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, json: await response.json().catch(() => null), text: null };
}
async function people(base) {
  const response = await request(`${base}/v1/runner/people`, { headers: { origin: base } });
  return { status: response.status, cacheControl: response.headers.get("cache-control"), json: await response.json().catch(() => null) };
}
const listeners = new Map();
function localServer(t, server) {
  const base = `http://127.0.0.1:${19010 + listeners.size}`;
  listeners.set(base, server.listeners("request")[0]);
  t.after(() => listeners.delete(base));
  return base;
}
function request(address, { method = "GET", headers = {}, body = null, onBodyRead, beforeResponseEnd, signal } = {}) {
  const url = new URL(address);
  const req = Readable.from((function* () {
    onBodyRead?.();
    for (const chunk of body === null ? [] : Array.isArray(body) ? body : [body]) yield Buffer.from(chunk);
  })(), { emitClose: !beforeResponseEnd });
  Object.assign(req, { method, url: url.pathname + url.search, headers: { host: url.host, ...headers } });
  return new Promise((resolve, reject) => {
    let status;
    let response;
    const fields = new Headers();
    const res = Object.assign(new EventEmitter(), {
      headersSent: false, writableEnded: false,
      setHeader(key, value) { fields.set(key, value); },
      writeHead(code, values) {
        status = code;
        for (const [key, value] of Object.entries(values)) fields.set(key, value);
        this.headersSent = true;
      },
      end(text = "") {
        if (beforeResponseEnd?.(req, res, text) === false) return;
        this.writableEnded = true;
        this.writableFinished = true;
        response = new Response(text, { status, headers: fields });
      },
      destroy() { reject(new Error("Synthetic response loss")); }
    });
    const disconnect = () => { res.destroyed = true; res.emit("close"); };
    signal?.addEventListener("abort", disconnect, { once: true });
    Promise.resolve(listeners.get(url.origin)(req, res)).then(() => {
      if (signal?.aborted) reject(signal.reason);
      else if (response) resolve(response);
    }, reject).finally(() => signal?.removeEventListener("abort", disconnect));
  });
}

const listWith = (clients, ownJournal = null) => ({ schema_version: 2, own_journal: ownJournal, clients });
const client = (caseId, label, journal = {}) => ({ case_id: caseId, label, added_at: T0, journal: { corpus_id: null, consent: null, tab_consent: null, ...journal } });

test("the Journal-tab consent pins the owner's approved wording byte for byte (i93 2a)", () => {
  assert.equal(TAB_CONSENT_WORDS, "The person who runs these sessions may see my Journal tab on their computer: the days I wrote on, and short passages of my journal in my own words, with their dates.");
});

test("the client list's version 2: a version 1 file is read as version 2 with its consents in version 1's words, every write is version 2, and a list of another shape is refused", async (t) => {
  const home = await tempDir(t, "runner-list");
  const v1 = { schema_version: 1, clients: [{ case_id: CASE_A, label: "Synthetic A", added_at: T0, journal: { corpus_id: null, consent: { confirmed_at: T0, withdrawn_at: null } } }] };
  await fs.writeFile(path.join(home, "clients.json"), `${JSON.stringify(v1)}\n`, { mode: 0o600 });
  const read = await readRunnerClients(home);
  assert.deepEqual(read, listWith([client(CASE_A, "Synthetic A", { consent: { confirmed_at: T0, withdrawn_at: null, words: 1 } })]));
  assert.equal(journalConsentCurrent(read.clients[0]), true, "a consent in version 1's words still holds for what it named");
  assert.equal(journalConsentCurrent(read.clients[0], { words: 2 }), false, "and not where version 2's words are needed");
  await writeRunnerClients(home, v1);
  assert.equal(JSON.parse(await fs.readFile(path.join(home, "clients.json"), "utf8")).schema_version, 2, "written as version 2");
  const consent = { confirmed_at: T0, withdrawn_at: null, words: 2 };
  assert.doesNotThrow(() => validateRunnerClients(listWith([client(CASE_A, "Synthetic A", { consent, tab_consent: { confirmed_at: T0, withdrawn_at: null } })])));
  for (const bad of [
    listWith([client(CASE_A, "Synthetic A", { consent: { confirmed_at: T0, withdrawn_at: null } })]),
    listWith([client(CASE_A, "Synthetic A", { consent: { ...consent, words: 3 } })]),
    listWith([client(CASE_A, "Synthetic A", { tab_consent: { confirmed_at: T0, withdrawn_at: null, words: 2 } })]),
    listWith([{ ...client(CASE_A, "Synthetic A"), journal: { corpus_id: null, consent: null } }]),
    { schema_version: 2, clients: [] },
    { schema_version: 1, own_journal: null, clients: [] },
    { schema_version: 3, own_journal: null, clients: [] }
  ]) assert.throws(() => upgradeRunnerClients(bad), { code: "RUNNER_CLIENTS_INVALID" }, JSON.stringify(bad).slice(0, 120));
});

test("two consent parts, in every order of confirming and withdrawing: the Journal-tab consent is recorded only while the journal consent stands and counts only while both do; each withdrawal holds its own part", async (t) => {
  const home = await tempDir(t, "runner-consent-orders");
  const operations = [["confirm", "journal"], ["confirm", "tab"], ["withdraw", "journal"], ["withdraw", "tab"]];
  const sequences = operations.flatMap((a) => operations.flatMap((b) => operations.map((c) => [a, b, c])));
  let clock = Date.parse(T0);
  const now = () => new Date((clock += 1000));
  for (const sequence of sequences) {
    await writeRunnerClients(home, listWith([client(CASE_A, "Synthetic A")]));
    const model = { journal: false, tab: false };
    for (const [action, part] of sequence) {
      const call = recordRunnerConsentLocked({ trialDir: home, caseId: CASE_A, action, parts: [part], words: 2, now });
      if (action === "confirm" && part === "tab" && !model.journal) {
        await assert.rejects(call, { code: "RUNNER_TAB_CONSENT_NEEDS_JOURNAL" }, JSON.stringify(sequence));
        continue;
      }
      const { changed } = await call;
      assert.equal(changed, model[part] !== (action === "confirm"), JSON.stringify(sequence));
      model[part] = action === "confirm";
      const listed = (await readRunnerClients(home)).clients[0];
      assert.equal(journalConsentCurrent(listed), model.journal, JSON.stringify(sequence));
      assert.equal(tabConsentCounts(listed), model.journal && model.tab, JSON.stringify(sequence));
    }
  }
  // Both at once, in one write with one time.
  await writeRunnerClients(home, listWith([client(CASE_A, "Synthetic A")]));
  await recordRunnerConsentLocked({ trialDir: home, caseId: CASE_A, action: "confirm", parts: ["tab", "journal"], words: 2, now: () => new Date(T0) });
  assert.deepEqual((await readRunnerClients(home)).clients[0].journal, { corpus_id: null, consent: { confirmed_at: T0, withdrawn_at: null, words: 2 }, tab_consent: { confirmed_at: T0, withdrawn_at: null } });
  await assert.rejects(recordRunnerConsentLocked({ trialDir: home, caseId: OWN, action: "confirm", parts: ["tab"], words: 2 }), { code: "RUNNER_CASE_UNKNOWN" });
  await assert.rejects(recordRunnerConsentLocked({ trialDir: home, caseId: CASE_B, action: "confirm", parts: ["journal"], words: 2 }), { code: "RUNNER_CASE_UNKNOWN" });
  for (const bad of [{ action: "maybe", parts: ["journal"] }, { action: "confirm", parts: [] }, { action: "confirm", parts: ["journal", "journal"] }, { action: "confirm", parts: ["other"] }]) {
    await assert.rejects(recordRunnerConsentLocked({ trialDir: home, caseId: CASE_A, words: 2, ...bad }), { code: "VALIDATION_ERROR" }, JSON.stringify(bad));
  }
});

test("consent versions: a confirmation records version 2's words over a standing version 1 consent and changes nothing over a version 2 one, refuses other words, and the command does the same; Delete keeps both parts", async (t) => {
  const home = await tempDir(t, "runner-consent-versions");
  await prepareTrialFolder({ home, provider: "codex" });
  await addClient({ home, label: "Synthetic A", now: () => new Date(T0) });
  const caseId = (await readRunnerClients(home)).clients[0].case_id;
  const asV1 = async () => {
    const list = await readRunnerClients(home);
    list.clients[0].journal = { ...list.clients[0].journal, consent: { confirmed_at: T0, withdrawn_at: null, words: 1 } };
    await writeRunnerClients(home, list);
  };
  await asV1();
  await assert.rejects(recordRunnerConsentLocked({ trialDir: home, caseId, action: "confirm", parts: ["journal"], words: 1 }), { code: "RUNNER_CONSENT_WORDS_OUTDATED" });
  await assert.rejects(recordRunnerConsentLocked({ trialDir: home, caseId, action: "confirm", parts: ["journal"] }), { code: "RUNNER_CONSENT_WORDS_OUTDATED" });
  const later = "2026-11-28T09:00:00.000Z";
  assert.equal((await recordRunnerConsentLocked({ trialDir: home, caseId, action: "confirm", parts: ["journal"], words: 2, now: () => new Date(later) })).changed, true, "Ask again in the new words");
  assert.deepEqual((await readRunnerClients(home)).clients[0].journal.consent, { confirmed_at: later, withdrawn_at: null, words: 2 });
  assert.equal((await recordRunnerConsentLocked({ trialDir: home, caseId, action: "confirm", parts: ["journal"], words: 2 })).changed, false, "a version 2 consent stays as it is");
  // The command, from pull request 3: version 2's words over version 1's, nothing over version 2's.
  await asV1();
  assert.deepEqual(await setJournalConsent({ home, number: 1, action: "confirm", now: () => new Date(later) }), { changed: true, state: "confirmed" });
  assert.equal((await readRunnerClients(home)).clients[0].journal.consent.words, 2);
  assert.deepEqual(await setJournalConsent({ home, number: 1, action: "confirm" }), { changed: false, state: "confirmed" });
  // Delete forgets the copy and keeps both consents as recorded.
  await recordRunnerConsentLocked({ trialDir: home, caseId, action: "confirm", parts: ["tab"], now: () => new Date(later) });
  const list = await readRunnerClients(home);
  list.clients[0].journal.corpus_id = "corpus-synthetic";
  await writeRunnerClients(home, list);
  await forgetClientCopy(home, caseId);
  assert.deepEqual((await readRunnerClients(home)).clients[0].journal, { corpus_id: null, consent: { confirmed_at: later, withdrawn_at: null, words: 2 }, tab_consent: { confirmed_at: later, withdrawn_at: null } });
  assert.match(JOURNAL_CONSENT_WORDS, /^InnerSignal may use my journal in these sessions\. When it is added, the whole journal goes to OpenAI, whose model \(GPT\) reads all of it before it is copied in; in the sessions and their tests, my words and excerpts of my journal go to Anthropic and OpenAI, whose models answer, check and write the test's questions\.$/u);
});

test("the owner row offers no journal work in this build, including direct route requests", async (t) => {
  const s = await trialServer(t, { labels: [LABEL] });
  const owner = (await people(s.base)).json.people.find(({ caseId }) => caseId === s.ownCase);
  assert.match(owner.epoch, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(owner, { caseId: s.ownCase, kind: "own", number: null, label: null, ready: true, journal: null, epoch: owner.epoch });
  const recorded = await post(s.base, "/v1/runner/consent", { caseId: s.ownCase, action: "confirm", parts: ["journal"], words: 2,
    revision: await revisionOf(s.base, s.clientCases[0]) });
  assert.equal(recorded.status, 404);
  assert.equal((await post(s.base, "/v1/runner/journal/copy-key", { caseId: s.ownCase })).status, 404);
  assert.equal((await upload(s.base, s.ownCase, "text", Buffer.from("Invented owner journal."))).status, 404);
  assert.equal((await readRunnerClients(s.home)).own_journal, null);
  const grants = JSON.parse(await fs.readFile(path.join(s.home, "credentials.json"), "utf8")).grants;
  assert.equal(grants[0].purposes, undefined);
});

test("a journal epoch changes on withdrawal and reconfirmation at the same timestamp, while a tab change leaves it current", async (t) => {
  const home = await tempDir(t, "runner-consent-epoch");
  const now = () => new Date(T0);
  const change = (action, part) => recordRunnerConsentLocked({ trialDir: home, caseId: CASE_A, action, parts: [part], words: 2, now });
  await writeRunnerClients(home, listWith([client(CASE_A, "Synthetic A")]));
  await change("confirm", "journal");
  const epoch = await createJournalAccess({ trialDir: home }).admit(CASE_A);
  await change("confirm", "tab");
  assert.equal(await epoch.commit(() => "current"), "current");
  await change("withdraw", "journal");
  await change("confirm", "journal");
  let committed = false;
  await assert.rejects(epoch.commit(() => { committed = true; }), { code: "RUNNER_JOURNAL_CONSENT" });
  assert.equal(committed, false);
});

test("restart drops ready previews at acceptance and still accepts withdrawal", async (t) => {
  const launched = [];
  const s = await trialServer(t, { launcher: { ask: async (action) => launched.push(action) } });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  let watcherClosed = false;
  const watcher = t.mock.method(fsSync.default, "watch", () => ({ close() { watcherClosed = true; }, on() {} }));
  syncBuiltinESMExports();
  try {
    const preview = await upload(s.base, caseId, "text", inventedText);
    assert.equal(preview.status, 200);
    const { previewId } = await preview.json();
    assert.deepEqual((await post(s.base, previewStatusRoute, { caseId, previewId })).json, { active: true });
    assert.equal(watcherClosed, false);
    assert.equal((await post(s.base, "/v1/runner/restart", { confirmed: true })).status, 202);
    assert.deepEqual(launched, ["restart"]);
    assert.equal(watcherClosed, true, "restart drops the ready slot and closes its watcher");
    assert.equal((await post(s.base, previewStatusRoute, { caseId, previewId })).status, 503);
    assert.equal((await upload(s.base, caseId, "text", inventedText)).status, 503);
    assert.equal((await post(s.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: ["journal"] })).status, 200);
    assert.equal(journalConsentCurrent((await readRunnerClients(s.home)).clients[0]), false);
  } finally {
    watcher.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Add a client from the page shares the command's function: the keys first, then the list; the label goes into the list alone, and the client is ready after a restart", async (t) => {
  const s = await trialServer(t, { labels: [] });
  const renamed = [];
  const rename = fsPromises.rename;
  fsPromises.rename = async (from, to) => { renamed.push(path.basename(to)); return rename.call(fsPromises, from, to); };
  let added;
  try { added = await post(s.base, "/v1/runner/people/add", { label: `  ${LABEL}  ` }); } finally { fsPromises.rename = rename; }
  assert.deepEqual(renamed.filter((name) => ["credentials.json", "clients.json"].includes(name)), ["credentials.json", "clients.json"], "the keys first, then the list");
  assert.deepEqual([added.status, added.json], [200, { added: true, number: 1, ready: false }]);
  const [listed] = (await readRunnerClients(s.home)).clients;
  assert.deepEqual([listed.label, listed.journal], [LABEL, { corpus_id: null, consent: null, tab_consent: null }]);
  assert.ok(JSON.parse(await fs.readFile(path.join(s.home, "credentials.json"), "utf8")).case_keys[listed.case_id], "the keys are there");
  const view = await people(s.base);
  assert.ok(view.json.people.every(({ epoch }) => /^[A-Za-z0-9_-]{43}$/u.test(epoch)));
  assert.deepEqual([view.status, view.cacheControl, view.json.people.slice(1).map(({ epoch, ...person }) => person)], [200, "no-store",
    [{ caseId: listed.case_id, kind: "client", number: 1, label: LABEL, ready: false, revision: consentRevision(listed), journal: { consent: "none", words: null, tabConsent: "none" } }]]);
  assert.deepEqual(view.json.words, { journal: { version: 2, text: JOURNAL_CONSENT_WORDS }, tab: { text: TAB_CONSENT_WORDS } });
  const clients = await (await request(`${s.base}/v1/runner/clients`, { headers: { origin: s.base } })).json();
  assert.deepEqual([clients.clientsAwaitingRestart, clients.cases.map((entry) => entry.kind)], [1, ["own"]], "the conversations wait for the restart");
  // A consent may be recorded for them before the restart: it holds from the next start.
  assert.equal((await post(s.base, "/v1/runner/consent", { caseId: listed.case_id, action: "confirm", parts: ["journal", "tab"], words: 2, revision: await revisionOf(s.base, listed.case_id) })).status, 200);
  const refusals = [
    [await post(s.base, "/v1/runner/people/add", { label: LABEL.toUpperCase() }), 409, "RUNNER_CLIENT_LABEL_TAKEN"],
    [await post(s.base, "/v1/runner/people/add", { label: `${PLANTED}\nsecond line` }), 400, "VALIDATION_ERROR"],
    [await post(s.base, "/v1/runner/people/add", { label: 42 }), 400, "VALIDATION_ERROR"]
  ];
  for (const [answer, status, code] of refusals) {
    assert.deepEqual([answer.status, answer.json.code], [status, code]);
    assert.equal(JSON.stringify(answer.json).toLowerCase().includes(PLANTED.toLowerCase()), false, "an error never repeats the label, in any case");
  }
  assert.equal(JSON.stringify(added.json).toLowerCase().includes(PLANTED.toLowerCase()), false);
  // A write of the list that fails is told in fixed words with its code: never a path, and never as certainly not written.
  fsPromises.rename = async (from, to) => { if (path.basename(to) === "clients.json") throw Object.assign(new Error(`synthetic failure at ${s.home}`), { code: "EIO" }); return rename.call(fsPromises, from, to); };
  let failed;
  try { failed = await post(s.base, "/v1/runner/people/add", { label: "Synthetic client three" }); } finally { fsPromises.rename = rename; }
  assert.deepEqual([failed.status, failed.json.code, failed.json.error], [500, "RUNNER_CLIENTS_UNWRITTEN", "The client list may not have been written (EIO): look at the list again."]);
  await s.trial.flushLogs();
  for (const name of await fs.readdir(s.home)) {
    if (name === "clients.json" || !(await fs.stat(path.join(s.home, name))).isFile()) continue;
    assert.equal((await fs.readFile(path.join(s.home, name), "utf8")).includes(PLANTED), false, name);
  }
});

// A request as given, Host and all, which fetch won't send: the status alone.
// `text` as chunks is sent with no length, chunk by chunk.
function rawPost(base, route, headers, text) {
  return request(`${base}${route}`, { method: "POST", headers: {
    ...(Array.isArray(text) ? {} : { "content-length": Buffer.byteLength(text) }), ...headers
  }, body: text }).then((response) => response.status);
}

test("the people and consent routes answer only the owner's page on this machine, as a JSON object of at most 1 KiB naming a case on the trial's list; with the trial off they don't exist", async (t) => {
  const s = await trialServer(t, { labels: [LABEL] });
  const consent = JSON.stringify({ caseId: s.clientCases[0], action: "confirm", parts: ["journal"], words: 2, revision: "0123456789abcdef" });
  const label = JSON.stringify({ label: "Synthetic client two" });
  const json = { "content-type": "application/json" };
  const host = new URL(s.base).host;
  for (const [route, valid] of [["/v1/runner/consent", consent], ["/v1/runner/people/add", label]]) {
    const refusals = [
      [{ ...json, origin: s.base, authorization: "Bearer synthetic" }, valid, 403, "an agent's bearer token"],
      [{ ...json, origin: "http://synthetic.invalid" }, valid, 403, "another Origin"],
      [{ ...json, host: "synthetic.invalid", origin: "http://synthetic.invalid" }, valid, 403, "another Host"],
      [{ ...json }, valid, 403, "no Origin"],
      [{ "content-type": "text/plain", origin: s.base }, valid, 415, "another content type"],
      [{ ...json, origin: s.base }, JSON.stringify({ ...JSON.parse(valid), padding: "x".repeat(1100) }), 413, "a body over the limit"],
      [{ ...json, origin: s.base }, "[]", 400, "not an object"],
      [{ ...json, origin: s.base }, "{", 400, "not JSON"]
    ];
    for (const [headers, text, status, what] of refusals) assert.equal(await rawPost(s.base, route, { host, ...headers }, text), status, `${route}: ${what}`);
    assert.equal(await rawPost(s.base, route, { host, ...json, origin: s.base, "transfer-encoding": "chunked" }, ["{\"padding\":\"", "x".repeat(700), "x".repeat(700), "\"}"]), 413, `${route}: a streamed body over the limit`);
  }
  assert.equal((await post(s.base, "/v1/runner/consent", { ...JSON.parse(consent), revision: undefined })).status, 400, "a confirmation names the consent it was asked on");
  assert.equal((await post(s.base, "/v1/runner/consent", { ...JSON.parse(consent), caseId: CASE_B })).json.code, "RUNNER_CASE_UNKNOWN", "a case that isn't on the trial's list");
  assert.equal((await post(s.base, "/v1/runner/consent", { ...JSON.parse(consent), caseId: "../synthetic" })).status, 400);
  const list = await readRunnerClients(s.home);
  assert.deepEqual([list.clients.length, list.clients[0].journal.consent], [1, null], "nothing refused was recorded or added");
  for (const headers of [{ origin: "http://synthetic.invalid" }, { origin: s.base, authorization: "Bearer synthetic" }]) {
    assert.notEqual((await request(`${s.base}/v1/runner/people`, { headers })).status, 200, JSON.stringify(headers));
  }
  assert.equal((await post(s.base, "/v1/runner/people", {})).status, 404, "the people view is read with GET only");
  const offConfig = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: false });
  const off = createInnerSignalServer({ config: offConfig, providers: createProviders(offConfig) });
  const offBase = localServer(t, off);
  for (const route of ["/v1/runner/consent", "/v1/runner/people/add"]) assert.equal((await post(offBase, route, JSON.parse(consent))).status, 404, route);
  assert.equal((await people(offBase)).status, 404);
});

test("the one-time grants of the journal steps open one case alone, with the scopes and purposes the store asks: a copy's read and write with archive, organize_search and session_use; a tombstone's write with delete", async () => {
  const copy = journalStepGrant(CASE_A, "copy");
  const tombstone = journalStepGrant(CASE_A, "tombstone");
  const ask = (grant, requiredScope, { caseId = CASE_A, authContext = grant.authContext } = {}) => grant.authorizationProvider.authorize({ caseId, authContext, requiredScope });
  assert.deepEqual(await ask(copy, "case:read"), { allowed: true, principalId: "runner-trial-journal-step", scopes: ["case:read"], purposes: ["archive", "organize_search", "session_use"] });
  assert.equal((await ask(copy, "case:write")).allowed, true);
  assert.equal((await ask(copy, "case:audit")).allowed, false);
  assert.deepEqual(await ask(tombstone, "case:write"), { allowed: true, principalId: "runner-trial-journal-step", scopes: ["case:write"], purposes: ["delete"] });
  assert.equal((await ask(tombstone, "case:read")).allowed, false);
  assert.equal((await ask(copy, "case:read", { caseId: CASE_B })).allowed, false, "another case");
  assert.equal((await ask(copy, "case:read", { authContext: tombstone.authContext })).allowed, false, "another step's token");
  assert.throws(() => journalStepGrant(CASE_A, "export"), { code: "VALIDATION_ERROR" });
});

test("a journal step takes the case's queue first and the folder's lock inside it: while it waits for the queue it holds no lock, and a lock held past the wait tells the page the runner is busy", async (t) => {
  const s = await trialServer(t, { labels: [LABEL] });
  const steps = s.trial.journalSteps;
  const caseId = s.clientCases[0];
  let letTurnEnd;
  const turn = s.trial.controller.inCaseQueue(caseId, () => new Promise((resolve) => { letTurnEnd = resolve; }));
  const insideLock = [];
  const step = steps.inQueue(steps.admit(caseId), async () => {
    await assert.rejects(acquireTrialFolderLock(s.home, { waitMs: 0 }), { code: "RUNNER_FOLDER_LOCKED" });
    insideLock.push("ran");
  }, { lock: true });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const free = await acquireTrialFolderLock(s.home, { waitMs: 0 });
  await free.release();
  assert.deepEqual(insideLock, [], "the step waits for the turn");
  letTurnEnd();
  await turn;
  await step;
  assert.deepEqual(insideLock, ["ran"]);
  const quick = createRunnerJournalSteps({ trialDir: s.home, inCaseQueue: (id, operation) => operation(), lockWaitMs: 40 });
  const held = await acquireTrialFolderLock(s.home, { waitMs: 0 });
  t.after(() => held.release());
  await assert.rejects(quick.recordConsent({ caseId, action: "confirm", parts: ["journal"], words: 2, revision: "0123456789abcdef" }), (error) => error.code === "RUNNER_FOLDER_BUSY" && error.message === JOURNAL_STEP_WORDS.RUNNER_FOLDER_BUSY);
});

test("Delete wins: no journal work enters after the mark, old work stops and releases the queue, and a failed deletion stays pending until a retry succeeds", async (t) => {
  const s = await trialServer(t, { labels: [LABEL] });
  const steps = s.trial.journalSteps;
  const caseId = s.clientCases[0];
  const trace = s.order;
  const before = steps.admit(caseId);
  const other = steps.admit(s.ownCase);
  let stopped;
  const stopSignal = new Promise((resolve) => { stopped = resolve; });
  let finish;
  const held = new Promise((resolve) => { finish = resolve; });
  // A piece of work that, once stopped, still tries its last step in the case's queue, as a copy's does, and then stays open: Delete must
  // neither hold the queue meanwhile nor go on before it ends.
  const work = steps.track(before, async () => {
    await stopSignal;
    trace.push("stopped");
    await assert.rejects(steps.inQueue(before, async () => { trace.push("last step ran"); }), { code: "RUNNER_JOURNAL_CASE_DELETED" });
    trace.push("last step refused");
    await held;
    trace.push("settled");
  }, { stop: () => stopped() });
  const deletion = s.trial.controller.deleteCase({ caseId, authContext: s.authFor(caseId) });
  assert.throws(() => steps.admit(caseId), (error) => error.code === "RUNNER_JOURNAL_CASE_DELETING" && error.message === JOURNAL_STEP_WORDS.RUNNER_JOURNAL_CASE_DELETING);
  for (let tries = 0; !trace.includes("last step refused") && tries < 200; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 5); });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.deepEqual(trace, ["stopped", "last step refused"], "Delete waits for the work, and the vault isn't touched yet");
  finish();
  await work;
  await deletion;
  assert.deepEqual(trace, ["stopped", "last step refused", "settled", "vault"]);
  assert.throws(() => steps.check(before), { code: "RUNNER_JOURNAL_CASE_DELETED" });
  await assert.rejects(steps.inQueue(before, async () => { trace.push("late"); }, { lock: true }), { code: "RUNNER_JOURNAL_CASE_DELETED" });
  assert.equal(trace.includes("late"), false);
  assert.doesNotThrow(() => steps.check(other), "another case's work goes on");
  assert.equal(await steps.inQueue(steps.admit(caseId), async () => "ran", { lock: true }), "ran", "the case starts afresh once the deletion is over");
  // This authorized Delete reached the vault, so failure leaves the mark set.
  const beforeFailure = steps.admit(caseId);
  s.refuseNextDelete();
  await assert.rejects(s.trial.controller.deleteCase({ caseId, authContext: s.authFor(caseId) }), { code: "PRIVATE_CASE_ACCESS_DENIED" });
  assert.equal(trace.at(-1), "vault refused");
  assert.equal(steps.deleting(caseId), true);
  assert.throws(() => steps.admit(caseId), { code: "RUNNER_JOURNAL_CASE_DELETING" });
  assert.throws(() => steps.check(beforeFailure), { code: "RUNNER_JOURNAL_CASE_DELETED" });
  await s.trial.controller.deleteCase({ caseId, authContext: s.authFor(caseId) });
  assert.equal(steps.deleting(caseId), false);
  assert.doesNotThrow(() => steps.admit(caseId));
});

test("a confirmation names the consent it was asked on: one asked on a view that changed since is refused, from the page and from the command, and a withdrawal always holds", async (t) => {
  const s = await trialServer(t, { labels: [LABEL] });
  const caseId = s.clientCases[0];
  const shown = await revisionOf(s.base, caseId);
  // The command withdraws nothing yet; it confirms, then withdraws, while the page still shows the first view.
  assert.deepEqual(await setJournalConsent({ home: s.home, number: 1, action: "confirm" }), { changed: true, state: "confirmed" });
  assert.deepEqual(await setJournalConsent({ home: s.home, number: 1, action: "withdraw" }), { changed: true, state: "withdrawn" });
  const stale = await post(s.base, "/v1/runner/consent", { caseId, action: "confirm", parts: ["journal"], words: 2, revision: shown });
  assert.deepEqual([stale.status, stale.json.code], [409, "RUNNER_CONSENT_CHANGED"]);
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.consent.withdrawn_at === null, false, "the withdrawal stands");
  const fresh = await post(s.base, "/v1/runner/consent", { caseId, action: "confirm", parts: ["journal"], words: 2, revision: await revisionOf(s.base, caseId) });
  assert.deepEqual([fresh.status, fresh.json.changed], [200, true]);
  const withdrawn = await post(s.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: ["journal"], revision: shown });
  assert.deepEqual([withdrawn.status, withdrawn.json.changed], [200, true], "a withdrawal holds whatever view it came from");
  // The command shows version 2's words before it asks, and a withdrawal made while it asks refuses its confirmation.
  const lines = [];
  const say = (line) => { lines.push(["say", line]); };
  await setJournalConsent({ home: s.home, number: 1, action: "confirm" });
  await runListCommand({ addClient: false, journalConsent: "withdraw" }, s.home, { say, ask: async (question) => { lines.push(["ask", question]); return "1"; } });
  lines.length = 0;
  await runListCommand({ addClient: false, journalConsent: "confirm" }, s.home, { say, ask: async (question) => { lines.push(["ask", question]); return "1"; } });
  const words = lines.findIndex(([kind, line]) => kind === "say" && line.includes(`"${JOURNAL_CONSENT_WORDS}"`));
  const asked = lines.findIndex(([kind, line]) => kind === "ask" && line === "Number of the client who agreed to these words: ");
  assert.ok(words >= 0 && asked > words, "the words, then the question");
  assert.equal(lines.at(-1)[1], "Recorded: client 1's journal consent, in these words. It holds at once if it already stood when the trial last started, otherwise from its next start; their journal is used only once it has a copy here that passed its cold test.");
  await assert.rejects(runListCommand({ addClient: false, journalConsent: "confirm" }, s.home, { say: () => {}, ask: async () => {
    await setJournalConsent({ home: s.home, number: 1, action: "withdraw" });
    return "1";
  } }), /This consent changed since it was shown/u);
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.consent.withdrawn_at === null, false);
});

// The People tab in the page's own markup, with the browser's fetch and confirm stood in for: `answers[url]` are the answers in turn.
async function peoplePage(t, { view, launcher = "on", answers = {} }) {
  const [html, app] = await Promise.all(["apps/web/index.html", "apps/web/app.js"].map((relative) => fs.readFile(path.join(repositoryRoot, relative), "utf8")));
  const dom = new JSDOM(html, { url: "http://127.0.0.1:8797/" });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const between = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));
  const fetched = [];
  const asked = [];
  const page = { confirm: true, view };
  const forgottenCases = [];
  const queues = Object.fromEntries(Object.entries(answers).map(([url, list]) => [url, [...list]]));
  const context = vm.createContext({
    document,
    AbortController,
    crypto,
    setTimeout,
    $: (selector) => document.querySelector(selector),
    runnerTrial: { launcher },
    runnerCases: { buckets: new Map() },
    caseEpoch: (epoch) => typeof epoch === "string" && epoch.length > 0 ? epoch : null,
    CASE_EPOCH_CHANGED: "RUNNER_CASE_EPOCH_CHANGED",
    forgetRunnerCase: (caseId) => {
      forgottenCases.push(caseId);
      vm.runInContext(`clearRunnerJournalForCase(${JSON.stringify(caseId)})`, context);
    },
    fetch: async (url, init = {}) => {
      fetched.push({ url, method: init.method ?? "GET", body: init.body ?? null, ...(init.body && typeof init.body !== "string" ? { headers: init.headers } : {}) });
      if (url === "/v1/runner/people") return page.view ? { ok: true, status: 200, json: async () => structuredClone(page.view) } : { ok: false, status: 503, json: async () => ({}) };
      const queue = queues[url] ?? [];
      const next = queue.length > 1 ? queue.shift() : queue[0] ?? { status: 200, body: {} };
      if (typeof next === "function") return next(init);
      return { ok: next.status < 400, status: next.status, json: async () => structuredClone(next.body) };
    },
    confirm: (words) => { asked.push(words); return page.confirm; }
  });
  vm.runInContext(between("// runner-people:start", "// runner-people:end"), context);
  const changedCases = [];
  context.afterChange = (caseId) => changedCases.push(caseId);
  vm.runInContext("initRunnerPeople({ afterChange })", context);
  await vm.runInContext("loadRunnerPeople()", context);
  const rows = () => [...document.querySelectorAll("#runner-people li")].map((item) => [...item.querySelectorAll("h3, p, button")].map((node) => node.textContent));
  const button = (rowIndex, words) => [...document.querySelectorAll("#runner-people li")[rowIndex].querySelectorAll("button")].find((node) => node.textContent === words);
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
  const stored = () => JSON.stringify({ local: { ...dom.window.localStorage }, session: { ...dom.window.sessionStorage }, href: dom.window.location.href });
  return { document, context, fetched, asked, page, rows, button, settle, stored, changes: () => changedCases.length, changedCases, forgottenCases };
}

const wordsView = { journal: { version: 2, text: JOURNAL_CONSENT_WORDS }, tab: { text: TAB_CONSENT_WORDS } };
const viewOf = (entries) => ({ people: entries, words: wordsView });
const REVISION = "0123456789abcdef";
const ownEntry = (consent = "none") => ({ caseId: OWN, kind: "own", number: null, label: null, ready: true, revision: REVISION, journal: { consent, words: consent === "none" ? null : 2 } });
const clientEntry = (journal, { ready = true, label = LABEL, caseId = CASE_A, number = 1, epoch = "synthetic-case-epoch" } = {}) => ({ caseId, epoch, kind: "client", number, label, ready, revision: REVISION, journal: { consent: "none", words: null, tabConsent: "none", ...journal } });

test("the People tab lists You and each client by number and label as text, says who is ready only after a restart, and offers each consent in the words the server gives", async (t) => {
  const markup = `<b>${PLANTED}</b>`;
  const p = await peoplePage(t, { view: viewOf([ownEntry(), clientEntry({}, { ready: false, label: markup }), clientEntry({ consent: "confirmed", words: 1 }, { caseId: CASE_B, number: 2 })]),
    answers: { "/v1/runner/consent": [{ status: 200, body: { caseId: CASE_B, changed: true } }] } });
  assert.deepEqual(p.rows(), [
    ["You"],
    [`1. ${markup}`, "Ready after a restart. Press Restart at the top.", "Journal: no consent recorded.", "Journal tab: not allowed.", "Record consent"],
    [`2. ${LABEL}`, "Journal: consent given in the earlier words, which don't name the reading of the whole journal by OpenAI's GPT: ask again in the new words before a journal file is added.", "Journal tab: not allowed.", "Ask again in the new words", "Withdraw journal consent", "Add journal", "Key for a copy from the server"]
  ]);
  assert.equal(p.document.querySelector("#runner-people b"), null, "a label is text, never markup");
  // Ask again in the new words: both questions, in the server's words.
  p.button(2, "Ask again in the new words").click();
  const questions = [...p.document.querySelectorAll("#runner-consent-questions .runner-consent-words")].map((node) => node.textContent);
  assert.deepEqual(questions, [`"${JOURNAL_CONSENT_WORDS}"`, `"${TAB_CONSENT_WORDS}"`]);
  p.document.querySelector("#runner-consent-record").click();
  await p.settle();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Tick what was agreed to, or press Cancel.");
  for (const tick of p.document.querySelectorAll("#runner-consent-questions input")) tick.checked = true;
  p.document.querySelector("#runner-consent-record").click();
  await p.settle();
  assert.equal(p.asked.at(-1), `Record that 2. ${LABEL} agreed to:\n\n"${JOURNAL_CONSENT_WORDS}"\n\n"${TAB_CONSENT_WORDS}"\n\nThe time is recorded with it.`);
  const sent = p.fetched.find((entry) => entry.url === "/v1/runner/consent");
  assert.deepEqual(JSON.parse(sent.body), { caseId: CASE_B, action: "confirm", parts: ["journal", "tab"], words: 2, revision: REVISION });
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Recorded, with the time. It holds at once if it already stood when the runner last started, otherwise from its next start; a journal is used only once it has a copy that passed its cold test.");
  assert.equal(p.changes(), 1);
  assert.deepEqual(p.changedCases, [CASE_B], "reconcile the client's conversations after recording journal consent");
  assert.deepEqual(p.forgottenCases, [CASE_B], "forget all cached state of the affected case");
  // Record consent for a client with none: the tab alone is refused on the page too.
  p.button(1, "Record consent").click();
  const ticks = [...p.document.querySelectorAll("#runner-consent-questions input")];
  ticks.find((tick) => tick.dataset.part === "tab").checked = true;
  p.document.querySelector("#runner-consent-record").click();
  await p.settle();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "The Journal-tab consent can be recorded only with the journal consent.");
  assert.equal(p.fetched.filter((entry) => entry.url === "/v1/runner/consent").length, 1);
  p.document.querySelector("#runner-consent-cancel").click();
  assert.equal(p.document.querySelector("#runner-consent-form").hidden, true);
});

test("each consent is withdrawn from the same place after the page asks once; a refusal says why in the server's fixed words", async (t) => {
  const p = await peoplePage(t, {
    view: viewOf([ownEntry("confirmed"), clientEntry({ consent: "withdrawn", words: 2, tabConsent: "confirmed" }), clientEntry({ consent: "confirmed", words: 2, tabConsent: "confirmed" }, { caseId: CASE_B, number: 2 })]),
    answers: { "/v1/runner/consent": [{ status: 503, body: { error: JOURNAL_STEP_WORDS.RUNNER_FOLDER_BUSY, code: "RUNNER_FOLDER_BUSY" } }, { status: 200, body: { changed: true } }] }
  });
  assert.deepEqual(p.rows()[1], [`1. ${LABEL}`, "Journal: consent withdrawn. Nothing uses their journal; a case that has used it gives no replies until the consent is recorded again or the case is deleted.",
    "Journal tab: allowed, but hidden while the journal consent doesn't stand.", "Record consent", "Withdraw Journal-tab consent"]);
  p.button(1, "Record consent").click();
  assert.equal(p.document.querySelector("#runner-consent-questions .small").textContent.startsWith("Their Journal-tab consent recorded earlier counts again"), true);
  p.document.querySelector("#runner-consent-cancel").click();
  p.button(2, "Withdraw Journal-tab consent").click();
  await p.settle();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, `Not withdrawn: ${JOURNAL_STEP_WORDS.RUNNER_FOLDER_BUSY}`);
  const previewPanel = p.document.querySelector("#runner-journal-preview");
  p.button(2, "Add journal").click();
  assert.equal(previewPanel.hidden, false);
  p.button(2, "Withdraw journal consent").click();
  await p.settle();
  assert.equal(previewPanel.hidden, true, "journal withdrawal closes the open upload panel even if the list still shows consent");
  assert.equal(p.asked.at(-1), `Withdraw 2. ${LABEL}'s journal consent? From now on nothing uses their journal, also while the runner runs, and their Journal tab is hidden. A case that has used the journal gives no replies until the consent is recorded again or the case is deleted.`);
  assert.deepEqual(p.fetched.filter((entry) => entry.url === "/v1/runner/consent").map((entry) => JSON.parse(entry.body)), [
    { caseId: CASE_B, action: "withdraw", parts: ["tab"] }, { caseId: CASE_B, action: "withdraw", parts: ["journal"] }
  ]);
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Withdrawn, with the time: it holds at once.");
  assert.deepEqual(p.changedCases, [CASE_B], "reconcile the client's conversations after withdrawing journal consent");
  assert.deepEqual(p.forgottenCases, [CASE_B], "forget all cached state of the affected case");
  p.page.confirm = false;
  p.button(2, "Withdraw Journal-tab consent").click();
  await p.settle();
  assert.equal(p.asked.at(-1), `Withdraw 2. ${LABEL}'s Journal-tab consent? Their Journal tab is hidden from now on.`);
  assert.equal(p.fetched.filter((entry) => entry.url === "/v1/runner/consent").length, 2, "nothing is sent without the yes");
});

test("a change whose outcome the page can't tell is told as such and the list read again; a stale confirmation closes its form; a later good read takes away the unreadable line", async (t) => {
  const p = await peoplePage(t, {
    view: viewOf([ownEntry(), clientEntry({})]),
    answers: { "/v1/runner/consent": [
      { status: 500, body: { error: "The client list may not have been written (EIO): look at the list again.", code: "RUNNER_CLIENTS_UNWRITTEN" } },
      { status: 409, body: { error: "This consent changed since it was shown: look at it again before recording.", code: "RUNNER_CONSENT_CHANGED" } },
      { status: 200, body: { caseId: CASE_A, changed: false } }
    ] }
  });
  const reads = () => p.fetched.filter((entry) => entry.url === "/v1/runner/people").length;
  const record = async () => {
    p.button(1, "Record consent").click();
    for (const tick of p.document.querySelectorAll("#runner-consent-questions input")) tick.checked = true;
    p.document.querySelector("#runner-consent-record").click();
    await p.settle();
  };
  const first = reads();
  await record();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "The client list may not have been written (EIO): look at the list again. The list shows what is recorded now.");
  assert.equal(reads(), first + 1);
  await record();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Not recorded: This consent changed since it was shown: look at it again before recording.");
  assert.equal(p.document.querySelector("#runner-consent-form").hidden, true);
  await record();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Nothing changed: it was recorded already.");
  const view = p.page.view;
  p.page.view = null;
  await vm.runInContext("loadRunnerPeople()", p.context);
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "The people can't be read right now.");
  p.page.view = view;
  await vm.runInContext("loadRunnerPeople()", p.context);
  assert.equal(p.document.querySelector("#runner-people-status").hidden, true);
});

test("Add a client sends the label in a JSON body alone and clears the field; the page keeps no label in its storage or its address", async (t) => {
  const p = await peoplePage(t, { view: viewOf([ownEntry()]), launcher: "off", answers: { "/v1/runner/people/add": [{ status: 409, body: { error: "Another client already has that label; choose another.", code: "RUNNER_CLIENT_LABEL_TAKEN" } }, { status: 200, body: { added: true, number: 1, ready: false } }] } });
  const field = p.document.querySelector("#runner-add-client-label");
  assert.equal(field.hasAttribute("name"), false, "a field without a name can't go into a form's address");
  p.document.querySelector("#runner-add-client-button").click();
  await p.settle();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Type the label first.");
  field.value = LABEL;
  p.document.querySelector("#runner-add-client-button").click();
  await p.settle();
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Not added: Another client already has that label; choose another.");
  assert.equal(field.value, LABEL, "kept to be changed");
  p.page.view = viewOf([ownEntry(), clientEntry({}, { ready: false })]);
  p.document.querySelector("#runner-add-client-button").click();
  await p.settle();
  assert.equal(field.value, "");
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Added client 1. Ready after a restart. Start the runner again.");
  const adds = p.fetched.filter((entry) => entry.url === "/v1/runner/people/add");
  assert.deepEqual(adds.map((entry) => [entry.method, JSON.parse(entry.body)]), [["POST", { label: LABEL }], ["POST", { label: LABEL }]]);
  assert.equal(p.fetched.every((entry) => !entry.url.includes(PLANTED)), true, "no label in an address");
  assert.equal(p.stored().includes(PLANTED), false, "no label in the page's storage or address");
  assert.equal(p.changes(), 1);
});

const previewRoute = "/v1/runner/journal/preview";
const previewStatusRoute = "/v1/runner/journal/preview/status";
const cancelRoute = "/v1/runner/journal/cancel";
const keyRoute = "/v1/runner/journal/copy-key";
const stampConsent = (words) => ({ confirmed_at: T0, withdrawn_at: null, words });
const inventedText = Buffer.from("﻿Quillabrandt prologue.\n\nDate: March 20, 2020\n\nFirst invented line.\n\n## 3/4/2020\n\nSecond invented line.\n\nMonday\n\nThird invented line.");
async function upload(base, caseId, kind, bytes, extra = {}, requestOptions = {}) {
  let epoch;
  if (!Object.hasOwn(extra, "x-runner-epoch")) {
    try { epoch = (await journalEpochsByBase.get(base)?.caseEpoch(caseId))?.epoch; }
    catch (error) { if (error.code !== "RUNNER_JOURNAL_CASE_DELETING") throw error; }
  }
  return request(`${base}${previewRoute}`, {
    method: "POST", headers: { "content-type": "application/octet-stream", "x-runner-case": caseId,
      "x-runner-journal-kind": kind, origin: base, ...(epoch ? { "x-runner-epoch": epoch } : {}), ...extra },
    body: bytes, ...requestOptions
  });
}
async function setWords(home, ...words) {
  const list = await readRunnerClients(home);
  list.clients.forEach((person, index) => { person.journal.consent = words[index] ?? null; });
  await writeRunnerClients(home, list);
}

async function commandConsent(home, action) {
  // Run the terminal command in a separate process with its prompt answered by the fixture.
  const script = new URL("../scripts/runner-trial-start.mjs", import.meta.url);
  const child = fork(home, [action], { stdio: ["ignore", "ignore", "inherit", "ipc"],
    execArgv: ["--input-type=module", "--eval", `import { parseArguments, runListCommand } from ${JSON.stringify(script.href)};
      const [, home, action] = process.argv;
      const lines = [];
      await runListCommand(parseArguments(["--dir", home, "--journal-consent", action]), home, { ask: async () => "1", say: (line) => lines.push(line) });
      process.send(lines.join("\\n"));`] });
  let output = "";
  child.on("message", (message) => { output = message; });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.match(output, action === "withdraw" ? /client 1 withdrew their journal consent/u : /client 1's journal consent, in these words/u);
}

async function publishFixture(t, trial, caseId, pages, change) {
  const grant = journalStepGrant(caseId, "copy");
  const providers = await loadDevelopmentPrivateCaseProviders(trial.prepared.credentialsPath);
  t.after(() => providers.close());
  const service = createPrivateCaseAccessService({ rootDir: providers.rootDir, authorizationProvider: {
    async authorize(input) {
      const authorization = await grant.authorizationProvider.authorize(input);
      return { ...authorization, purposes: [...authorization.purposes, "export"] };
    }
  }, keyProvider: providers.keyProvider, allowDevelopmentFileProvider: true });
  const corpusId = "synthetic-original";
  await service.createJournalCorpus(caseId, { corpusId, manifestObjectId: "staging" }, grant.authContext);
  const built = await service.withJournalCorpus(caseId, corpusId, { requiredScope: "case:write", requiredPurpose: "archive" },
    ({ corpusStore }) => persistInventedJournal({ corpusStore, caseId, corpusId, pages, change }), grant.authContext);
  await service.publishJournalGeneration(caseId, { corpusId, generation: built.generation, manifestObjectId: built.persisted.manifest_object_id }, grant.authContext);
  return { service, corpusId, grant };
}

async function sealedExporter(t, trial, caseId, pages, change) {
  const { service, corpusId, grant } = await publishFixture(t, trial, caseId, pages, change);
  return async (publicKey) => Buffer.from(JSON.stringify(await exportJournalCopy({
    caseAccessService: service, caseId, corpusId, authContext: grant.authContext, recipientPublicKey: publicKey
  })));
}

test("Add more matches an unchanged entry cut inside a word across stored reading pages", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const original = Buffer.from(`January 1, 2020\n\n${"pé".repeat(2_000)}.\n\n`);
  const { readings } = await inventoryJournalUpload(await parseSourceFile({ inputBytes: original, format: "text" }));
  const pages = readings.month_first;
  assert.ok(pages.length > 1);
  assert.match(pages[0].text, /[pé]$/u);
  assert.match(pages[1].text, /^[pé]/u);
  const { corpusId } = await publishFixture(t, s, caseId, pages.map((page) => ({
    text: page.text, joins_previous: page.joins_previous, page_number: page.pageNumber,
    representation_id: `invented:reading:${page.pageNumber}`
  })));
  const list = await readRunnerClients(s.home);
  list.clients[0].journal.corpus_id = corpusId;
  await writeRunnerClients(s.home, list);
  const added = "January 2, 2020\n\nNew invented entry.";
  const updated = await upload(s.base, caseId, "text", Buffer.from(original + added));
  assert.equal(updated.status, 200);
  const result = await updated.json();
  for (const order of ["month_first", "day_first"]) {
    assert.deepEqual(result.dateOrders[order].addMore, { existingEntries: 1, newEntries: 1, earlyEntries: 0 });
    assert.equal(result.dateOrders[order].reading.pages, 1);
  }
  assert.deepEqual((await post(s.base, cancelRoute, { caseId, previewId: result.previewId })).json, { cancelled: true });
});

async function sealedFor(t, trial, caseId, paragraphs) {
  const { json, status } = await post(trial.base, keyRoute, { caseId });
  assert.equal(status, 200);
  const exported = await sealedExporter(t, trial, trial.ownCase, inventedPages(paragraphs));
  return exported(json.publicKey);
}

test("sealed server preflight uses guarded parser IPC and withdrawal reaps it without reserving the copy", { timeout: 15_000 }, async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const invented = "Synthetic preflight words on the paper ship.";
  const bytes = await sealedFor(t, s, caseId, [invented]);
  const lockPath = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const entering = Promise.withResolvers();
  const start = childProcess.fork.bind(childProcess);
  const parser = t.mock.method(childProcess, "fork", (...args) => {
    const child = start(...args);
    if (!args[0].endsWith("/parser-child.mjs")) return child;
    const send = child.send.bind(child);
    child.send = (message, ...options) => {
      if (message.format !== "sealed_copy_preflight") return send(message, ...options);
      // Hold this actual parser before its work completes, independently of machine speed.
      entering.resolve({ child, guarded: fsSync.existsSync(lockPath), hadPlaintext: message.inputBytes.includes(Buffer.from(invented)), options: args[2] });
      return true;
    };
    return child;
  });
  syncBuiltinESMExports();
  try {
    const pending = upload(s.base, caseId, "sealed", bytes);
    const preflight = await Promise.race([entering.promise, pending.then(() => null)]);
    assert.ok(preflight, "the HTTP upload used the real preflight process");
    assert.equal(preflight.guarded, true);
    assert.equal(preflight.hadPlaintext, true);
    assert.ok(preflight.options.execArgv.includes("--permission"));
    assert.ok(preflight.options.execArgv.every((arg) => !arg.includes(s.home) && !arg.startsWith("--allow-fs-write")));
    await commandConsent(s.home, "withdraw");
    const refused = await pending;
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).code, "RUNNER_JOURNAL_CONSENT");
    assert.ok(preflight.child.exitCode !== null || preflight.child.signalCode !== null, "the registry reaped the refused preflight");
    const { journal } = (await readRunnerClients(s.home)).clients[0];
    assert.equal(journal.source_sha256, undefined);
    assert.equal(journal.corpus_id, null);
  } finally {
    parser.mock.restore();
    syncBuiltinESMExports();
  }
});

test("sealed server preflight rejects a graph build conflict before changing the existing receipt or reserving its source", { timeout: 15_000 }, async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = await sealedFor(t, s, caseId, ["Synthetic graph conflict."]);
  const folder = clientJournalFolder(s.home, caseId);
  const key = JSON.parse(await fs.readFile(path.join(folder, "copy-key.json"), "utf8"));
  const bundle = openJournalCopy(JSON.parse(bytes), { publicKey: key.public_key, privateKey: key.private_key });
  const seal = () => {
    bundle.content_sha256 = createHash("sha256").update(JSON.stringify({ graph: bundle.graph, source_representations: bundle.source_representations,
      extra_indexes: bundle.extra_indexes, index_representations: bundle.index_representations })).digest("hex");
    return Buffer.from(JSON.stringify(sealJournalCopy(bundle, key.public_key)));
  };
  // The bundle shape permits this index but the graph's own builder reserves its name.
  bundle.extra_indexes.record_lookup = [];
  const receipt = path.join(folder, COLD_TEST_RECEIPT_FILE);
  await fs.writeFile(receipt, "invented previous receipt\n", { mode: 0o600 });
  const refused = await upload(s.base, caseId, "sealed", seal());
  assert.equal(refused.status, 409);
  const previousReceipt = await fs.readFile(receipt, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  assert.equal(previousReceipt, "invented previous receipt\n", "preflight preserved the current receipt");
  assert.equal((await refused.json()).error, "The journal in this sealed copy couldn't be built. Export a new copy.");
  const { journal } = (await readRunnerClients(s.home)).clients[0];
  assert.equal(journal.source_sha256, undefined);
  assert.equal(journal.corpus_id, null);

  delete bundle.extra_indexes.record_lookup;
  bundle.extra_indexes.synthetic_extra = [["entry", ["p".repeat(70 * 1024)]]];
  const accepted = await upload(s.base, caseId, "sealed", seal());
  assert.equal(accepted.status, 200, "the real encrypted build uses the larger shard size chosen during preflight");
  assert.match((await readRunnerClients(s.home)).clients[0].journal.corpus_id, /^journal-copy-[a-f0-9]{32}$/u);
});

for (const via of ["page", "terminal"]) {
  test(`a draft owner's consent or server-copy reservation cannot affect a client's ${via} import`, async (t) => {
    const s = await trialServer(t, { labels: [LABEL] });
    const [caseId] = s.clientCases;
    await setWords(s.home, stampConsent(2));
    const bytes = await sealedFor(t, s, caseId, ["Invented passage for the client import."]);
    const sourceDigest = journalCopySourceDigest({ source: { case_id: s.ownCase } });
    const clientList = await readRunnerClients(s.home);
    const draftList = { ...clientList, own_journal: { case_id: s.ownCase, corpus_id: "draft-stage-three-copy",
      consent: stampConsent(2), source_sha256: sourceDigest } };
    const file = path.join(s.home, "clients.json");
    await fs.writeFile(file, JSON.stringify(draftList), { mode: 0o600 });
    const listing = await people(s.base);
    assert.equal(listing.status, 200, via);
    const owner = listing.json.people.find(({ caseId }) => caseId === s.ownCase);
    assert.equal(owner.journal, null, via);
    assert.equal(Object.hasOwn(owner, "revision"), false, via);
    if (via === "page") {
      const response = await upload(s.base, caseId, "sealed", bytes);
      assert.equal(response.status, 200, JSON.stringify(await response.json()));
    } else {
      const outside = await tempDir(t, "runner-sealed-owner-residue");
      const sealedPath = path.join(outside, "copy.sealed.json");
      await fs.writeFile(sealedPath, bytes, { mode: 0o600 });
      await importClientJournal({ home: s.home, number: 1, sealedPath });
    }
    const stored = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(stored.own_journal, null, via);
    assert.equal(stored.clients[0].journal.source_sha256, sourceDigest, via);
    assert.match(stored.clients[0].journal.corpus_id, /^journal-copy-/u, via);
  });
}

test("the preview byte route is owner-only, octet-stream only, case- and consent-gated before reading, and caps both declared and streamed bodies", async (t) => {
  const s = await trialServer(t);
  const [a, b] = s.clientCases;
  await setWords(s.home, stampConsent(2), stampConsent(1));
  for (const headers of [{ authorization: "Bearer madeup" }, { origin: "http://elsewhere.invalid" }, { origin: undefined }, { host: "elsewhere.invalid" }]) {
    assert.equal((await upload(s.base, a, "text", inventedText, headers)).status, 403);
  }
  for (const type of ["application/json", "application/octet-stream; charset=utf-8", "multipart/form-data"]) {
    assert.equal((await upload(s.base, a, "text", inventedText, { "content-type": type })).status, 415);
  }
  assert.equal((await upload(s.base, a, "text", inventedText, { "content-encoding": "gzip" })).status, 415);
  assert.equal((await upload(s.base, a, "text", inventedText, { "content-length": JOURNAL_UPLOAD_LIMIT + 1 })).status, 413);
  const chunk = Buffer.alloc(JOURNAL_UPLOAD_LIMIT / 2);
  assert.equal((await upload(s.base, a, "text", [chunk, chunk, Buffer.from("x")])).status, 413);
  assert.equal((await (await upload(s.base, CASE_A, "text", inventedText)).json()).code, "RUNNER_CASE_UNKNOWN");
  await addClient({ home: s.home, label: "Synthetic pending" });
  const added = (await readRunnerClients(s.home)).clients.at(-1);
  await setWords(s.home, stampConsent(2), stampConsent(1), stampConsent(2));
  assert.equal((await (await upload(s.base, added.case_id, "text", inventedText)).json()).code, "RUNNER_JOURNAL_NOT_READY");
  let reads = 0;
  const observeBody = { onBodyRead: () => { reads += 1; } };
  assert.equal((await (await upload(s.base, b, "text", inventedText, {}, observeBody)).json()).code, "RUNNER_JOURNAL_CONSENT_WORDS");
  await setWords(s.home, stampConsent(2), { ...stampConsent(2), withdrawn_at: T0 });
  assert.equal((await (await upload(s.base, b, "sealed", inventedText, {}, observeBody)).json()).code, "RUNNER_JOURNAL_CONSENT");
  assert.equal(reads, 0, "refusals leave both upload bodies unread");
  const offConfig = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: false });
  const off = localServer(t, createInnerSignalServer({ config: offConfig, providers: createProviders(offConfig) }));
  assert.equal((await upload(off, a, "text", inventedText)).status, 404);
  assert.equal((await post(off, cancelRoute, { caseId: a, previewId: "d".repeat(64) })).status, 404);
  assert.equal((await post(off, keyRoute, { caseId: a })).status, 404);
});

test("mismatched kinds and unsupported uploads are refused without a preview or journal text in the response", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const nonWordZip = createStoredZip([{ name: "invented.txt", data: inventedText }]);
  for (const [kind, bytes, code, words] of [
    ["zip", nonWordZip, "RUNNER_JOURNAL_KIND", /Choose a PDF/u],
    ["text", Buffer.from("%PDF-1.4 " + PLANTED), "RUNNER_JOURNAL_MISMATCH", /don't match/u],
    ["pdf", inventedText, "RUNNER_JOURNAL_MISMATCH", /don't match/u],
    ["text", nonWordZip, "RUNNER_JOURNAL_MISMATCH", /don't match/u],
    ["text", Buffer.from(`Invented ${PLANTED} café`, "latin1"), "RUNNER_JOURNAL_FILE_INVALID", /UTF-8/u],
    ["docx", nonWordZip, "RUNNER_JOURNAL_FILE_INVALID", /aren't a Word/u],
    ["text", Buffer.from("   "), "RUNNER_JOURNAL_FILE_INVALID", /no passages/u],
    ["text", Buffer.from(JSON.stringify({ schema_version: 1, kind: "runner_journal_copy_sealed" })), "RUNNER_JOURNAL_MISMATCH", /don't match/u]
  ]) {
    const response = await upload(s.base, caseId, kind, bytes);
    assert.equal(response.status, 400, kind);
    const problem = await response.json();
    assert.equal(problem.code, code, kind);
    assert.match(problem.error, words);
    assert.doesNotMatch(JSON.stringify(problem), new RegExp(PLANTED, "u"));
    assert.equal(problem.previewId, undefined);
  }
});

test("sealed JSON with an escaped kind is sealed-only with or without a UTF-8 BOM", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = await sealedFor(t, s, caseId, ["Invented journal for the format check."]);
  const escaped = bytes.toString().replace('"kind":"runner_journal_copy_sealed"', '"kin\\u0064":"runner_journal_copy_seale\\u0064"');
  assert.notEqual(escaped, bytes.toString());
  for (const bom of ["", "\uFEFF"]) {
    const refused = await upload(s.base, caseId, "text", Buffer.from(bom + escaped));
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).code, "RUNNER_JOURNAL_MISMATCH");
  }
  for (const bom of ["", "\uFEFF"]) {
    const imported = await upload(s.base, caseId, "sealed", Buffer.from(bom + escaped));
    assert.equal(imported.status, 200, await imported.clone().text());
    assert.equal((await imported.json()).kind, "sealed");
  }
});

test("the text route does not decode or parse a large JSON journal on the server thread", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = Buffer.from(`{"entry":{"kind":"runner_journal_copy_sealed","text":"${PLANTED}${"a".repeat(8 * 1024 * 1024)}"}}`);
  const largeOperations = [];
  const decode = TextDecoder.prototype.decode;
  const parse = JSON.parse;
  const decoder = t.mock.method(TextDecoder.prototype, "decode", function (input, ...args) {
    if (input?.byteLength > 1024) largeOperations.push("decode");
    return decode.call(this, input, ...args);
  });
  const parser = t.mock.method(JSON, "parse", (text, ...args) => {
    if (typeof text === "string" && text.length > 1024) largeOperations.push("parse");
    return parse(text, ...args);
  });
  let response;
  const started = performance.now();
  try { response = await upload(s.base, caseId, "text", bytes); }
  finally { decoder.mock.restore(); parser.mock.restore(); }
  assert.deepEqual(largeOperations, []);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    code: "RUNNER_JOURNAL_FILE_INVALID", error: "This file would make too many quote pieces to preview."
  });
  assert.ok(performance.now() - started < 5_000, "large JSON journal refused within five seconds");
});

test("the sealed-copy sniff observes the import's own byte limit", () => {
  const header = Buffer.from('{"schema_version":1,"kind":"runner_journal_copy_sealed","ciphertext":"');
  // Model the byte count separately so testing the CLI limit needs no gigabyte allocation.
  const atSize = (length) => ({ length, subarray: header.subarray.bind(header) });
  assert.equal(hasSealedJournalCopyPrefix(atSize(MAX_SEALED_BYTES)), true);
  assert.equal(hasSealedJournalCopyPrefix(atSize(MAX_SEALED_BYTES + 1)), false);
});

test("a date-heavy preview at the import limit finishes promptly, and the route refuses excess dates or weekday entries", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const limit = JOURNAL_GRAPH_CONTRACT.source_defaults.file_max_pages;
  const dates = "2020-01-02\n".repeat(limit);
  const started = performance.now();
  const preview = await upload(s.base, caseId, "text", Buffer.from(dates));
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).dateOrders.month_first.entries, limit);
  assert.ok(performance.now() - started < 5_000, "date-heavy preview completed within five seconds");
  for (const text of [dates + "2020-01-03\n", "Monday\n".repeat(limit + 1)]) {
    const refused = await upload(s.base, caseId, "text", Buffer.from(text));
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), { code: "RUNNER_JOURNAL_FILE_INVALID", error: "This file has too many entries or date lines to preview." });
  }
});

test("Cancel interrupts yearless date ordering in a date-heavy PDF preview", { timeout: 10_000 }, async (t) => {
  const text = "January 1, 1900\n" + "December 31\nJanuary 1\n".repeat(200);
  const pages = Array.from({ length: 30 }, () => ({ disposition: "review_required", image_inventory: [] }));
  const representations = pages.map((_page, index) => ({ representation_id: `invented:pdf:${index}`, text }));
  const parsed = { source: { format: "pdf", byte_length: 1 }, pages, representations };
  const s = await trialServer(t, { parseFile: async () => parsed });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const uploadId = randomUUID();
  const cancelled = Promise.withResolvers();
  let sections = 0;
  let done = false;
  const findLastIndex = Array.prototype.findLastIndex;
  Array.prototype.findLastIndex = function (predicate) {
    if (this.length === 401 && this[1]?.yearless && ++sections === 1) {
      setImmediate(async () => {
        try {
          assert.equal(done, false, "Cancel is handled during date ordering");
          assert.equal(sections, 1, "date ordering yields inside the first section");
          cancelled.resolve(await post(s.base, cancelRoute, { caseId, uploadId }));
        } catch (error) { cancelled.reject(error); }
      });
    }
    return findLastIndex.call(this, predicate);
  };
  try {
    const pending = upload(s.base, caseId, "pdf", Buffer.from("%PDF-invented"), { "x-runner-journal-upload": uploadId })
      .finally(() => { done = true; });
    const [preview, cancel] = await Promise.all([pending, cancelled.promise]);
    assert.deepEqual([cancel.status, cancel.json], [200, { stopping: true }]);
    assert.deepEqual([preview.status, (await preview.json()).code], [409, "RUNNER_JOURNAL_UPLOAD_CANCELLED"]);
  } finally { Array.prototype.findLastIndex = findLastIndex; }
  assert.equal(sections, 1, "the stop check skips later date sections");
});

test("a file with many short undated paragraphs is refused before quote segmentation", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const text = "X\n\n".repeat(JOURNAL_GRAPH_CONTRACT.source_defaults.file_max_pages * 5);
  const refused = await upload(s.base, caseId, "text", Buffer.from(text));
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), {
    code: "RUNNER_JOURNAL_FILE_INVALID", error: "This file has too many paragraphs to preview."
  });
});

test("the quote-piece preflight refuses a single undated paragraph too wide to bound", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const refused = await upload(s.base, caseId, "text", Buffer.from("x".repeat(3_600_000)));
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), {
    code: "RUNNER_JOURNAL_FILE_INVALID", error: "This file would make too many quote pieces to preview."
  });
});

for (const [mode, loseResponse] of [
  ["response close", (_req, res) => res.emit("close")],
  ["response error", (_req, res) => {
    res.once("error", () => {});
    res.emit("error", new Error("Synthetic write error"));
  }],
  ["unfinished request close", (req) => { req.complete = false; req.emit("close"); }],
  ["synchronous write failure", () => { throw new Error("Synthetic write failure"); }]
]) {
  test(`a completed preview is dropped when its ID is lost to ${mode}`, async (t) => {
    const s = await trialServer(t);
    const [caseId] = s.clientCases;
    await setWords(s.home, stampConsent(2));
    const steps = s.trial.journalSteps;
    let previewId;
    await assert.rejects(upload(s.base, caseId, "text", inventedText, {}, {
      beforeResponseEnd(req, res, text) {
        previewId = JSON.parse(text).previewId;
        if (mode === "synchronous write failure") loseResponse(req, res);
        else setImmediate(() => {
          loseResponse(req, res);
          res.destroy();
        });
        return false;
      }
    }), /Synthetic response loss/u);
    assert.ok(previewId);
    await assert.rejects(steps.previewStatus({ caseId, previewId }), { code: "RUNNER_JOURNAL_PREVIEW_GONE" });
    assert.equal((await upload(s.base, caseId, "text", inventedText)).status, 200);
  });
}

test("a BOM-prefixed text preview writes no journal material, shows only counts, dates and opaque id and picks the ordered dates", async (t) => {
  const s = await trialServer(t);
  const [a] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const overridden = [];
  const fsDefault = fsSync.default;
  const attempts = [];
  const lockPath = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const forbid = (object, name) => {
    if (!Object.hasOwn(object, name)) return;
    const previous = object[name];
    overridden.push(() => { object[name] = previous; });
    object[name] = (...args) => {
      if (object === fsPromises && args[0] === lockPath) {
        if (name === "rm") return previous(...args);
        if (name === "open" && args[1] === "wx") return previous(...args).then((handle) => {
          const write = handle.writeFile.bind(handle);
          handle.writeFile = (data, ...options) => {
            assert.match(data, /^\d+ [\da-f-]{36}\n$/u, "the temporary lock contains only coordination metadata");
            return write(data, ...options);
          };
          return handle;
        });
      }
      if (/^open/u.test(name) && (args[1] === undefined || args[1] === "r" ||
        (typeof args[1] === "number" && !(args[1] & (fsSync.constants.O_WRONLY | fsSync.constants.O_RDWR | fsSync.constants.O_CREAT | fsSync.constants.O_TRUNC))))) {
        return previous(...args);
      }
      attempts.push(name);
      throw new Error("Preview attempted a write");
    };
  };
  for (const name of ["appendFile", "chmod", "chown", "copyFile", "cp", "createWriteStream", "fchmod", "fchown", "fdatasync",
    "fsync", "ftruncate", "futimes", "lchmod", "lchown", "link", "lutimes", "mkdir", "mkdtemp", "mkdtempDisposable", "open",
    "rename", "rm", "rmdir", "symlink", "truncate", "unlink", "utimes", "writeFile", "write", "writev"]) {
    forbid(fsDefault, name);
    forbid(fsDefault, `${name}Sync`);
    forbid(fsPromises, name);
  }
  const consoleLines = [];
  let result, response;
  t.mock.method(console, "error", (...args) => consoleLines.push(args));
  t.mock.method(console, "warn", (...args) => consoleLines.push(args));
  t.mock.method(console, "log", (...args) => consoleLines.push(args));
  try {
    syncBuiltinESMExports();
    response = await upload(s.base, a, "text", inventedText);
    result = await response.json();
  } finally {
    overridden.reverse().forEach((restore) => restore());
    syncBuiltinESMExports();
    t.mock.restoreAll();
  }
  assert.deepEqual(attempts, []);
  await assert.rejects(fs.stat(lockPath), { code: "ENOENT" });
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(result).sort(), ["bytes", "dateOrders", "kind", "pdf", "preferred", "previewId"]);
  assert.equal(result.preferred, "day_first");
  const { day_first: day, month_first: month } = result.dateOrders;
  assert.deepEqual([day.firstDate, day.lastDate, day.entries, day.undatedEntries, day.writingDays, day.ambiguousDates, day.outOfOrder, month.outOfOrder],
    ["2020-03-20", "2020-04-03", 4, 2, 2, 1, 0, 1]);
  assert.deepEqual(day.reading, { pages: 2, unreadablePages: 0, heldBackPages: 0, calls: 3, minimumSeconds: 90, maximumSeconds: 270 });
  assert.match(result.previewId, /^[0-9a-f]{64}$/u);
  assert.deepEqual(await s.trial.journalSteps.previewStatus({ caseId: a, previewId: result.previewId }), { active: true });
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, null);
  await s.trial.flushLogs();
  assert.doesNotMatch(JSON.stringify([result, consoleLines, await fs.readdir(s.home, { recursive: true })]), new RegExp(PLANTED, "u"));
});

test("Add journal refuses an earlier epoch before reading a request body", async (t) => {
  const trial = await trialServer(t);
  const [caseId] = trial.clientCases;
  await setWords(trial.home, stampConsent(2));
  const fromPeople = async () => (await people(trial.base)).json.people.find((person) => person.caseId === caseId);
  const before = await fromPeople();
  assert.equal((await post(trial.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: ["journal"] })).status, 200);
  const withdrawn = await fromPeople();
  assert.equal((await post(trial.base, "/v1/runner/consent", { caseId, action: "confirm", parts: ["journal"], words: 2, revision: withdrawn.revision })).status, 200);
  assert.notEqual((await fromPeople()).epoch, before.epoch);
  let reads = 0;
  const stale = await upload(trial.base, caseId, "text", inventedText, { "x-runner-epoch": before.epoch }, { onBodyRead() { reads += 1; } });
  assert.equal(reads, 0, "a stale upload leaves the request body unread");
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { code: "RUNNER_CASE_EPOCH_CHANGED", error: "This conversation changed: reload." });
  const valid = await upload(trial.base, caseId, "text", inventedText);
  assert.equal(valid.status, 200, "the confirmed epoch can preview");
  assert.equal(valid.headers.get("x-runner-epoch"), (await fromPeople()).epoch);
});

test("preview slot and HTTP response publication hold the withdrawal lock", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const steps = s.trial.journalSteps;
  const lockPath = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const response = await upload(s.base, caseId, "text", inventedText, {}, {
    beforeResponseEnd(_req, _res, text) {
      const { previewId } = JSON.parse(text);
      assert.ok(previewId);
      assert.match(fsSync.readFileSync(lockPath, "utf8"), /^\d+ [\da-f-]{36}\n$/u);
    }
  });
  assert.equal(response.status, 200);
  const { previewId } = await response.json();
  assert.deepEqual(await steps.previewStatus({ caseId, previewId }), { active: true });
});

test("slot installation holds the consent lock and a withdrawal as it releases stops the upload", { timeout: 15_000 }, async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  const steps = s.trial.journalSteps;
  await setWords(s.home, stampConsent(2));
  const lockPath = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const remove = fs.rm.bind(fs);
  let installed = false;
  let installedUnderLock = false;
  let changed = false;
  let closed = false;
  let read = false;
  const watching = t.mock.method(fsSync.default, "watch", () => {
    installed = true;
    installedUnderLock = fsSync.existsSync(lockPath);
    return { close() { closed = true; }, on() {} };
  });
  syncBuiltinESMExports();
  const lock = t.mock.method(fs, "rm", async (file, ...options) => {
    await remove(file, ...options);
    if (file !== lockPath || !installed || changed) return;
    changed = true;
    await commandConsent(s.home, "withdraw");
    await commandConsent(s.home, "confirm");
  });
  try {
    const outcome = await steps.preview({ caseId, kind: "text", readBytes: async () => {
      read = true;
      return inventedText;
    } }).catch((error) => error);
    assert.equal(installedUnderLock, true, "the initial slot and watcher are installed before releasing the consent lock");
    assert.equal(changed, true);
    assert.equal(outcome.code, "RUNNER_JOURNAL_CONSENT");
    assert.equal(read, false, "a stale slot never reads the body");
    assert.equal(closed, true);
  } finally {
    lock.mock.restore();
    watching.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await upload(s.base, caseId, "text", inventedText)).status, 200, "fresh consent can admit another upload");
});

test("a ready preview is cancelled immediately while the case queue is held", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let paused = false;
  let cleanedUp = false;
  const watcher = t.mock.method(fsSync.default, "watch", () => ({ close() { cleanedUp = true; }, on() {} }));
  syncBuiltinESMExports();
  const steps = createRunnerJournalSteps({ trialDir: s.home, grantedCaseIds: [caseId], async inCaseQueue(_id, operation) {
    if (paused) {
      entered.resolve();
      await release.promise;
    }
    return operation();
  } });
  let queued, cancellation;
  try {
    const { previewId } = await steps.preview({ caseId, kind: "text", readBytes: async () => inventedText });
    paused = true;
    queued = steps.inQueue(steps.admit(caseId), () => {});
    await entered.promise;
    cancellation = steps.cancel({ caseId, previewId });
    assert.equal(cleanedUp, false, "watcher cleanup does not block invalidating the slot");
    await assert.rejects(steps.previewStatus({ caseId, previewId }), { code: "RUNNER_JOURNAL_PREVIEW_GONE" });
    assert.deepEqual(await cancellation, { cancelled: true });
    assert.equal(cleanedUp, true);
  } finally {
    release.resolve();
    await Promise.allSettled([queued, cancellation]);
    await steps.shutdown();
    watcher.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const withdraw of [false, true]) {
  test(`production parser IPC ${withdraw ? "sends no bytes after withdrawal before handoff" : "starts sending bytes while holding the consent lock"}`, { timeout: 15_000 }, async (t) => {
    const s = await trialServer(t);
    const [caseId] = s.clientCases;
    await setWords(s.home, stampConsent(2));
    const lockPath = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
    const start = childProcess.fork.bind(childProcess);
    const open = fs.open.bind(fs);
    let worker;
    let changed = false;
    const sends = [];
    const parser = t.mock.method(childProcess, "fork", (...args) => {
      const child = start(...args);
      if (path.basename(args[0]) !== "parser-child.mjs") return child;
      worker = child;
      const send = child.send.bind(child);
      child.send = (message, ...options) => {
        sends.push({ held: fsSync.existsSync(lockPath), bytes: message.inputBytes?.byteLength });
        return send(message, ...options);
      };
      return child;
    });
    syncBuiltinESMExports();
    const lock = t.mock.method(fs, "open", async (file, ...options) => {
      if (withdraw && worker && file === lockPath && !changed) {
        changed = true;
        await commandConsent(s.home, "withdraw");
        await commandConsent(s.home, "confirm");
      }
      return open(file, ...options);
    });
    try {
      const response = await upload(s.base, caseId, "text", inventedText);
      assert.ok(worker, "ran the actual sandboxed parser");
      if (withdraw) {
        assert.equal(changed, true);
        assert.deepEqual(sends, [], "the child received no journal bytes after the ticket went stale");
        assert.equal(response.status, 409);
        assert.equal((await response.json()).code, "RUNNER_JOURNAL_CONSENT");
      } else {
        assert.equal(response.status, 200);
        assert.deepEqual(sends, [{ held: true, bytes: inventedText.length }]);
      }
      assert.ok(worker.exitCode !== null || worker.signalCode !== null, "the parser was reaped before the upload finished");
    } finally {
      lock.mock.restore();
      parser.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("a file preview queued for publication cannot use consent confirmed while it waits", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const reachedPublication = Promise.withResolvers();
  const release = Promise.withResolvers();
  let queued = 0;
  let published = false;
  let watcherClosed = false;
  const watcher = t.mock.method(fsSync.default, "watch", () => ({ close() { watcherClosed = true; }, on() {} }));
  syncBuiltinESMExports();
  const steps = createRunnerJournalSteps({ trialDir: s.home, grantedCaseIds: [caseId],
    async inCaseQueue(_id, operation) {
      if (++queued === 2) {
        reachedPublication.resolve();
        await release.promise;
      }
      return operation();
    }
  });
  try {
    const pending = steps.preview({ caseId, kind: "text", readBytes: async () => inventedText,
      publish: () => { published = true; } });
    const rejected = assert.rejects(pending, { code: "RUNNER_JOURNAL_CONSENT" });
    await Promise.race([reachedPublication.promise, pending]);
    await commandConsent(s.home, "withdraw");
    await commandConsent(s.home, "confirm");
    assert.equal(watcherClosed, false, "the simulated watcher did not see the consent changes");
    release.resolve();
    await rejected;
    assert.equal(published, false);
    assert.equal(watcherClosed, true);
  } finally {
    release.resolve();
    await steps.shutdown();
    watcher.mock.restore();
    syncBuiltinESMExports();
  }
});

test("preview status uses the original consent after a terminal withdrawal and reconfirmation even when the file watcher misses both", async (t) => {
  const s = await trialServer(t);
  const [caseId, other] = s.clientCases;
  await setWords(s.home, stampConsent(2), stampConsent(2));
  let watcherClosed = false;
  const silentWatch = t.mock.method(fsSync.default, "watch", () => ({ close() { watcherClosed = true; }, on() {} }));
  syncBuiltinESMExports();
  try {
    const response = await upload(s.base, caseId, "text", inventedText);
    assert.equal(response.status, 200);
    const { previewId } = await response.json();
    assert.deepEqual((await post(s.base, previewStatusRoute, { caseId, previewId })).json, { active: true });
    assert.equal((await post(s.base, previewStatusRoute, { caseId: other, previewId })).status, 404);
    assert.equal((await post(s.base, previewStatusRoute, { caseId, previewId }, { authorization: "Bearer test" })).status, 403);
    assert.equal((await post(s.base, previewStatusRoute, { caseId, previewId }, { origin: "https://example.invalid" })).status, 403);
    await commandConsent(s.home, "withdraw");
    await commandConsent(s.home, "confirm");
    assert.equal(watcherClosed, false, "the watcher did not clear the preview");
    assert.equal("getPreview" in s.trial.journalSteps, false, "there is no raw preview-reading API");
    const stale = await post(s.base, previewStatusRoute, { caseId, previewId });
    assert.equal(stale.status, 404);
    assert.equal(stale.json.code, "RUNNER_JOURNAL_PREVIEW_GONE");
    assert.equal(watcherClosed, true, "status invalidation dropped the preview");
  } finally {
    silentWatch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("shutdown lets a ready preview's withdrawal recheck release its folder lock", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const steps = s.trial.journalSteps;
  const lockPath = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const listPath = path.join(s.home, "clients.json");
  let changed;
  const watch = t.mock.method(fsSync.default, "watch", (_directory, _options, change) => {
    changed = change;
    return { close() {}, on() {} };
  });
  syncBuiltinESMExports();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let openMock;
  try {
    assert.equal((await upload(s.base, caseId, "text", inventedText)).status, 200);
    const open = fsPromises.open.bind(fsPromises);
    openMock = t.mock.method(fsPromises, "open", async (file, ...args) => {
      if (file === listPath) {
        entered.resolve();
        await release.promise;
      }
      return open(file, ...args);
    });
    syncBuiltinESMExports();
    changed("rename", "clients.json");
    await entered.promise;
    let settled = false;
    const closing = steps.shutdown().then(() => { settled = true; });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, "shutdown must wait for the watcher to release the lock");
      await fs.stat(lockPath);
    } finally {
      release.resolve();
      await closing;
    }
    await assert.rejects(fs.stat(lockPath), { code: "ENOENT" });
  } finally {
    release.resolve();
    openMock?.mock.restore();
    watch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("previews are case-bound, replaceable, limited to three, expire at fifteen minutes, and disappear on Cancel, Delete and restart", async (t) => {
  const s = await trialServer(t, { labels: ["Synthetic one", "Synthetic two", "Synthetic three", "Synthetic four"] });
  const cases = s.clientCases;
  await setWords(s.home, ...cases.map(() => stampConsent(2)));
  let clock = Date.parse(T0);
  const signals = new Map();
  let latestSignal;
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const cleared = new Set();
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    const timer = realSetTimeout(callback, delay, ...args);
    if (delay === JOURNAL_PREVIEW_TTL_MS) timers.push({ callback, timer });
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => {
    if (timers.some((item) => item.timer === timer)) cleared.add(timer);
    realClearTimeout(timer);
  });
  const freshService = () => createRunnerJournalSteps({ trialDir: s.home, grantedCaseIds: cases, inCaseQueue: (_id, fn) => fn(),
    now: () => new Date(clock), parseFile: (input) => { latestSignal = input.signal; return parseSourceFile(input); } });
  const steps = freshService();
  const add = async (caseId) => {
    const result = await steps.preview({ caseId, kind: "text", readBytes: async () => inventedText });
    signals.set(caseId, latestSignal);
    return result;
  };
  const gone = { code: "RUNNER_JOURNAL_PREVIEW_GONE" };
  const [a, b, c, d] = cases;
  let firstSlot;
  let first;
  const set = Map.prototype.set;
  Map.prototype.set = function (key, value) {
    if (key === a && value?.controller instanceof AbortController && value.preview === null) firstSlot = value;
    return set.call(this, key, value);
  };
  try { first = await add(a); }
  finally { Map.prototype.set = set; }
  assert.equal(firstSlot.preview.previewId, first.previewId);
  assert.ok(firstSlot.preview.readings.month_first[0].text);
  const firstSignal = signals.get(a);
  await assert.rejects(steps.cancel({ caseId: b, previewId: first.previewId }), gone);
  const replaced = await add(a);
  assert.notEqual(first.previewId, replaced.previewId);
  assert.equal(firstSignal.aborted, true);
  assert.ok(cleared.has(timers[0].timer), "the replaced preview's expiry timer was cleared");
  assert.equal(firstSlot.preview, null, "the replaced slot no longer retains the reading bytes");
  await assert.rejects(steps.previewStatus({ caseId: a, previewId: first.previewId }), gone);
  const bPreview = await add(b);
  await add(c);
  await assert.rejects(add(d), { code: "RUNNER_JOURNAL_PREVIEWS_FULL" });
  await assert.rejects(freshService().previewStatus({ caseId: a, previewId: replaced.previewId }), gone);
  assert.deepEqual(await steps.cancel({ caseId: b, previewId: bPreview.previewId }), { cancelled: true });
  await assert.rejects(steps.previewStatus({ caseId: b, previewId: bPreview.previewId }), gone);
  const dPreview = await add(d);
  const release = await steps.stopForDeletion(d);
  assert.throws(() => steps.admit(d), { code: "RUNNER_JOURNAL_CASE_DELETING" });
  release();
  await assert.rejects(steps.previewStatus({ caseId: d, previewId: dPreview.previewId }), gone);
  clock += JOURNAL_PREVIEW_TTL_MS - 1;
  assert.deepEqual(await steps.previewStatus({ caseId: a, previewId: replaced.previewId }), { active: true });
  clock += 1;
  for (const { callback, timer } of timers) { clearTimeout(timer); callback(); }
  assert.equal(signals.get(a).aborted, true, "the timer drops the idle preview before any lookup");
  await assert.rejects(steps.previewStatus({ caseId: a, previewId: replaced.previewId }), gone);
  assert.ok((await add(d)).previewId);
  steps.dropPreview(d);
});

test("Delete aborts live parsing before it takes the queue, and a committed file digest excludes other people until Delete clears it", async (t) => {
  const s = await trialServer(t);
  const [a, b] = s.clientCases;
  await setWords(s.home, stampConsent(2), stampConsent(2));
  let parsing, aborted = false;
  const entered = new Promise((resolve) => { parsing = resolve; });
  const steps = createRunnerJournalSteps({ trialDir: s.home, grantedCaseIds: [a, b], inCaseQueue: (_id, fn) => fn(),
    parseFile: ({ signal }) => new Promise((_resolve, reject) => {
      parsing();
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    }) });
  const pending = steps.preview({ caseId: a, kind: "text", readBytes: async () => inventedText });
  const checking = assert.rejects(pending, { code: "RUNNER_JOURNAL_CASE_DELETED" });
  await entered;
  const release = await steps.stopForDeletion(a);
  await checking;
  assert.equal(aborted, true);
  release();
  const list = await readRunnerClients(s.home);
  const digest = createHash("sha256").update(inventedText).digest("hex");
  list.clients[0].journal.uploads = [digest];
  list.clients[0].journal.tab_consent = { confirmed_at: T0, withdrawn_at: null };
  await writeRunnerClients(s.home, list);
  for (const uploads of [digest, [digest, digest], ["fake"]]) {
    const bad = structuredClone(list);
    bad.clients[0].journal.uploads = uploads;
    assert.throws(() => validateRunnerClients(bad), { code: "RUNNER_CLIENTS_INVALID" });
  }
  assert.equal((await (await upload(s.base, b, "text", inventedText)).json()).code, "RUNNER_JOURNAL_FILE_OTHER_CASE");
  await forgetClientCopy(s.home, a);
  const current = (await readRunnerClients(s.home)).clients[0];
  assert.deepEqual(current.journal, { corpus_id: null, consent: stampConsent(2), tab_consent: { confirmed_at: T0, withdrawn_at: null } });
  assert.equal((await upload(s.base, b, "text", inventedText)).status, 200);
});

test("CLI journal withdrawal aborts a running file parser for that person", { timeout: 5_000 }, async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const entered = Promise.withResolvers();
  const steps = createRunnerJournalSteps({ trialDir: s.home, grantedCaseIds: [caseId], inCaseQueue: (_id, fn) => fn(),
    parseFile: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      entered.resolve(signal);
    }) });
  const pending = steps.preview({ caseId, kind: "text", readBytes: async () => inventedText, signal: AbortSignal.timeout(2_000) });
  const checking = assert.rejects(pending, { code: "RUNNER_JOURNAL_CONSENT" });
  const signal = await entered.promise;
  await commandConsent(s.home, "withdraw");
  await checking;
  assert.equal(signal.aborted, true);
});

test("a server copy imports under version 1 or 2, shows only the public key and counts, enforces recipient and server-case ties, and clears past tests", async (t) => {
  let entered, allow;
  const began = new Promise((resolve) => { entered = resolve; });
  const proceed = new Promise((resolve) => { allow = resolve; });
  const launcherCalls = [];
  let pauseFirstWrite = true;
  const s = await trialServer(t, { labels: ["Synthetic one", "Synthetic two", "Synthetic three"],
    launcher: { ask: async (action) => launcherCalls.push(action) },
    wrapStepAccess: (service) => ({ ...service, async createJournalCorpus(...args) {
      if (pauseFirstWrite) {
        pauseFirstWrite = false;
        entered();
        await proceed;
      }
      return service.createJournalCorpus(...args);
    } }) });
  const [a, b, c] = s.clientCases;
  await setWords(s.home, stampConsent(1), stampConsent(2), stampConsent(2));
  const keyFor = async (caseId) => {
    const reply = await post(s.base, keyRoute, { caseId });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    assert.deepEqual(Object.keys(reply.json), ["publicKey"]);
    return reply.json.publicKey;
  };
  const aKey = await keyFor(a), bKey = await keyFor(b), cKey = await keyFor(c);
  assert.equal(await keyFor(a), aKey);
  assert.equal(new Set([aKey, bKey, cKey]).size, 3);
  const keyPath = path.join(clientJournalFolder(s.home, a), "copy-key.json");
  const pair = JSON.parse(await fs.readFile(keyPath, "utf8"));
  assert.equal((await fs.stat(keyPath)).mode & 0o777, 0o600);
  assert.equal(pair.public_key, aKey);
  assert.notEqual(pair.private_key, aKey);
  const pages = inventedPages([PLANTED + " " + inventedParagraphs({ size: 1 })[0], "Synthetic restricted passage."]);
  const first = await sealedExporter(t, s, s.ownCase, pages, (node) => {
    if (node.data.quote === "Synthetic restricted passage.") node.lifecycle = "revoked";
    return node;
  });
  const second = await sealedExporter(t, s, c, pages);
  const aBytes = await first(aKey);
  assert.equal((await (await upload(s.base, b, "sealed", aBytes)).json()).code, "RUNNER_COPY_OTHER_RECIPIENT");
  assert.equal((await (await upload(s.base, a, "sealed", Buffer.from("invalid"))).json()).code, "RUNNER_COPY_INVALID");
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.source_sha256, undefined);
  for (const file of [COLD_TEST_ATTEMPT_FILE, COLD_TEST_RECEIPT_FILE]) await fs.writeFile(path.join(clientJournalFolder(s.home, a), file), "{}");
  const uploading = upload(s.base, a, "sealed", aBytes);
  await began;
  try {
    for (const action of ["restart", "stop"]) {
      const busy = await post(s.base, `/v1/runner/${action}`, { confirmed: true });
      assert.deepEqual([busy.status, busy.json.code, busy.json.running], [409, "RUNNER_BUSY", ["copy"]], action);
    }
    assert.deepEqual(launcherCalls, []);
  } finally { allow(); }
  const response = await uploading;
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.deepEqual(Object.keys(result).sort(), ["kind", "passages", "records"]);
  assert.equal(result.passages, 1);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${PLANTED}|private_key`, "u"));
  const copied = (await readRunnerClients(s.home)).clients[0].journal;
  assert.match(copied.corpus_id, /^journal-copy-/u);
  assert.ok(copied.source_sha256);
  for (const file of [COLD_TEST_ATTEMPT_FILE, COLD_TEST_RECEIPT_FILE]) await assert.rejects(fs.stat(path.join(clientJournalFolder(s.home, a), file)), { code: "ENOENT" });
  assert.equal((await (await upload(s.base, b, "sealed", await first(bKey))).json()).code, "RUNNER_COPY_SOURCE_IN_USE");
  assert.equal((await (await upload(s.base, a, "sealed", await second(aKey))).json()).code, "RUNNER_COPY_SOURCE_CHANGED");
  assert.equal((await upload(s.base, b, "sealed", await second(bKey))).status, 200);
  assert.equal((await post(s.base, "/v1/case/delete", { caseId: a, confirmation: "DELETE" })).status, 200);
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.consent.words, 1);
  await assert.rejects(fs.stat(keyPath), { code: "ENOENT" });
  assert.equal((await upload(s.base, c, "sealed", await first(cKey))).status, 200);
});

test("People uploads bytes without a filename, shows both date orders and the next-build note, and cancels by case and id", async (t) => {
  const stats = (day) => ({ entries: 3, passages: 6, undatedEntries: 1, firstDate: day, lastDate: day, writingDays: 1,
    ambiguousDates: 1, outOfOrder: 0, addMore: null, questionFloorMet: false,
    reading: { pages: 1, unreadablePages: 0, heldBackPages: 0, calls: 2, minimumSeconds: 30, maximumSeconds: 90 } });
  const previewId = "7".repeat(64);
  const cancelAnswer = Promise.withResolvers();
  const p = await peoplePage(t, { view: viewOf([ownEntry(), clientEntry({ consent: "confirmed", words: 2 }),
    clientEntry({ consent: "confirmed", words: 1 }, { caseId: CASE_B, number: 2 }),
    clientEntry({ consent: "confirmed", words: 2 }, { caseId: "case-44444444-4444-4444-8444-444444444444", number: 3, ready: false })]),
  answers: { [previewRoute]: [{ status: 200, body: { previewId, kind: "text", bytes: inventedText.length, pdf: null,
    preferred: "day_first", dateOrders: { day_first: stats("2020-04-03"), month_first: stats("2020-03-04") } } }],
  [keyRoute]: [{ status: 200, body: { publicKey: "SyntheticPublicKey" } }],
  [cancelRoute]: [() => cancelAnswer.promise] } });
  assert.equal(p.button(0, "Add journal"), undefined);
  assert.equal(p.button(3, "Add journal"), undefined);
  p.button(2, "Add journal").click();
  const fileInput = p.document.querySelector("#runner-journal-file");
  assert.equal(fileInput.accept, ".sealed.json");
  p.button(1, "Add journal").click();
  assert.equal(fileInput.accept, ".pdf,.txt,.md,.markdown,.docx,.sealed.json");
  const filename = "Quillabrandt-file.markdown";
  const file = { name: filename, size: inventedText.length };
  const initialStorage = p.stored();
  await vm.runInContext(`uploadRunnerJournal(${JSON.stringify(file)})`, p.context);
  const request = p.fetched.find(({ url }) => url === previewRoute);
  assert.equal(request.body.name, filename, "the File is the HTTP body, not a serialized envelope");
  assert.equal(request.headers["content-type"], "application/octet-stream");
  assert.equal(request.headers["x-runner-case"], CASE_A);
  assert.equal(request.headers["x-runner-journal-kind"], "text");
  assert.equal(request.headers["x-runner-epoch"], "synthetic-case-epoch");
  assert.doesNotMatch(JSON.stringify([request.url, request.headers]), new RegExp(filename, "u"));
  assert.equal(p.stored(), initialStorage);
  const counts = p.document.querySelector("#runner-journal-counts");
  assert.match(counts.textContent, /2020-04-03/u);
  const order = p.document.querySelector("#runner-journal-date-order");
  order.value = "month_first";
  order.dispatchEvent(new p.document.defaultView.Event("change"));
  assert.match(counts.textContent, /2020-03-04/u);
  const note = p.document.querySelector("#runner-journal-note");
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, "Copying it in comes with the next build. The preview keeps nothing on disk and sends nothing to a model.");
  assert.deepEqual([...p.document.querySelectorAll("#runner-journal-preview button")].map((button) => button.textContent), ["Cancel"]);
  p.document.querySelector("#runner-journal-cancel").click();
  assert.equal(p.document.querySelector("#runner-journal-preview").hidden, false);
  assert.equal(counts.textContent, "", "Cancel removes the dates and counts before the server responds");
  assert.equal(note.hidden, true);
  assert.equal(p.document.querySelector("#runner-journal-date-choice").hidden, true);
  assert.deepEqual(JSON.parse(p.fetched.find(({ url }) => url === cancelRoute).body), { caseId: CASE_A, previewId });
  cancelAnswer.resolve({ ok: true, json: async () => ({ cancelled: true }) });
  await p.settle();
  assert.equal(p.document.querySelector("#runner-journal-preview").hidden, true);
  p.button(1, "Key for a copy from the server").click();
  await p.settle();
  assert.equal(p.document.querySelector("#runner-people output:not([hidden])").textContent, "SyntheticPublicKey");
});

test("a ready-preview Cancel clears details even while its request stalls and aborts at its timeout", async (t) => {
  const stats = { entries: 1, passages: 1, undatedEntries: 0, firstDate: "2020-04-03", lastDate: "2020-04-03", writingDays: 1,
    ambiguousDates: 1, outOfOrder: 0, addMore: null, questionFloorMet: false,
    reading: { pages: 1, unreadablePages: 0, heldBackPages: 0, calls: 2, minimumSeconds: 30, maximumSeconds: 90 } };
  const previewId = "7".repeat(64);
  let requestSignal;
  const p = await peoplePage(t, {
    view: viewOf([clientEntry({ consent: "confirmed", words: 2 })]),
    answers: {
      [previewRoute]: [{ status: 200, body: { previewId, kind: "text", bytes: inventedText.length, pdf: null,
        preferred: "day_first", dateOrders: { day_first: stats, month_first: stats } } }],
      [cancelRoute]: [({ signal }) => {
        requestSignal = signal;
        return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }]
    }
  });
  const window = p.document.defaultView;
  const setTimer = window.setTimeout.bind(window);
  let expire;
  t.mock.method(window, "setTimeout", (callback, delay, ...args) => {
    if (delay === 3_000) expire = callback;
    return setTimer(callback, delay, ...args);
  });
  p.button(0, "Add journal").click();
  await vm.runInContext('uploadRunnerJournal({name:"invented.txt",size:20})', p.context);
  const counts = p.document.querySelector("#runner-journal-counts");
  assert.match(counts.textContent, /2020-04-03/u);
  p.document.querySelector("#runner-journal-cancel").click();
  assert.equal(counts.textContent, "", "Cancel clears the visible dates and counts synchronously");
  assert.equal(p.document.querySelector("#runner-journal-date-choice").hidden, true);
  assert.equal(p.document.querySelector("#runner-journal-note").hidden, true);
  assert.equal(typeof expire, "function", "the Cancel request has a bounded timeout");
  assert.equal(requestSignal?.aborted, false);
  expire();
  await p.settle();
  assert.equal(requestSignal.aborted, true);
  assert.match(p.document.querySelector("#runner-journal-status").textContent, /can't reach the runner/u);
  assert.equal(counts.textContent, "", "a failed Cancel never restores a preview");
  assert.equal(p.fetched.some(({ url }) => url === previewStatusRoute), false);
});

for (const trigger of ["focus", "poll"]) {
  test(`the People panel erases a revoked ready preview on ${trigger}`, async (t) => {
    const day = "2020-04-03";
    const stats = { entries: 1, passages: 1, undatedEntries: 0, firstDate: day, lastDate: day, writingDays: 1,
      ambiguousDates: 0, outOfOrder: 0, addMore: null, questionFloorMet: false,
      reading: { pages: 1, unreadablePages: 0, heldBackPages: 0, calls: 2, minimumSeconds: 30, maximumSeconds: 90 } };
    const previewId = "7".repeat(64);
    const p = await peoplePage(t, {
      view: viewOf([clientEntry({ consent: "confirmed", words: 2 })]),
      answers: {
        [previewRoute]: [{ status: 200, body: { previewId, kind: "text", bytes: inventedText.length, pdf: null,
          preferred: "day_first", dateOrders: { day_first: stats, month_first: stats } } }],
        [previewStatusRoute]: [{ status: 404, body: { code: "RUNNER_JOURNAL_PREVIEW_GONE" } }]
      }
    });
    const window = p.document.defaultView;
    const setTimer = window.setTimeout.bind(window);
    let poll;
    t.mock.method(window, "setTimeout", (callback, delay, ...args) => {
      if (delay === 2_000) poll = callback;
      return setTimer(callback, delay, ...args);
    });
    p.button(0, "Add journal").click();
    await vm.runInContext('uploadRunnerJournal({name:"invented.txt",size:20})', p.context);
    const panel = p.document.querySelector("#runner-journal-preview");
    const counts = p.document.querySelector("#runner-journal-counts");
    assert.equal(panel.hidden, false);
    assert.match(counts.textContent, /2020-04-03/u);
    if (trigger === "focus") window.dispatchEvent(new window.Event("focus"));
    else {
      assert.equal(typeof poll, "function");
      await poll();
    }
    await p.settle();
    const checks = p.fetched.filter(({ url }) => url === previewStatusRoute);
    assert.equal(checks.length, 1);
    assert.deepEqual(JSON.parse(checks[0].body), { caseId: CASE_A, previewId });
    assert.equal(panel.hidden, true);
    assert.equal(counts.textContent, "");
  });
}

for (const kept of [false, true]) {
  test(`People Cancel keeps a sealed upload open and shows it was ${kept ? "already kept" : "stopped"}`, async (t) => {
    const sending = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const cancelling = Promise.withResolvers();
    const p = await peoplePage(t, { view: viewOf([clientEntry({ consent: "confirmed", words: 2 })]), answers: {
      [previewRoute]: [(init) => { sending.resolve(init); return answer.promise; }],
      [cancelRoute]: [({ body }) => {
        cancelling.resolve(JSON.parse(body));
        return { ok: true, json: async () => ({ stopping: !kept }) };
      }]
    } });
    p.button(0, "Add journal").click();
    const upload = vm.runInContext('uploadRunnerJournal({name: "invented.sealed.json", size: 15})', p.context);
    const { signal, headers } = await sending.promise;
    const status = p.document.querySelector("#runner-journal-status");
    const panel = p.document.querySelector("#runner-journal-preview");
    assert.match(status.textContent, /Importing.*Cancel stops it before the copy is named/u);
    panel.querySelector("#runner-journal-cancel").click();
    assert.equal(panel.hidden, false);
    assert.equal(signal.aborted, false);
    assert.deepEqual(await cancelling.promise, { caseId: CASE_A, uploadId: headers["x-runner-journal-upload"] });
    await p.settle();
    assert.equal(panel.hidden, false);
    answer.resolve({ ok: kept, json: async () => kept ? { kind: "sealed", records: 4, passages: 1 }
      : { code: "RUNNER_JOURNAL_UPLOAD_CANCELLED", error: "The journal upload was cancelled." } });
    await upload;
    assert.match(status.textContent, kept ? /already kept/u : /upload was cancelled/u);
    assert.equal(p.changes(), kept ? 1 : 0);
  });
}

test("Cancel during an upload times out without aborting the original response and can be retried", async (t) => {
  const sending = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const cancelling = Promise.withResolvers();
  const p = await peoplePage(t, { view: viewOf([clientEntry({ consent: "confirmed", words: 2 })]), answers: {
    [previewRoute]: [(init) => { sending.resolve(init); return answer.promise; }],
    [cancelRoute]: [({ signal }) => {
      const stalled = Promise.withResolvers();
      signal?.addEventListener("abort", () => stalled.reject(signal.reason), { once: true });
      cancelling.resolve(signal);
      return stalled.promise;
    }, { status: 200, body: { stopping: true } }]
  } });
  const window = p.document.defaultView;
  const setTimer = window.setTimeout.bind(window);
  let expire;
  t.mock.method(window, "setTimeout", (callback, delay, ...args) => {
    if (delay === 3_000) expire = callback;
    return setTimer(callback, delay, ...args);
  });
  p.button(0, "Add journal").click();
  const upload = vm.runInContext('uploadRunnerJournal({name:"invented.sealed.json",size:15})', p.context);
  const { signal: uploading } = await sending.promise;
  const cancel = p.document.querySelector("#runner-journal-cancel");
  cancel.click();
  const stopping = await cancelling.promise;
  assert.equal(typeof expire, "function", "the in-flight Cancel has a three-second deadline");
  assert.equal(stopping?.aborted, false);
  expire();
  await p.settle();
  assert.equal(stopping.aborted, true);
  assert.equal(uploading.aborted, false);
  const status = p.document.querySelector("#runner-journal-status");
  assert.match(status.textContent, /can't reach the runner/u);
  cancel.click();
  await p.settle();
  assert.equal(p.fetched.filter(({ url }) => url === cancelRoute).length, 2);
  answer.resolve({ ok: true, json: async () => ({ kind: "sealed", kept: true }) });
  await upload;
  assert.match(status.textContent, /already kept/u);
});

async function pendingSealedCopy(t, options, paragraphs = ["Invented passage for cancellation."]) {
  const s = await trialServer(t, options);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = await sealedFor(t, s, caseId, paragraphs);
  const key = JSON.parse(await fs.readFile(path.join(clientJournalFolder(s.home, caseId), "copy-key.json"), "utf8"));
  const bundle = openJournalCopy(JSON.parse(bytes), { publicKey: key.public_key, privateKey: key.private_key });
  const fingerprintKey = Buffer.alloc(32, 99);
  await fs.writeFile(path.join(clientJournalFolder(s.home, caseId), "reading-key.json"),
    JSON.stringify({ schema_version: 1, key: fingerprintKey.toString("hex") }), { mode: 0o600 });
  const identity = JSON.stringify([bundle.source, bundle.exported_at, bundle.content_sha256]);
  const corpusId = `journal-copy-${journalContentFingerprint(fingerprintKey, "server-copy", identity).slice(0, 32)}`;
  assert.notEqual(corpusId, journalCopyCorpusId(bundle));
  const providers = await loadDevelopmentPrivateCaseProviders(s.prepared.credentialsPath);
  t.after(() => providers.close());
  const directory = privateJournalCorpusDirectory({ rootDir: providers.rootDir, caseId, corpusId });
  async function assertUnmadeCopy() {
    assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, null);
    assert.equal((await readRunnerClients(s.home)).clients[0].journal.source_sha256, undefined);
    await assert.rejects(fs.stat(directory), { code: "ENOENT" });
    const grant = journalStepGrant(caseId, "copy");
    const access = createPrivateCaseAccessService({ rootDir: providers.rootDir, authorizationProvider: grant.authorizationProvider,
      keyProvider: providers.keyProvider, allowDevelopmentFileProvider: true });
    const current = await access.inspectJournalCorpus(caseId, corpusId, { requiredScope: "case:read", requiredPurpose: "session_use" }, grant.authContext);
    assert.equal(current.reference, null);
  }
  return { s, caseId, bytes, corpusId, directory, assertUnmadeCopy };
}

for (const chunks of [false, true]) {
  test(`CLI journal withdrawal stops sealed writes between ${chunks ? "chunks despite reconfirmation" : "objects"}`, { timeout: 20_000 }, async (t) => {
    const text = chunks ? `Invented passage. ${" ".repeat(JOURNAL_BINARY_CHUNK_BYTES)}` : "Invented passage.";
    const { s, caseId, bytes, directory, assertUnmadeCopy } = await pendingSealedCopy(t, undefined, [text]);
    const rename = fs.rename.bind(fs);
    const remove = fs.rm.bind(fs);
    const folderLock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
    let withdrawAfterWrite = false;
    let stopped = false;
    let writesAfterWithdrawal = 0;
    const intercepted = t.mock.method(fs, "rename", async (from, to) => {
      await rename(from, to);
      if (path.dirname(to) !== directory || !to.endsWith(".journal-object.json")) return;
      if (stopped) { writesAfterWithdrawal += 1; return; }
      if (chunks) {
        const object = JSON.parse(await fs.readFile(to, "utf8"));
        if (!object.object_id.includes(":representation:") || object.chunk_index !== 0) return;
      }
      withdrawAfterWrite = true;
    });
    const afterWrite = t.mock.method(fs, "rm", async (file, ...args) => {
      await remove(file, ...args);
      if (file !== folderLock || !withdrawAfterWrite) return;
      withdrawAfterWrite = false;
      await commandConsent(s.home, "withdraw");
      if (chunks) await commandConsent(s.home, "confirm");
      stopped = true;
    });
    try {
      const response = await upload(s.base, caseId, "sealed", bytes);
      assert.equal(stopped, true);
      assert.equal(writesAfterWithdrawal, 0);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, "RUNNER_JOURNAL_CONSENT");
      await assertUnmadeCopy();
    } finally { afterWrite.mock.restore(); intercepted.mock.restore(); }
    if (!chunks) await commandConsent(s.home, "confirm");
    assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
  });
}

test("disconnect during sealed corpus writes removes the unpublished staging copy", { timeout: 15_000 }, async (t) => {
  const { s, caseId, bytes, directory, assertUnmadeCopy } = await pendingSealedCopy(t);
  const controller = new AbortController();
  const rename = fs.rename.bind(fs);
  let wrote = false;
  const intercepted = t.mock.method(fs, "rename", async (from, to) => {
    await rename(from, to);
    if (path.dirname(to) === directory && to.endsWith(".journal-object.json")) {
      wrote = true;
      controller.abort();
    }
  });
  try {
    await assert.rejects(upload(s.base, caseId, "sealed", bytes, {}, { signal: controller.signal }), { name: "AbortError" });
  } finally { intercepted.mock.restore(); }
  assert.equal(wrote, true);
  await assertUnmadeCopy();
  assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
});

for (const stop of ["Cancel", "consent withdrawal", "Delete", "an encrypted write failure"]) {
  test(`${stop} removes the staged sealed copy and reservation`, { timeout: 15_000 }, async (t) => {
    const { s, caseId, bytes, directory, assertUnmadeCopy } = await pendingSealedCopy(t);
    const uploadId = randomUUID();
    const rename = fs.rename.bind(fs);
    const remove = fs.rm.bind(fs);
    const folderLock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
    let withdrawAfterWrite = false;
    let stopped = false;
    let deletion;
    const intercepted = t.mock.method(fs, "rename", async (from, to) => {
      await rename(from, to);
      if (stopped || path.dirname(to) !== directory || !to.endsWith(".journal-object.json")) return;
      stopped = true;
      if (stop === "Cancel") {
        const other = await post(s.base, cancelRoute, { caseId: s.clientCases[1], uploadId });
        assert.deepEqual(other.json, { stopping: false });
        const cancel = await post(s.base, cancelRoute, { caseId, uploadId });
        assert.deepEqual(cancel.json, { stopping: true });
      } else if (stop === "consent withdrawal") {
        withdrawAfterWrite = true;
      } else if (stop === "Delete") {
        // With the vault refusing Delete, the import still has to roll back its own writes.
        s.refuseNextDelete();
        deletion = post(s.base, "/v1/case/delete", { caseId, confirmation: "DELETE" });
        while (!s.trial.journalSteps.deleting(caseId)) await new Promise((resolve) => setImmediate(resolve));
      } else {
        throw new Error("Synthetic failure after the first encrypted write");
      }
    });
    const afterWrite = t.mock.method(fs, "rm", async (file, ...args) => {
      await remove(file, ...args);
      if (file !== folderLock || !withdrawAfterWrite) return;
      withdrawAfterWrite = false;
      const withdrawn = await post(s.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: ["journal"] });
      assert.equal(withdrawn.status, 200);
    });
    let response;
    try {
      response = await upload(s.base, caseId, "sealed", bytes, { "x-runner-journal-upload": uploadId });
    } finally {
      afterWrite.mock.restore();
      intercepted.mock.restore();
      if (deletion) assert.equal((await deletion).status, 403);
    }
    assert.equal(stopped, true);
    assert.equal(response.status, 409);
    const expected = {
      Cancel: "RUNNER_JOURNAL_UPLOAD_CANCELLED",
      "consent withdrawal": "RUNNER_JOURNAL_CONSENT",
      Delete: "RUNNER_JOURNAL_CASE_DELETED",
      "an encrypted write failure": "RUNNER_COPY_IMPORT_FAILED"
    }[stop];
    assert.equal((await response.json()).code, expected);
    await assertUnmadeCopy();
    if (stop === "consent withdrawal") {
      const consent = await post(s.base, "/v1/runner/consent", { caseId, action: "confirm", parts: ["journal"],
        words: 2, revision: await revisionOf(s.base, caseId) });
      assert.equal(consent.status, 200);
    }
    if (stop === "Delete") {
      const waiting = await upload(s.base, caseId, "sealed", bytes);
      assert.equal(waiting.status, 409);
      assert.equal((await waiting.json()).code, "RUNNER_JOURNAL_CASE_DELETING");
      assert.equal((await post(s.base, "/v1/case/delete", { caseId, confirmation: "DELETE" })).status, 200);
      assert.equal(s.trial.journalSteps.deleting(caseId), false);
    } else assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
  });
}

for (const method of ["createJournalCorpus", "publishJournalGeneration"]) {
  test(`a sealed import cleans up when ${method} fails after writing`, { timeout: 15_000 }, async (t) => {
    let fail = true;
    const { s, caseId, bytes, assertUnmadeCopy } = await pendingSealedCopy(t, { wrapStepAccess: (service) => ({
      ...service,
      async [method](...args) {
        const result = await service[method](...args);
        if (!fail) return result;
        fail = false;
        throw new Error("Synthetic storage acknowledgement failure");
      }
    }) });
    assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 409);
    assert.equal(fail, false);
    await assertUnmadeCopy();
    assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
  });
}

test("the sealed upload reports success if Cancel arrives after the copy was named", { timeout: 15_000 }, async (t) => {
  const { s, caseId, bytes, corpusId } = await pendingSealedCopy(t);
  const uploadId = randomUUID();
  const rename = fs.rename.bind(fs);
  let cancelled = false;
  const intercepted = t.mock.method(fs, "rename", async (from, to) => {
    await rename(from, to);
    if (to !== path.join(s.home, "clients.json") || (await readRunnerClients(s.home)).clients[0].journal.corpus_id !== corpusId) return;
    const cancel = await post(s.base, cancelRoute, { caseId, uploadId });
    assert.deepEqual(cancel.json, { stopping: true });
    cancelled = true;
  });
  try {
    const response = await upload(s.base, caseId, "sealed", bytes, { "x-runner-journal-upload": uploadId });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.kind, "sealed");
    assert.equal(body.passages, 1, "late Cancel alone leaves the original ticket current");
    assert.ok(body.records > 0);
    assert.equal(cancelled, true);
    assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, corpusId);
  } finally { intercepted.mock.restore(); }
});

test("a named sealed copy returns only a fixed acknowledgment after withdrawal and reconfirmation", { timeout: 15_000 }, async (t) => {
  const { s, caseId, bytes, corpusId } = await pendingSealedCopy(t);
  const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const remove = fs.rm.bind(fs);
  let changed = false;
  t.mock.method(fs, "rm", async (file, ...options) => {
    const inject = file === lock && !changed
      && (await readRunnerClients(s.home)).clients[0].journal.corpus_id === corpusId;
    await remove(file, ...options);
    if (!inject) return;
    changed = true;
    await commandConsent(s.home, "withdraw");
    await commandConsent(s.home, "confirm");
  });
  const response = await upload(s.base, caseId, "sealed", bytes);
  assert.equal(changed, true);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { kind: "sealed", kept: true });
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, corpusId);
});

test("a named sealed copy returns only a fixed acknowledgment when Delete has marked the case", { timeout: 15_000 }, async (t) => {
  const { s, caseId, bytes, corpusId } = await pendingSealedCopy(t);
  const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const remove = fs.rm.bind(fs);
  let deletion;
  const intercepted = t.mock.method(fs, "rm", async (file, ...options) => {
    const inject = file === lock && !deletion
      && (await readRunnerClients(s.home)).clients[0].journal.corpus_id === corpusId;
    await remove(file, ...options);
    if (!inject) return;
    // Exercise the process mark without changing the on-disk generation.
    deletion = s.trial.journalSteps.stopForDeletion(caseId);
    assert.equal(s.trial.journalSteps.deleting(caseId), true);
  });
  try {
    const response = await upload(s.base, caseId, "sealed", bytes);
    assert.ok(deletion, "triggered Delete after the named copy's write");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { kind: "sealed", kept: true });
    assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, corpusId);
  } finally {
    intercepted.mock.restore();
    if (deletion) (await deletion)();
  }
});

test("a named sealed copy cannot expose counts under a replacement Delete generation", { timeout: 15_000 }, async (t) => {
  const { s, caseId, bytes, corpusId } = await pendingSealedCopy(t);
  const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const remove = fs.rm.bind(fs);
  let advanced = false;
  const intercepted = t.mock.method(fs, "rm", async (file, ...options) => {
    const inject = file === lock && !advanced
      && (await readRunnerClients(s.home)).clients[0].journal.corpus_id === corpusId;
    await remove(file, ...options);
    if (!inject) return;
    advanced = true;
    const access = createJournalAccess({ trialDir: s.home });
    const generation = await access.beginDeletion(caseId);
    await access.finishDeletion(caseId, generation, (retire) => retire());
  });
  try {
    const response = await upload(s.base, caseId, "sealed", bytes);
    assert.equal(advanced, true);
    assert.equal(s.trial.journalSteps.deleting(caseId), false, "independent access did not raise the in-process mark");
    assert.equal((await readRunnerClients(s.home)).clients[0].journal.consent.withdrawn_at, null);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { kind: "sealed", kept: true });
  } finally { intercepted.mock.restore(); }
});

for (const warning of ["list_not_synced", "lock_left"]) {
  test(`a named sealed copy stays kept after ${warning} and the page explains what to do`, { timeout: 15_000 }, async (t) => {
    const expectedShutdownError = warning === "lock_left" ? "RUNNER_FOLDER_LOCK_LEFT" : undefined;
    const { s, caseId, bytes, corpusId, directory } = await pendingSealedCopy(t, { expectedShutdownError });
    const named = async () => (await readRunnerClients(s.home)).clients[0].journal.corpus_id === corpusId;
    const open = fs.open.bind(fs);
    const rm = fs.rm.bind(fs);
    let faulted = false;
    const intercepted = warning === "list_not_synced"
      ? t.mock.method(fs, "open", async (file, ...args) => {
        const handle = await open(file, ...args);
        if (faulted || file !== s.home || !await named()) return handle;
        return {
          sync() {
            faulted = true;
            throw new Error("Synthetic client-list directory sync failure");
          },
          close: () => handle.close()
        };
      })
      : t.mock.method(fs, "rm", async (file, ...args) => {
        if (!faulted && file === path.join(s.home, TRIAL_FOLDER_LOCK_FILE) && await named()) {
          faulted = true;
          throw new Error("Synthetic lock-release failure");
        }
        return rm(file, ...args);
      });
    let response;
    try { response = await upload(s.base, caseId, "sealed", bytes); }
    finally { intercepted.mock.restore(); }
    assert.equal(faulted, true);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    if (warning === "lock_left") assert.deepEqual(body, { kind: "sealed", kept: true, warning });
    else {
      assert.deepEqual([body.kind, body.passages, body.warning], ["sealed", 1, warning]);
      assert.ok(body.records > 0);
    }
    assert.ok(await named());
    assert.ok((await fs.readdir(directory)).length > 0);

    const p = await peoplePage(t, { view: viewOf([ownEntry(), clientEntry({ consent: "confirmed", words: 2 })]),
      answers: { [previewRoute]: [{ status: response.status, body }] } });
    p.button(1, "Add journal").click();
    await vm.runInContext('uploadRunnerJournal({name: "invented.sealed.json", size: 15})', p.context);
    const status = p.document.querySelector("#runner-journal-status").textContent;
    assert.match(status, /server copy was already kept/u);
    if (warning === "list_not_synced") assert.match(status, /couldn't confirm the disk saved its list\. Restart the runner before relying on this copy\./u);
    else assert.match(status, /couldn't clear its folder lock\. Stop the runner/u);
    assert.doesNotMatch(status, /try (?:the same copy|again)|Synthetic/u);
    assert.equal(p.changes(), 1);
  });
}

test("failure to rename the client list discards the unnamed sealed publication and its reservation", { timeout: 15_000 }, async (t) => {
  const { s, caseId, bytes, corpusId, assertUnmadeCopy } = await pendingSealedCopy(t);
  const rename = fs.rename.bind(fs);
  let blocked = false;
  const intercepted = t.mock.method(fs, "rename", async (from, to) => {
    if (to === path.join(s.home, "clients.json")) {
      const list = JSON.parse(await fs.readFile(from, "utf8"));
      if (list.clients[0].journal.corpus_id === corpusId) {
        blocked = true;
        throw new Error("Synthetic client-list write failure");
      }
    }
    return rename(from, to);
  });
  try {
    const response = await upload(s.base, caseId, "sealed", bytes);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "RUNNER_COPY_IMPORT_FAILED");
    assert.equal(blocked, true);
    await assertUnmadeCopy();
  } finally { intercepted.mock.restore(); }
  assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
});

test("disconnect just before the list rename discards the sealed import and the same file can be retried", { timeout: 15_000 }, async (t) => {
  const { s, caseId, bytes, corpusId, directory, assertUnmadeCopy } = await pendingSealedCopy(t);
  const controller = new AbortController();
  const open = fs.open.bind(fs);
  let sawStagedObjects = false;
  const intercepted = t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (!file.startsWith(path.join(s.home, "clients.json.")) || !file.endsWith(".tmp")) return handle;
    let namesCopy = false;
    return {
      writeFile(text, ...args) {
        namesCopy = JSON.parse(text).clients[0].journal.corpus_id === corpusId;
        return handle.writeFile(text, ...args);
      },
      sync: () => handle.sync(),
      async close() {
        await handle.close();
        if (!namesCopy) return;
        sawStagedObjects = (await fs.readdir(directory)).length > 0;
        controller.abort();
      }
    };
  });
  try {
    await assert.rejects(upload(s.base, caseId, "sealed", bytes, {}, { signal: controller.signal }), { name: "AbortError" });
  } finally { intercepted.mock.restore(); }
  assert.equal(sawStagedObjects, true);
  await assertUnmadeCopy();
  assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
});

test("reimporting the identical sealed copy clears a CLI cold test's marker created during verification", { timeout: 15_000 }, async (t) => {
  let pause = false;
  let entered, resume;
  const checking = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { resume = resolve; });
  const s = await trialServer(t, { wrapStepAccess: (service) => ({ ...service, async withJournalCorpus(...args) {
    if (pause && args[2].requiredPurpose === "session_use") {
      pause = false;
      entered();
      await gate;
    }
    return service.withJournalCorpus(...args);
  } }) });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const quote = "The invented lantern is green.";
  const bytes = await sealedFor(t, s, caseId, [quote]);
  assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
  const { corpus_id } = (await readRunnerClients(s.home)).clients[0].journal;
  const questionsPath = path.join(s.home, "invented-questions.json");
  await fs.writeFile(questionsPath, JSON.stringify({ schema_version: 1, kind: "journal_cold_questions", author: "person", questions: [
    { id: "known", question: "What color is the invented lantern?", answerable: true, evidence_quotes: [quote] },
    { id: "unknown", question: "Who painted the invented lantern?", answerable: false, evidence_quotes: [] }
  ] }), { mode: 0o600 });
  const marker = path.join(clientJournalFolder(s.home, caseId), COLD_TEST_ATTEMPT_FILE);
  pause = true;
  const importing = upload(s.base, caseId, "sealed", bytes);
  await checking;
  try {
    await assert.rejects(runClientColdTest({ home: s.home, number: 1, questionsPath, provider: "mixed", runnerJournalUseEnabled: true,
      workerFor: () => ({ async call({ beforeSend }) { await beforeSend(); throw new Error("Invented cold test stops here."); } }) }),
    /Invented cold test stops here/u);
    assert.equal(JSON.parse(await fs.readFile(marker, "utf8")).corpus_id, corpus_id, "the command wrote a marker for the same copy");
  } finally { resume(); }
  assert.equal((await importing).status, 200);
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, corpus_id);
  await assert.rejects(fs.stat(marker), { code: "ENOENT" });
});

test("Delete stops a sealed import between its first and second encrypted chunks", { timeout: 20_000 }, async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = await sealedFor(t, s, caseId, [`Invented passage. ${" ".repeat(JOURNAL_BINARY_CHUNK_BYTES)}`]);
  const rename = fs.rename.bind(fs);
  const chunks = [];
  const firstChunk = Promise.withResolvers();
  const release = Promise.withResolvers();
  let deletion;
  const intercepted = t.mock.method(fs, "rename", async (from, to) => {
    await rename(from, to);
    if (!to.endsWith(".journal-object.json")) return;
    const object = JSON.parse(await fs.readFile(to, "utf8"));
    if (object.case_id !== caseId || !object.object_id.includes(":representation:")) return;
    chunks.push(object.chunk_index);
    if (chunks.length === 1) {
      firstChunk.resolve();
      await release.promise;
    }
  });
  const importing = upload(s.base, caseId, "sealed", bytes);
  try {
    await Promise.race([firstChunk.promise, importing]);
    assert.deepEqual(chunks, [0], "the first chunk is held at the write boundary");
    deletion = post(s.base, "/v1/case/delete", { caseId, confirmation: "DELETE" });
    // The independent Delete request raises its guard while the import is still held.
    while (!s.trial.journalSteps.deleting(caseId)) await new Promise((resolve) => setImmediate(resolve));
    release.resolve();
    const response = await importing;
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "RUNNER_JOURNAL_CASE_DELETED");
    assert.deepEqual(chunks, [0]);
  } finally {
    release.resolve();
    intercepted.mock.restore();
    await Promise.allSettled([importing]);
    if (deletion) {
      const removed = await deletion;
      assert.equal(removed.status, 200, JSON.stringify(removed.json));
    }
  }
});
