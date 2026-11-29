import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { Readable } from "node:stream";
import { EventEmitter, once } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { SealedCodexWorker } from "../src/runner-trial/sealed-codex.mjs";
import { runSubprocess } from "../src/core/subprocess.mjs";
import { fork } from "node:child_process";
import { Socket } from "node:net";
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
import { exportJournalCopy, openJournalCopy } from "../src/journal-import/journal-copy.mjs";
import { hasSealedJournalCopyPrefix, MAX_SEALED_BYTES } from "../src/journal-import/sealed-copy-format.mjs";
import { readGenerationDirectory } from "../src/journal-import/graph.mjs";
import { SESSION_USE_READER_VERSION } from "../src/journal-import/response-evidence-journal.mjs";
import { RESPONSE_EVIDENCE_DIMENSIONS } from "../src/supervisor/response-evidence-contract.mjs";
import { ensureReadingKey, withReadingKey, readReadingObject, readReadingKey, readingEvidenceId, readingPageId, READING_RECEIPTS } from "../src/runner-trial/journal-reading.mjs";
import { createRunnerJournalGate } from "../src/runner-trial/journal-gate.mjs";
import { JOURNAL_GRAPH_CONTRACT } from "../src/journal-import/contracts.mjs";
import { persistInventedJournal, inventedPages, inventedParagraphs, lentEntry } from "./helpers/invented-journal.mjs";
import { clientJournalFolder, coldTestReceiptFile, COLD_TEST_ATTEMPT_FILE, COLD_TEST_RECEIPT_FILE } from "../src/runner-trial/clients.mjs";
import { JOURNAL_STEP_WORDS, createRunnerJournalSteps, journalStepGrant } from "../src/runner-trial/journal-steps.mjs";
import { recordRunnerConsentLocked } from "../src/runner-trial/people.mjs";
import { addClient, prepareTrialFolder, runListCommand, serverEnvironment, setJournalConsent, trialSettings, withTrialFolderLock } from "../scripts/runner-trial-start.mjs";
import { readQuestionPassages } from "../src/runner-trial/cold-questions.mjs";
import { runClientColdTest } from "../scripts/runner-trial-journal.mjs";
import { coldWorkers, plantOn, questionWriter, questionsFile, riddleWord } from "./helpers/cold-workers.mjs";
import { COLD_TEST_RULE } from "../src/runner-trial/cold-test-rule.mjs";

// The journal steps' stage 1 (docs/superpowers/specs/2026-11-26-runner-journal-upload-and-tab-design.md, 4.1, 4.2, 4.3 and 4.10;
// docs/superpowers/plans/2026-11-28-runner-journal-steps.md): the service's lock order and Delete wins, its one-time grants, adding a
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
async function tempDir(t, label) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `inner-signal-${label}-`));
  trialsOf.set(t, trialsOf.get(t) ?? []);
  t.after(async () => { await Promise.all(trialsOf.get(t).map((trial) => trial.flushLogs())); await fs.rm(dir, { recursive: true, force: true }); });
  return dir;
}
const unwanted = () => { throw new Error("No worker may be called here."); };
const noWorkers = () => ({ call: unwanted });

// A trial folder made the start script's way, with its clients, and the trial's controller and server over its real vault.
async function trialServer(t, { labels = [LABEL, "Synthetic client two"], launcher = null, wrapStepAccess = (service) => service, parseFile, readingParser, readingWorker = { call: unwanted }, replyWorker = null, provider = "codex" } = {}) {
  const home = await tempDir(t, "runner-steps");
  await prepareTrialFolder({ home, provider });
  for (const label of labels) await addClient({ home, label, now: () => new Date(T0) });
  if (replyWorker) await setJournalConsent({ home, number: 1, action: "confirm", now: () => new Date(T0) });
  const prepared = await prepareTrialFolder({ home, provider });
  const providers = await loadDevelopmentPrivateCaseProviders(prepared.credentialsPath);
  t.after(() => providers.close());
  const service = createPrivateCaseAccessService({ rootDir: providers.rootDir, authorizationProvider: providers.authorizationProvider, keyProvider: providers.keyProvider, allowDevelopmentFileProvider: true });
  const caseAuthContexts = new Map(Object.entries(prepared.clientTokens).map(([caseId, token]) => [caseId, Object.freeze({ bearerToken: token })]));
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: true, runnerTrialCaseId: prepared.caseId, runnerTrialDir: home, runnerTrialSettingsPath: null, runnerClaudeConfigDir: null, runnerRulesRoot: null, responseEvidenceEnforced: Boolean(replyWorker) });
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
  const makeTrial = () => createRunnerTrialController({ privateCaseSource: source, config, clientCaseIds: [...caseAuthContexts.keys()], settings: validateRunnerTrialSettings({ ...trialSettings(provider), writerMode: "whole", checkerMode: "whole" }), parts, workerFor: replyWorker ?? noWorkers, workerForReading: readingWorker, parseJournalFile: readingParser, createJournalStepAccess: (authorizationProvider) => wrapStepAccess(createPrivateCaseAccessService({
    rootDir: providers.rootDir, authorizationProvider, keyProvider: providers.keyProvider, allowDevelopmentFileProvider: true })) });
  const trial = makeTrial();
  trialsOf.set(t, [...(trialsOf.get(t) ?? []), trial]);
  const controller = parseFile ? { ...trial.controller, journalSteps: createRunnerJournalSteps({ trialDir: home,
    grantedCaseIds: [...caseAuthContexts.keys()], inCaseQueue: (_id, fn) => fn(), parseFile }) } : trial.controller;
  const makeServer = (controller, events) => createInnerSignalServer({ config, providers: createProviders(config), privateCaseAccessService: service, privateAuthContext: Object.freeze({ bearerToken: prepared.token }), privateCaseAuthContexts: caseAuthContexts,
    privateTherapyController: controller, runnerTrialEvents: events, ...(launcher ? { runnerLauncher: launcher } : {}) });
  const base = localServer(t, makeServer(controller, trial.events));
  return { home, prepared, trial, service, base, order, refuseNextDelete: () => { refuseNextDelete = true; }, ownCase: prepared.caseId, clientCases: Object.keys(prepared.clientTokens),
    authFor: (caseId) => caseAuthContexts.get(caseId) ?? { bearerToken: prepared.token },
    freshServer() {
      const fresh = makeTrial();
      trialsOf.set(t, [...trialsOf.get(t), fresh]);
      return { base: localServer(t, makeServer(fresh.controller, fresh.events)), trial: fresh };
    } };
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
        resolve(new Response(text, { status, headers: fields }));
      },
      destroy() { reject(new Error("Synthetic response loss")); }
    });
    const disconnect = () => { res.destroyed = true; res.emit("close"); };
    signal?.addEventListener("abort", disconnect, { once: true });
    Promise.resolve(listeners.get(url.origin)(req, res)).then(() => {
      if (signal?.aborted) reject(signal.reason);
    }, reject).finally(() => signal?.removeEventListener("abort", disconnect));
  });
}

const listWith = (clients, ownJournal = null) => ({ schema_version: 2, own_journal: ownJournal, clients });
const client = (caseId, label, journal = {}) => ({ case_id: caseId, label, added_at: T0, journal: { corpus_id: null, consent: null, tab_consent: null, ...journal } });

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
  assert.doesNotThrow(() => validateRunnerClients(listWith([client(CASE_A, "Synthetic A", { consent, tab_consent: { confirmed_at: T0, withdrawn_at: null } })], { case_id: OWN, corpus_id: null, consent })));
  for (const bad of [
    listWith([client(CASE_A, "Synthetic A", { consent: { confirmed_at: T0, withdrawn_at: null } })]),
    listWith([client(CASE_A, "Synthetic A", { consent: { ...consent, words: 3 } })]),
    listWith([client(CASE_A, "Synthetic A", { tab_consent: { confirmed_at: T0, withdrawn_at: null, words: 2 } })]),
    listWith([{ ...client(CASE_A, "Synthetic A"), journal: { corpus_id: null, consent: null } }]),
    listWith([client(CASE_A, "Synthetic A")], { case_id: CASE_A, corpus_id: null, consent }),
    listWith([client(CASE_A, "Synthetic A")], { case_id: OWN, corpus_id: null, consent, tab_consent: null }),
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
  // Both at once, in one write with one time; the owner's own case has no tab consent.
  await writeRunnerClients(home, listWith([client(CASE_A, "Synthetic A")]));
  await recordRunnerConsentLocked({ trialDir: home, caseId: CASE_A, action: "confirm", parts: ["tab", "journal"], words: 2, now: () => new Date(T0) });
  assert.deepEqual((await readRunnerClients(home)).clients[0].journal, { corpus_id: null, consent: { confirmed_at: T0, withdrawn_at: null, words: 2 }, tab_consent: { confirmed_at: T0, withdrawn_at: null } });
  await assert.rejects(recordRunnerConsentLocked({ trialDir: home, ownCaseId: OWN, caseId: OWN, action: "confirm", parts: ["tab"], words: 2 }), { code: "VALIDATION_ERROR" });
  await assert.rejects(recordRunnerConsentLocked({ trialDir: home, ownCaseId: OWN, caseId: CASE_B, action: "confirm", parts: ["journal"], words: 2 }), { code: "RUNNER_CASE_UNKNOWN" });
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

test("round 3: a withdrawal is recorded after clock rollback and twice in the same tick", async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  const now = () => new Date(T0);
  const command = (action, clock = now) => setJournalConsent({ home: s.home, number: 1, action, now: clock });
  await command("confirm");
  assert.deepEqual(await command("withdraw", () => new Date(now().getTime() - 1)), { changed: true, state: "withdrawn" });
  assert.equal((await journalOf(s, caseId)).consent.withdrawn_at, T0);
  for (const increment of [1, 2]) {
    await command("confirm");
    const confirmed = (await journalOf(s, caseId)).consent.confirmed_at;
    assert.equal(confirmed, new Date(now().getTime() + increment).toISOString());
    assert.deepEqual(await command("withdraw"), { changed: true, state: "withdrawn" });
    assert.equal((await journalOf(s, caseId)).consent.withdrawn_at, confirmed);
  }
  await command("confirm");
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, "rename", (from, to) => {
    if (to === path.join(s.home, "clients.json")) throw Object.assign(new Error("Synthetic list write failure"), { code: "EIO" });
    return rename(from, to);
  });
  await assert.rejects(command("withdraw"), /client list may not have been written/u);
  assert.equal((await journalOf(s, caseId)).consent.withdrawn_at, null);
});

test("the owner's own journal: \"Use my journal\" records his consent in version 2's words without a tab consent, the next start gives his grant session_use while it stands and drops it after a withdrawal, and a list naming another case as his stops the start", async (t) => {
  const s = await trialServer(t, { labels: [LABEL] });
  const recorded = await post(s.base, "/v1/runner/consent", { caseId: s.ownCase, action: "confirm", parts: ["journal"], words: 2, revision: await revisionOf(s.base, s.ownCase) });
  assert.deepEqual([recorded.status, recorded.json], [200, { caseId: s.ownCase, changed: true }]);
  assert.equal((await post(s.base, "/v1/runner/consent", { caseId: s.ownCase, action: "confirm", parts: ["tab"], words: 2, revision: await revisionOf(s.base, s.ownCase) })).status, 400);
  const own = (await readRunnerClients(s.home)).own_journal;
  assert.deepEqual([own.case_id, own.corpus_id, own.consent.words, own.consent.withdrawn_at, Object.keys(own).sort()], [s.ownCase, null, 2, null, ["case_id", "consent", "corpus_id"]]);
  assert.deepEqual((await people(s.base)).json.people[0], { caseId: s.ownCase, kind: "own", number: null, label: null, ready: true, revision: consentRevision({ journal: own }), journal: { consent: "confirmed", words: 2 } });
  const grants = async () => JSON.parse(await fs.readFile(path.join(s.home, "credentials.json"), "utf8")).grants;
  await prepareTrialFolder({ home: s.home, provider: "codex" });
  assert.deepEqual((await grants())[0].purposes, ["session_use"]);
  await post(s.base, "/v1/runner/consent", { caseId: s.ownCase, action: "withdraw", parts: ["journal"] });
  await prepareTrialFolder({ home: s.home, provider: "codex" });
  assert.equal((await grants())[0].purposes, undefined);
  const list = await readRunnerClients(s.home);
  list.own_journal.case_id = CASE_B;
  await writeRunnerClients(s.home, list);
  await assert.rejects(prepareTrialFolder({ home: s.home, provider: "codex" }), /names another case than yours/u);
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
  assert.deepEqual([view.status, view.cacheControl, view.json.people.slice(1)], [200, "no-store",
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

test("Delete wins: no journal work of a case is admitted while it is deleted; work admitted before stops at its next check; the work running is stopped and waited for before Delete takes the case's queue; the mark goes however the deletion ends", async (t) => {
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
  // A Delete the vault refuses lets the mark go all the same, and work admitted before it still stops.
  const beforeFailure = steps.admit(caseId);
  s.refuseNextDelete();
  await assert.rejects(s.trial.controller.deleteCase({ caseId, authContext: s.authFor(caseId) }), { code: "PRIVATE_CASE_ACCESS_DENIED" });
  assert.equal(trace.at(-1), "vault refused");
  assert.equal(steps.deleting(caseId), false);
  assert.doesNotThrow(() => steps.admit(caseId));
  assert.throws(() => steps.check(beforeFailure), { code: "RUNNER_JOURNAL_CASE_DELETED" });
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
  const queues = Object.fromEntries(Object.entries(answers).map(([url, list]) => [url, [...list]]));
  const context = vm.createContext({
    document,
    AbortController,
    crypto,
    setTimeout,
    clearTimeout,
    $: (selector) => document.querySelector(selector),
    runnerTrial: { launcher },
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
  let changes = 0;
  context.afterChange = () => { changes += 1; };
  vm.runInContext("initRunnerPeople({ afterChange: () => afterChange() })", context);
  await vm.runInContext("loadRunnerPeople()", context);
  const rows = () => [...document.querySelectorAll("#runner-people li")].map((item) => [...item.querySelectorAll("h3, p, button")].map((node) => node.textContent));
  const button = (rowIndex, words) => [...document.querySelectorAll("#runner-people li")[rowIndex].querySelectorAll("button")].find((node) => node.textContent === words);
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
  const stored = () => JSON.stringify({ local: { ...dom.window.localStorage }, session: { ...dom.window.sessionStorage }, href: dom.window.location.href });
  return { document, context, fetched, asked, page, rows, button, settle, stored, changes: () => changes };
}

const wordsView = { journal: { version: 2, text: JOURNAL_CONSENT_WORDS }, tab: { text: TAB_CONSENT_WORDS } };
const viewOf = (entries) => ({ people: entries, words: wordsView });
const REVISION = "0123456789abcdef";
const ownEntry = (consent = "none") => ({ caseId: OWN, kind: "own", number: null, label: null, ready: true, revision: REVISION, journal: { consent, words: consent === "none" ? null : 2 } });
const clientEntry = (journal, { ready = true, label = LABEL, caseId = CASE_A, number = 1 } = {}) => ({ caseId, kind: "client", number, label, ready, revision: REVISION, journal: { consent: "none", words: null, tabConsent: "none", ...journal } });

test("the People tab lists You and each client by number and label as text, says who is ready only after a restart, and offers each consent in the words the server gives", async (t) => {
  const markup = `<b>${PLANTED}</b>`;
  const p = await peoplePage(t, { view: viewOf([ownEntry(), clientEntry({}, { ready: false, label: markup }), clientEntry({ consent: "confirmed", words: 1 }, { caseId: CASE_B, number: 2 })]),
    answers: { "/v1/runner/consent": [{ status: 200, body: { caseId: CASE_B, changed: true } }] } });
  assert.deepEqual(p.rows(), [
    ["You", "Your journal: no consent recorded.", "Use my journal"],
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
  // Use my journal: the journal's words alone.
  p.button(0, "Use my journal").click();
  assert.deepEqual([...p.document.querySelectorAll("#runner-consent-questions .runner-consent-words")].map((node) => node.textContent), [`"${JOURNAL_CONSENT_WORDS}"`]);
  assert.equal(p.document.querySelector("#runner-consent-questions label").textContent, " I agree to this");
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
  p.button(2, "Withdraw journal consent").click();
  await p.settle();
  assert.equal(p.asked.at(-1), `Withdraw 2. ${LABEL}'s journal consent? From now on nothing uses their journal, also while the runner runs, and their Journal tab is hidden. A case that has used the journal gives no replies until the consent is recorded again or the case is deleted.`);
  assert.deepEqual(p.fetched.filter((entry) => entry.url === "/v1/runner/consent").map((entry) => JSON.parse(entry.body)), [
    { caseId: CASE_B, action: "withdraw", parts: ["tab"] }, { caseId: CASE_B, action: "withdraw", parts: ["journal"] }
  ]);
  assert.equal(p.document.querySelector("#runner-people-status").textContent, "Withdrawn, with the time: it holds at once.");
  p.page.confirm = false;
  p.button(0, "Withdraw my journal consent").click();
  await p.settle();
  assert.equal(p.asked.at(-1), "Withdraw your journal consent? From now on nothing uses your journal.");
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
const cancelRoute = "/v1/runner/journal/cancel";
const keyRoute = "/v1/runner/journal/copy-key";
const stampConsent = (words) => ({ confirmed_at: T0, withdrawn_at: null, words });
const inventedText = Buffer.from("﻿Quillabrandt prologue.\n\nDate: March 20, 2020\n\nFirst invented line.\n\n## 3/4/2020\n\nSecond invented line.\n\nMonday\n\nThird invented line.");
const upload = (base, caseId, kind, bytes, extra = {}, requestOptions = {}) => request(`${base}${previewRoute}`, {
  method: "POST", headers: { "content-type": "application/octet-stream", "x-runner-case": caseId,
    "x-runner-journal-kind": kind, origin: base, ...extra }, body: bytes, ...requestOptions
});
async function setWords(home, ...words) {
  const list = await readRunnerClients(home);
  list.clients.forEach((person, index) => { person.journal.consent = words[index] ?? null; });
  await writeRunnerClients(home, list);
}

async function commandConsent(home, action, onLockAttempt = null) {
  // Run the terminal command in a separate process with its prompt answered by the fixture.
  const script = new URL("../scripts/runner-trial-start.mjs", import.meta.url);
  const child = fork(home, [action], { stdio: ["ignore", "ignore", "inherit", "ipc"],
    execArgv: ["--input-type=module", "--eval", `import { parseArguments, runListCommand } from ${JSON.stringify(script.href)};
      import fs from "node:fs/promises";
      import path from "node:path";
      const [, home, action] = process.argv;
      if (${Boolean(onLockAttempt)}) {
        const open = fs.open;
        fs.open = async (file, ...args) => {
          if (file !== path.join(home, ${JSON.stringify(TRIAL_FOLDER_LOCK_FILE)}) || args[0] !== "wx") return open(file, ...args);
          fs.open = open;
          try {
            const handle = await open(file, ...args);
            process.send({ lock: "acquired" });
            return handle;
          } catch (error) {
            process.send({ lock: error.code });
            throw error;
          }
        };
      }
      const lines = [];
      await runListCommand(parseArguments(["--dir", home, "--journal-consent", action]), home, { ask: async () => "1", say: (line) => lines.push(line) });
      process.send(lines.join("\\n"));`] });
  let output = "";
  child.on("message", (message) => {
    if (typeof message === "string") output = message;
    else onLockAttempt?.(message.lock);
  });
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
  const original = `January 1, 2020\n\n${"pé".repeat(2_000)}.\n\n`;
  const first = await (await upload(s.base, caseId, "text", Buffer.from(original))).json();
  const steps = s.trial.journalSteps;
  const pages = steps.getPreview(steps.admit(caseId), first.previewId).readings.month_first;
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
    assert.deepEqual(steps.getPreview(steps.admit(caseId), result.previewId).readings[order].map((page) => page.text), [added]);
  }
  steps.dropPreview(caseId);
});

async function sealedFor(t, trial, caseId, paragraphs) {
  const { json, status } = await post(trial.base, keyRoute, { caseId });
  assert.equal(status, 200);
  const exported = await sealedExporter(t, trial, trial.ownCase, inventedPages(paragraphs));
  return exported(json.publicKey);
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
    const ticket = steps.admit(caseId);
    let previewId;
    await assert.rejects(upload(s.base, caseId, "text", inventedText, {}, {
      beforeResponseEnd(req, res, text) {
        previewId = JSON.parse(text).previewId;
        assert.equal(steps.getPreview(ticket, previewId).previewId, previewId);
        if (mode === "synchronous write failure") loseResponse(req, res);
        else setImmediate(() => {
          loseResponse(req, res);
          res.destroy();
        });
        return false;
      }
    }), /Synthetic response loss/u);
    assert.ok(previewId);
    assert.throws(() => steps.getPreview(ticket, previewId), { code: "RUNNER_JOURNAL_PREVIEW_GONE" });
    assert.equal((await upload(s.base, caseId, "text", inventedText)).status, 200);
  });
}

test("a text preview writes nothing, shows only counts, dates and opaque id, picks the ordered dates, and hands BOM and text to stage 3 only", async (t) => {
  const s = await trialServer(t);
  const [a] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const overridden = [];
  const fsDefault = fsSync.default;
  const attempts = [];
  const forbid = (object, name) => {
    if (!Object.hasOwn(object, name)) return;
    const previous = object[name];
    overridden.push(() => { object[name] = previous; });
    object[name] = (...args) => {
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
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(result).sort(), ["bytes", "dateOrders", "kind", "pdf", "preferred", "previewId"]);
  assert.equal(result.preferred, "day_first");
  const { day_first: day, month_first: month } = result.dateOrders;
  assert.deepEqual([day.firstDate, day.lastDate, day.entries, day.undatedEntries, day.writingDays, day.ambiguousDates, day.outOfOrder, month.outOfOrder],
    ["2020-03-20", "2020-04-03", 4, 2, 2, 1, 0, 1]);
  assert.deepEqual(day.reading, { pages: 2, unreadablePages: 0, heldBackPages: 0, calls: 3, minimumSeconds: 90, maximumSeconds: 270 });
  assert.match(result.previewId, /^[0-9a-f]{64}$/u);
  const steps = s.trial.journalSteps;
  const internal = steps.getPreview(steps.admit(a), result.previewId);
  assert.equal(internal.readings.day_first.map(({ text }) => text).join("\n\n"), inventedText.toString("utf8"));
  assert.equal(internal.sourceSha256, createHash("sha256").update(inventedText).digest("hex"));
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, null);
  await s.trial.flushLogs();
  assert.doesNotMatch(JSON.stringify([result, consoleLines, await fs.readdir(s.home, { recursive: true })]), new RegExp(PLANTED, "u"));
});

test("previews are case-bound, replaceable, limited to three, expire at fifteen minutes, and disappear on Cancel, Delete and restart", async (t) => {
  const s = await trialServer(t, { labels: ["Synthetic one", "Synthetic two", "Synthetic three", "Synthetic four"] });
  const cases = s.clientCases;
  await setWords(s.home, ...cases.map(() => stampConsent(2)));
  let clock = Date.parse(T0);
  const { parseSourceFile } = await import("../src/journal-import/parsers/index.mjs");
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
  assert.throws(() => steps.getPreview(steps.admit(a), first.previewId), gone);
  const bPreview = await add(b);
  await add(c);
  await assert.rejects(add(d), { code: "RUNNER_JOURNAL_PREVIEWS_FULL" });
  assert.throws(() => freshService().getPreview(steps.admit(a), replaced.previewId), gone);
  assert.deepEqual(await steps.cancel({ caseId: b, previewId: bPreview.previewId }), { cancelled: true });
  assert.throws(() => steps.getPreview(steps.admit(b), bPreview.previewId), gone);
  const dPreview = await add(d);
  const release = await steps.stopForDeletion(d);
  assert.throws(() => steps.admit(d), { code: "RUNNER_JOURNAL_CASE_DELETING" });
  release();
  assert.throws(() => steps.getPreview(steps.admit(d), dPreview.previewId), gone);
  clock += JOURNAL_PREVIEW_TTL_MS - 1;
  assert.equal(steps.getPreview(steps.admit(a), replaced.previewId).previewId, replaced.previewId);
  clock += 1;
  for (const { callback, timer } of timers) { clearTimeout(timer); callback(); }
  assert.equal(signals.get(a).aborted, true, "the timer drops the idle preview before any lookup");
  assert.throws(() => steps.getPreview(steps.admit(a), replaced.previewId), gone);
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

test("People uploads bytes without a filename, shows both date orders and enables the reading, and cancels by case and id", async (t) => {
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
  assert.doesNotMatch(JSON.stringify([request.url, request.headers]), new RegExp(filename, "u"));
  assert.equal(p.stored(), initialStorage);
  const counts = p.document.querySelector("#runner-journal-counts");
  assert.match(counts.textContent, /2020-04-03/u);
  const order = p.document.querySelector("#runner-journal-date-order");
  order.value = "month_first";
  order.dispatchEvent(new p.document.defaultView.Event("change"));
  assert.match(counts.textContent, /2020-03-04/u);
  const read = p.document.querySelector("#runner-journal-read");
  assert.equal(read.disabled, false);
  assert.equal(read.hidden, false);
  p.page.confirm = false;
  read.click();
  assert.match(p.asked.at(-1), /whole journal goes to OpenAI, page by page.*signed-in Codex on your ChatGPT plan/su);
  assert.equal(p.fetched.some(({ url }) => url === "/v1/runner/journal/read"), false);
  p.page.confirm = true;
  p.document.querySelector("#runner-journal-cancel").click();
  assert.equal(p.document.querySelector("#runner-journal-preview").hidden, false);
  assert.deepEqual(JSON.parse(p.fetched.find(({ url }) => url === cancelRoute).body), { caseId: CASE_A, previewId });
  cancelAnswer.resolve({ ok: true, json: async () => ({ cancelled: true }) });
  await p.settle();
  assert.equal(p.document.querySelector("#runner-journal-preview").hidden, true);
  p.button(1, "Key for a copy from the server").click();
  await p.settle();
  assert.equal(p.document.querySelector("#runner-people output:not([hidden])").textContent, "SyntheticPublicKey");
});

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

async function pendingSealedCopy(t, options, paragraphs = ["Invented passage for cancellation."]) {
  const s = await trialServer(t, options);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = await sealedFor(t, s, caseId, paragraphs);
  const key = JSON.parse(await fs.readFile(path.join(clientJournalFolder(s.home, caseId), "copy-key.json"), "utf8"));
  const bundle = openJournalCopy(JSON.parse(bytes), { publicKey: key.public_key, privateKey: key.private_key });
  await ensureReadingKey(s.home, caseId);
  const corpusId = await withReadingKey(s.home, caseId, (key) => {
    const digest = createHmac("sha256", key).update("server-copy\0")
      .update(JSON.stringify([bundle.source, bundle.exported_at, bundle.content_sha256])).digest("hex");
    return `journal-copy-${digest.slice(0, 32)}`;
  });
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
    const open = fs.open.bind(fs);
    const rename = fs.rename.bind(fs);
    let stopped = false;
    let writesAfterWithdrawal = 0;
    const intercepted = t.mock.method(fs, "open", async (file, ...args) => {
      const handle = await open(file, ...args);
      if (!stopped && args[0] === "wx" && path.dirname(file) === directory && file.includes(".journal-object.json.")) {
        const sync = handle.sync.bind(handle);
        t.mock.method(handle, "sync", async () => {
          await sync();
          if (chunks) {
            const object = JSON.parse(await fs.readFile(file, "utf8"));
            if (!object.object_id.includes(":representation:") || object.chunk_index !== 1) return;
          }
          await commandConsent(s.home, "withdraw");
          if (chunks) await commandConsent(s.home, "confirm");
          stopped = true;
        });
      }
      return handle;
    });
    const observe = t.mock.method(fs, "rename", async (from, to) => {
      if (stopped && path.dirname(to) === directory && to.endsWith(".journal-object.json")) writesAfterWithdrawal += 1;
      await rename(from, to);
    });
    try {
      const response = await upload(s.base, caseId, "sealed", bytes);
      assert.equal(stopped, true);
      assert.equal(writesAfterWithdrawal, 0);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, "RUNNER_JOURNAL_CONSENT");
      await assertUnmadeCopy();
    } finally { intercepted.mock.restore(); observe.mock.restore(); }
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
  test(`${stop} removes the staged sealed copy and reservation and allows the same file to be retried`, { timeout: 15_000 }, async (t) => {
    const { s, caseId, bytes, directory, assertUnmadeCopy } = await pendingSealedCopy(t);
    const uploadId = randomUUID();
    const rename = fs.rename.bind(fs);
    let stopped = false;
    let deletion, withdrawal;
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
        withdrawal = post(s.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: ["journal"] });
      } else if (stop === "Delete") {
        // With the vault refusing Delete, the import still has to roll back its own writes.
        s.refuseNextDelete();
        deletion = post(s.base, "/v1/case/delete", { caseId, confirmation: "DELETE" });
        while (!s.trial.journalSteps.deleting(caseId)) await new Promise((resolve) => setImmediate(resolve));
      } else {
        throw new Error("Synthetic failure after the first encrypted write");
      }
    });
    let response;
    try {
      response = await upload(s.base, caseId, "sealed", bytes, { "x-runner-journal-upload": uploadId });
    } finally {
      intercepted.mock.restore();
      if (withdrawal) assert.equal((await withdrawal).status, 200);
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
    assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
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
    assert.equal((await response.json()).kind, "sealed");
    assert.equal(cancelled, true);
    assert.equal((await readRunnerClients(s.home)).clients[0].journal.corpus_id, corpusId);
  } finally { intercepted.mock.restore(); }
});

for (const warning of ["list_not_synced", "lock_left"]) {
  test(`a named sealed copy stays kept after ${warning} and the page explains what to do`, { timeout: 15_000 }, async (t) => {
    const { s, caseId, bytes, corpusId, directory } = await pendingSealedCopy(t);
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
    assert.deepEqual([body.kind, body.passages, body.warning], ["sealed", 1, warning]);
    assert.ok(body.records > 0);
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
  const questionsPath = path.join(await tempDir(t, "round-2-questions"), "invented-questions.json");
  await fs.writeFile(questionsPath, JSON.stringify({ schema_version: 1, kind: "journal_cold_questions", author: "person", questions: [
    { id: "known", question: "What color is the invented lantern?", answerable: true, evidence_quotes: [quote] },
    { id: "unknown", question: "Who painted the invented lantern?", answerable: false, evidence_quotes: [] }
  ] }), { mode: 0o600 });
  const marker = path.join(clientJournalFolder(s.home, caseId), COLD_TEST_ATTEMPT_FILE);
  pause = true;
  const importing = upload(s.base, caseId, "sealed", bytes);
  await checking;
  try {
    await assert.rejects(runClientColdTest({ home: s.home, number: 1, questionsPath, provider: "mixed",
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
  let deletion;
  const intercepted = t.mock.method(fs, "rename", async (from, to) => {
    await rename(from, to);
    if (!to.endsWith(".journal-object.json")) return;
    const object = JSON.parse(await fs.readFile(to, "utf8"));
    if (object.case_id !== caseId || !object.object_id.includes(":representation:")) return;
    chunks.push(object.chunk_index);
    if (chunks.length === 1) {
      deletion = post(s.base, "/v1/case/delete", { caseId, confirmation: "DELETE" });
      // The Delete route raises its guard before it waits for the current import.
      while (!s.trial.journalSteps.deleting(caseId)) await new Promise((resolve) => setImmediate(resolve));
    }
  });
  try {
    const response = await upload(s.base, caseId, "sealed", bytes);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "RUNNER_JOURNAL_CASE_DELETED");
    assert.deepEqual(chunks, [0]);
  } finally {
    intercepted.mock.restore();
    if (deletion) assert.equal((await deletion).status, 200);
  }
});

const READ = "/v1/runner/journal/read";
const STATUS = "/v1/runner/journal/status";
const COPY = "/v1/runner/journal/copy";
const miniature = (number) => `March ${number}, 2020\n\nReadingzorb number ${number} keeps an invented yellow lantern.`;
const pdfFixture = (texts, pictures = []) => ({
  source: { format: "pdf", mime_type: "application/pdf", byte_length: 16 },
  pages: texts.map((_text, i) => ({ disposition: "readable", image_inventory: pictures.includes(i + 1) ? [{}] : [] })),
  representations: texts.map((text, i) => ({ representation_id: `synthetic:${i}`, text }))
});
const sourceResult = (packet, mark = []) => ({
  reading: {
    schema_version: "1.0", page: packet.page, source_page_sha256: packet.source_page_sha256,
    source_read_complete: true, reviewed_modalities: "text", source_specific_understanding: "An invented observation.",
    exact_source_anchors: [{ exact_text: packet.text.trim().split("\n").at(-1), occurrence: null }],
    source_findings: [{ statement: "An invented lantern.", required_qualifiers: [], anchor_indices: [0] }]
  },
  dying_mark: mark
});
const synthesisResult = (packet) => ({
  schema_version: "1.0", provisional_longitudinal_summary: "An invented summary.", known_vs_new_reconciled: true,
  longitudinal_counterexamples_checked: true, meaningful_changes: [],
  source_evidence_refs: packet.observations.length ? packet.observations.map(({ evidence_ref }) => evidence_ref)
    : packet.prior_summaries.flatMap(({ source_evidence_refs }) => source_evidence_refs)
});
function readingWorker(respond = (_packet, result) => result) {
  const calls = [];
  let active = 0;
  return {
    calls,
    async call(input) {
      await input.withSend(() => {});
      assert.equal(++active, 1, "reading calls are serial");
      try {
        const packet = JSON.parse(input.user);
        calls.push({ packet, input });
        const value = await respond(packet, packet.page ? sourceResult(packet) : synthesisResult(packet), input);
        return { value, receipt: { provider: "openai", model: "stand-in", session_id: String(calls.length) } };
      } finally { active -= 1; }
    }
  };
}

async function pollValue(read, message) {
  for (let i = 0; i < 200; i += 1) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

async function waitingCodex(t, dir, { holdProbe = false, reply = false } = {}) {
  const command = path.join(dir, "waiting-codex");
  const marker = path.join(dir, "worker-packet.json");
  await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--help")) {
  if (!${holdProbe}) {
    console.log("--ephemeral --json --sandbox --skip-git-repo-check -c --output-schema --ignore-user-config --ignore-rules");
    process.exit(0);
  }
  keepWaiting(null);
} else if (process.argv.slice(2).join(" ") === "login status") {
  console.error("Logged in using ChatGPT");
} else {
  let packet = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { packet += chunk; });
  process.stdin.on("end", () => keepWaiting(${reply} ? packet : JSON.parse(packet)));
}
function keepWaiting(packet) {
  // Several reply roles can start together. Keep the first PID for the kill fixture.
  try {
    fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, packet }), { flag: ${reply} ? "wx" : "w" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  setInterval(() => {}, 1000);
}
`, { mode: 0o700 });
  let pid;
  t.after(() => {
    if (pid) try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  });
  return { command, async received({ afterPid } = {}) {
    const record = await pollValue(() => fs.readFile(marker, "utf8").then(JSON.parse).then(
      (record) => record.pid === afterPid ? null : record).catch((error) => {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      return null;
    }), "The stand-in worker never received a packet.");
    pid = record.pid;
    return record;
  } };
}

function serveTrialChild(t, s, { launcher, command = "/unused-invented-codex", setup = "" }) {
  const serve = new URL("../src/cli/serve.mjs", import.meta.url);
  const port = 19797;
  const base = `http://127.0.0.1:${port}`;
  const child = fork(s.home, [], {
    env: serverEnvironment({ ...s.prepared, trialDir: s.home, clientTokens: s.prepared.clientTokens,
      provider: "codex", port, launcher, base: { HOME: s.home, TMPDIR: s.home, PATH: process.env.PATH, CODEX_COMMAND: command } }),
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    // Carry requests over IPC so this runs offline. The child still boots serve.mjs
    // and uses the real loopback startup, HTTP handler and trial-folder lock.
    execArgv: ["--input-type=module", "--eval", `
      import { Server } from "node:net";
      import { EventEmitter } from "node:events";
      import { Readable } from "node:stream";
      let handler;
      Server.prototype.listen = function () {
        handler ??= this.listeners("request")[0];
        Object.defineProperty(this, "listening", { value: true, configurable: true });
        this.address = () => ({ port: ${port} });
        this.close = (callback) => queueMicrotask(callback);
        this.closeAllConnections = () => {};
        queueMicrotask(() => this.emit("listening"));
        return this;
      };
      process.on("message", async ({ id, url, method, headers, body }) => {
        if (!handler) return process.send({ id, status: null });
        const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, url, headers, complete: true });
        const res = Object.assign(new EventEmitter(), {
          setHeader() {},
          writeHead(status) { this.status = status; this.headersSent = true; },
          end(text) {
            this.writableEnded = this.writableFinished = true;
            process.send({ id, status: this.status, body: JSON.parse(text) });
            this.emit("finish");
          }
        });
        await handler(req, res);
      });
      ${setup}
      await import(${JSON.stringify(serve.href)});
    `]
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  let sequence = 0;
  async function request(url, { method = "GET", headers = {}, body = null } = {}) {
    const id = ++sequence;
    const answer = new Promise((resolve, reject) => {
      const receive = (reply) => {
        if (reply.id !== id) return;
        child.off("exit", stopped);
        child.off("message", receive);
        resolve(reply);
      };
      const stopped = () => {
        child.off("message", receive);
        reject(new Error("The fixture server exited during the request."));
      };
      child.on("message", receive);
      child.once("exit", stopped);
    });
    child.send({ id, url, method, headers: { host: `127.0.0.1:${port}`, origin: base, ...headers }, body });
    return answer;
  }
  return { child, exited, request, stderr: () => stderr, health: () => pollValue(async () => {
    const reply = await request("/health");
    return reply.status === 200 ? reply.body : null;
  }, "The server did not answer /health while the launcher held the lock.") };
}

async function journalStatus(s, caseId, headers = {}) {
  const response = await request(`${s.base}${STATUS}?caseId=${caseId}`, { headers: { origin: s.base, ...headers } });
  return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() };
}

async function waitJournal(s, caseId, predicate, attempts = 500) {
  let status;
  for (let i = 0; i < attempts; i += 1) {
    status = (await journalStatus(s, caseId)).body;
    if (predicate(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Journal did not reach expected state: ${JSON.stringify(status)}`);
}

async function previewAndRead(s, caseId, bytes = Buffer.from("%PDF-invented-1"), kind = "pdf", dateOrder = "day_first") {
  const answer = await upload(s.base, caseId, kind, bytes);
  const preview = await answer.json();
  assert.equal(answer.status, 200, JSON.stringify(preview));
  const started = await post(s.base, READ, { caseId, dateOrder, previewId: preview.previewId, confirmed: true });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  return preview;
}

async function stepAccess(t, s, caseId, step = "copy") {
  const providers = await loadDevelopmentPrivateCaseProviders(s.prepared.credentialsPath);
  t.after(() => providers.close());
  const grant = journalStepGrant(caseId, step);
  return { service: createPrivateCaseAccessService({ rootDir: providers.rootDir, authorizationProvider: grant.authorizationProvider,
    keyProvider: providers.keyProvider, allowDevelopmentFileProvider: true }), auth: grant.authContext, root: providers.rootDir };
}

async function journalOf(s, caseId) {
  const list = await readRunnerClients(s.home);
  return list.own_journal?.case_id === caseId ? list.own_journal : list.clients.find((item) => item.case_id === caseId)?.journal;
}

test("stage 3: the sealed reading sees only page and journal-only summary packets, and a verified copy waits for its cold test", { timeout: 15_000 }, async (t) => {
  const firstPage = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const worker = readingWorker(async (packet, result) => {
    if (packet.page === 1) { firstPage.resolve(); await release.promise; result.dying_mark = [0]; }
    if (packet.page === 2) delete result.dying_mark;
    if (packet.page === 3) result.dying_mark = [99];
    return result;
  });
  const sources = Array.from({ length: 13 }, (_, i) => miniature(i + 1));
  sources[0] = "March 1, 2020\n\nÉlan before the mark.\n\nReadingzorb keeps an invented café lantern 🏮.";
  const s = await trialServer(t, { readingParser: async () => pdfFixture(sources), readingWorker: worker, provider: "claude" });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = Buffer.from("%PDF-Planted-Original-Bytes-Never-Archived");
  const response = await upload(s.base, caseId, "pdf", bytes);
  const preview = await response.json();
  assert.equal(worker.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(preview), /Readingzorb/u);
  const payload = { caseId, previewId: preview.previewId, dateOrder: "day_first", confirmed: true };
  assert.equal((await post(s.base, READ, { ...payload, confirmed: false })).status, 400);
  await setWords(s.home, stampConsent(1));
  assert.equal((await post(s.base, READ, payload)).json.code, "RUNNER_JOURNAL_CONSENT_WORDS");
  await assert.rejects(fs.stat(clientJournalFolder(s.home, caseId)), { code: "ENOENT" });
  assert.equal((await journalOf(s, caseId)).reading, undefined);
  assert.equal((await journalStatus(s, caseId, { origin: "http://another.example" })).status, 403);
  assert.equal((await journalStatus(s, caseId, { authorization: "Bearer invented" })).status, 403);
  assert.equal((await journalStatus(s, CASE_A)).status, 404);
  await setWords(s.home, { ...stampConsent(2), confirmed_at: "2026-11-28T09:00:00.000Z" });
  assert.equal((await post(s.base, READ, payload)).json.code, "RUNNER_JOURNAL_PREVIEW_GONE");
  await previewAndRead(s, caseId, bytes);
  await firstPage.promise;
  const reading = (await journalOf(s, caseId)).reading;
  const uploadDigest = createHash("sha256").update(bytes).digest("hex");
  assert.doesNotMatch(await fs.readFile(path.join(s.home, "clients.json"), "utf8"), new RegExp(uploadDigest, "u"));
  const access = await stepAccess(t, s, caseId);
  const status = await journalStatus(s, caseId);
  assert.equal(status.cache, "no-store");
  assert.equal(status.body.reading.page, 1);
  assert.equal(status.body.copy, null);
  assert.equal((await post(s.base, COPY, { caseId })).json.code, "RUNNER_JOURNAL_READING_BUSY");
  await access.service.withJournalCorpus(caseId, reading.corpus_id, {}, async ({ corpusStore, reference }) => {
    assert.equal(reference.active_generation, null);
    for (const [i, source] of sources.entries()) assert.equal((await readReadingObject(corpusStore, readingPageId(i + 1))).text, source);
    assert.equal(await readReadingObject(corpusStore, READING_RECEIPTS), null);
  }, access.auth);
  const keyPath = path.join(clientJournalFolder(s.home, caseId), "reading-key.json");
  assert.equal((await fs.stat(keyPath)).mode & 0o777, 0o600);
  release.resolve();
  const finished = await waitJournal(s, caseId, ({ copy }) => Boolean(copy));
  assert.deepEqual(finished.copy, { state: "copied", pages: 13, passages: 26, tested: false });
  assert.doesNotMatch(JSON.stringify([status, finished]), /Readingzorb|Quillabrandt|journal-upload-|reading-[a-f0-9]{32}/u);
  const kept = await journalOf(s, caseId);
  assert.equal(kept.reading, undefined);
  const key = await readReadingKey(s.home, caseId);
  try {
    const fingerprint = (domain, value) => createHmac("sha256", key).update(domain + "\0").update(value).digest("hex");
    assert.deepEqual(kept.uploads, [fingerprint("upload", uploadDigest)]);
    assert.equal(reading.source_sha256, fingerprint("source", sources.map(rawSha).join("")));
  } finally { key.fill(0); }
  const clearList = await fs.readFile(path.join(s.home, "clients.json"), "utf8");
  assert.ok(!clearList.includes(uploadDigest) && !clearList.includes(rawSha(sources.map(rawSha).join(""))));
  const pagePackets = worker.calls.filter(({ packet }) => packet.page);
  assert.deepEqual(pagePackets.map(({ packet }) => packet.text), sources);
  const common = ["protocol_version", "output_schema_id", "assigned_core_ids", "source_locators", "expected_generation", "controller_provenance_tag", "grant_purpose"];
  for (const { packet, input } of pagePackets) {
    assert.deepEqual(Object.keys(packet), [...common, "page", "source_page_sha256", "text", "required_modalities"]);
    assert.equal(packet.expected_generation, reading.token);
    assert.equal(packet.source_page_sha256, createHash("sha256").update(packet.text).digest("hex"));
    assert.equal(packet.required_modalities, "text");
    assert.doesNotMatch(input.user, new RegExp(`${caseId}|${reading.corpus_id}|Quillabrandt|Planted-Original-Bytes`, "u"));
  }
  const summaries = worker.calls.filter(({ packet }) => !packet.page);
  assert.equal(summaries.length, 3);
  assert.deepEqual(summaries.map(({ packet }) => [packet.observations.length, packet.prior_summaries.length]), [[12, 0], [1, 0], [0, 2]]);
  for (const { packet, input } of summaries) {
    assert.deepEqual(Object.keys(packet), [...common, "observations", "prior_summaries", "known_state", "review_scope"]);
    assert.deepEqual(packet.known_state, { source_scope: "journal_only", known_vs_new_scope: "imported_journal_only", case_history_comparison: "pending_separate_authorized_step" });
    assert.doesNotMatch(input.user, /exact_source_anchors|Readingzorb|Quillabrandt/u);
  }
  await access.service.withJournalCorpus(caseId, kept.corpus_id, {}, async ({ corpusStore, reference }) => {
    const manifest = await corpusStore.readJsonObject({ objectId: reference.manifest_object_id });
    assert.match(manifest.generation, /:quotes:quote-index-v4-day-first$/u);
    assert.deepEqual(manifest.permitted_uses, ["organize_search", "session_use"]);
    assert.deepEqual((await readGenerationDirectory(manifest, corpusStore)).archives, []);
    for (const name of ["quote_meta", "quote_months", "quote_terms", "reading_terms", "reading_meta"]) assert.ok(manifest.indexes[name].length, name);
    assert.ok((await readReadingObject(corpusStore, READING_RECEIPTS)).transitions.every(({ receipt }) => /^[a-f0-9]{64}$/u.test(receipt.attestation_hmac_sha256)));
    const marks = await Promise.all([1, 2, 3].map(async (page) => (await readReadingObject(corpusStore, readingEvidenceId(page))).dying_mark));
    assert.deepEqual(marks, [[{ start_byte: Buffer.byteLength("March 1, 2020\n\nÉlan before the mark.\n\n"), end_byte: Buffer.byteLength(sources[0]) }], null, null]);
  }, access.auth);
  const gate = createRunnerJournalGate({ trialDir: s.home, caseAccessService: access.service, readerFor: unwanted });
  assert.equal((await gate.freezeResponseEvidenceJournal({ caseId, authContext: access.auth })).omissions[0].reason, "cold_test_receipt_missing");
});

test("stage 3: retry only absent evidence or a timed-out page, and hold refused passages across another upload", { timeout: 10_000 }, async (t) => {
  const byPage = new Map();
  const worker = readingWorker((packet, result) => {
    if (!packet.page) return result;
    const call = (byPage.get(packet.page) ?? 0) + 1;
    byPage.set(packet.page, call);
    if (packet.page === 1) return { reading: { malformed: true } };
    if (packet.page === 2 && call === 1) return { ...result, reading: { ...result.reading, exact_source_anchors: [{ exact_text: "absent", occurrence: null }] } };
    if (packet.page === 3 && call === 1) throw Object.assign(new Error("invented timeout with Readingzorb words"), { code: "TIMEOUT" });
    if (packet.page === 6) throw Object.assign(new Error("invented refusal"), { code: "REFUSED" });
    return result;
  });
  let sources = [miniature(1), miniature(2), miniature(3), miniature(4), "", miniature(6)];
  let pictures = [4];
  const s = await trialServer(t, { readingParser: async () => pdfFixture(sources, pictures), readingWorker: worker });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId);
  const pending = await waitJournal(s, caseId, ({ reading }) => reading?.state === "pending");
  assert.deepEqual(pending.reading.pending.map(({ page, reason, retryable }) => [page, reason, retryable]), [
    [1, "reader_output_invalid", false], [2, "reader_evidence_invalid", true], [3, "reader_unavailable", true],
    [4, "visual_pending", false], [5, "source_unavailable", false], [6, "tool_refused", false]
  ]);
  assert.equal((await post(s.base, COPY, { caseId })).json.code, "RUNNER_JOURNAL_READING_NOT_COMPLETE");
  assert.equal((await post(s.base, READ, { caseId, mode: "again" })).status, 202);
  await waitJournal(s, caseId, ({ reading }) => reading?.state === "pending" && reading.read === 2);
  assert.deepEqual([...byPage], [[1, 3], [2, 2], [3, 2], [6, 1]]);
  const file = path.join(clientJournalFolder(s.home, caseId), "reading-held-back.json");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const held = await fs.readFile(file, "utf8");
  assert.doesNotMatch(held, /Readingzorb/u);
  assert.ok(!held.includes(rawSha(miniature(6).split("\n").at(-1))), "new held-back entries are keyed");
  assert.equal((await post(s.base, cancelRoute, { caseId })).status, 200);
  sources = ["An unrelated invented passage.\n\n" + miniature(1).split("\n").at(-1)];
  pictures = [];
  const count = worker.calls.length;
  await previewAndRead(s, caseId, Buffer.from("%PDF-invented-2"));
  await waitJournal(s, caseId, ({ reading }) => reading?.state === "pending");
  assert.equal(worker.calls.length, count, "a refused sentence with a different page digest was held back");
});

test("stage 3: Stop ends an attempt and Restart pauses it before closing admissions", { timeout: 12_000 }, async (t) => {
  const pageTwo = Promise.withResolvers();
  const late = Promise.withResolvers();
  const rerun = Promise.withResolvers();
  const restartCanFinish = Promise.withResolvers();
  t.after(() => { late.resolve(); restartCanFinish.resolve(); });
  const launched = [];
  const calls = [];
  const worker = {
    async call(input) {
      await input.withSend(() => {});
      const packet = JSON.parse(input.user);
      calls.push(packet.page ?? "summary");
      if (packet.page === 2 && calls.length === 2) {
        pageTwo.resolve(input.signal);
        await late.promise; // Deliberately returns an answer after the abort.
      } else if (packet.page === 2) {
        rerun.resolve(input.signal);
        await restartCanFinish.promise;
      }
      return { value: packet.page ? sourceResult(packet) : synthesisResult(packet),
        receipt: { provider: "openai", model: "stand-in", session_id: "invented" } };
    }
  };
  const s = await trialServer(t, { readingParser: async () => pdfFixture([miniature(1), miniature(2), miniature(3)]), readingWorker: worker,
    launcher: { ask: async (action) => { launched.push(action); throw new Error("invented launcher failure"); } } });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId);
  const firstSignal = await pageTwo.promise;
  const firstAbort = once(firstSignal, "abort");
  let stopReturned = false;
  const stopping = post(s.base, `${READ}/stop`, { caseId }).then((reply) => { stopReturned = true; return reply; });
  await firstAbort;
  let goReturned = false;
  const going = post(s.base, READ, { caseId }).then((reply) => { goReturned = true; return reply; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stopReturned, false, "Stop waits for the aborted worker");
  assert.equal(goReturned, false, "Go waits for the aborted worker");
  assert.deepEqual(calls, [1, 2]);
  late.resolve();
  assert.equal((await stopping).status, 200);
  assert.equal((await going).status, 202);
  const secondSignal = await rerun.promise;
  const access = await stepAccess(t, s, caseId);
  const { reading } = await journalOf(s, caseId);
  await access.service.withJournalCorpus(caseId, reading.corpus_id, {}, async ({ corpusStore }) => {
    assert.equal(await readReadingObject(corpusStore, readingEvidenceId(2)), null);
  }, access.auth);
  const restarting = post(s.base, "/v1/runner/restart", { confirmed: true });
  await once(secondSignal, "abort");
  assert.deepEqual(launched, []);
  assert.equal((await post(s.base, READ, { caseId })).json.code, "RUNNER_CLOSING");
  restartCanFinish.resolve();
  assert.equal((await restarting).status, 503);
  const paused = await waitJournal(s, caseId, ({ reading }) => reading?.state === "stopped");
  assert.equal(paused.reading.read, 1);
  assert.deepEqual(calls, [1, 2, 2]);
  const fresh = s.freshServer();
  assert.equal((await journalStatus(fresh, caseId)).body.reading.state, "stopped");
  assert.deepEqual(calls, [1, 2, 2], "a fresh service does not resume on its own");
  assert.equal((await post(fresh.base, READ, { caseId })).status, 202);
  await waitJournal(fresh, caseId, ({ copy }) => Boolean(copy));
  assert.deepEqual(calls, [1, 2, 2, 2, 3, "summary"]);
  assert.deepEqual(launched, ["restart"]);
});

test("stage 3: Restart during the encrypted write leaves the page for a fresh service to send", { timeout: 8000 }, async (t) => {
  const synced = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  t.after(() => finishWrite.resolve());
  const worker = readingWorker();
  const s = await trialServer(t, { readingParser: async () => pdfFixture([miniature(1)]), readingWorker: worker,
    launcher: { ask: async () => {} } });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const objectName = createHash("sha256").update([readingEvidenceId(1), 1, 0].join("\0")).digest("hex") + ".journal-object.json";
  const open = fs.open;
  let intercepted = false;
  t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (!intercepted && args[0] === "wx" && path.basename(file).startsWith(objectName + ".") && file.endsWith(".tmp")) {
      intercepted = true;
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, "sync", async () => {
        await sync();
        synced.resolve(file);
        await finishWrite.promise;
      });
    }
    return handle;
  });
  await previewAndRead(s, caseId);
  const temporary = await synced.promise;
  const aborted = once(worker.calls[0].input.signal, "abort");
  const restarting = post(s.base, "/v1/runner/restart", { confirmed: true });
  await aborted;
  finishWrite.resolve();
  assert.equal((await restarting).status, 202);
  await assert.rejects(fs.stat(temporary), { code: "ENOENT" });
  const readFile = path.join(path.dirname(temporary), objectName);
  await assert.rejects(fs.stat(readFile), { code: "ENOENT" });
  const fresh = s.freshServer();
  assert.equal((await post(fresh.base, READ, { caseId })).status, 202);
  await waitJournal(fresh, caseId, ({ copy }) => Boolean(copy));
  assert.deepEqual(worker.calls.map(({ packet }) => packet.page ?? "summary"), [1, 1, "summary"]);
});

test("stage 3: a chunk committed before Restart cannot block a different answer", { timeout: 12_000 }, async (t) => {
  const firstChunk = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let pageCalls = 0;
  const anchor = "x".repeat(1200);
  const worker = readingWorker((packet, result) => {
    if (packet.page) fillLargestPageAnswer(result, anchor, ++pageCalls === 1 ? "X" : "Y");
    return result;
  });
  const s = await trialServer(t, {
    readingParser: async () => pdfFixture([miniature(1) + "\n\n" + anchor]), readingWorker: worker,
    launcher: { ask: async () => {} },
    wrapStepAccess: (service) => Object.create(service, { withJournalCorpus: { value: async (...args) => {
      const fn = args[3];
      args[3] = (state) => fn({ ...state, corpusStore: {
        ...state.corpusStore,
        writeChunkedOriginal(input) {
          if (pageCalls !== 1 || !input.objectId.startsWith(readingEvidenceId(1) + ":data")) {
            return state.corpusStore.writeChunkedOriginal(input);
          }
          let checks = 0;
          return state.corpusStore.writeChunkedOriginal({ ...input, async check() {
            if (++checks === 2) {
              firstChunk.resolve(input.objectId);
              await release.promise;
            }
            await input.check();
          } });
        }
      } });
      return service.withJournalCorpus(...args);
    } } })
  });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId);
  const chunkId = await firstChunk.promise;
  const { reading } = await journalOf(s, caseId);
  const aborted = once(worker.calls[0].input.signal, "abort");
  const restarting = post(s.base, "/v1/runner/restart", { confirmed: true });
  await aborted;
  release.resolve();
  assert.equal((await restarting).status, 202);
  const access = await stepAccess(t, s, caseId);
  await access.service.withJournalCorpus(caseId, reading.corpus_id, {}, async ({ corpusStore }) => {
    assert.equal(await readReadingObject(corpusStore, readingEvidenceId(1)), null);
    const bytes = await corpusStore.readObject({ objectId: chunkId, chunkIndex: 0 });
    assert.equal(bytes.length, JOURNAL_BINARY_CHUNK_BYTES);
    bytes.fill(0);
  }, access.auth);
  const fresh = s.freshServer();
  assert.equal((await post(fresh.base, READ, { caseId })).status, 202);
  const finished = await waitJournal(fresh, caseId, ({ copy, reading }) => Boolean(copy || reading?.code));
  assert.ok(finished.copy, JSON.stringify(finished.reading));
  assert.equal(pageCalls, 2);
  await access.service.withJournalCorpus(caseId, reading.corpus_id, {}, async ({ corpusStore }) => {
    const answer = await readReadingObject(corpusStore, readingEvidenceId(1));
    assert.match(answer.observation.source_specific_understanding, /^Y/u);
  }, access.auth);
});

test("stage 3: a prepublication write can be retried without a model, while forged, stale or missing receipts and changed stored page bytes block generation", { timeout: 18_000 }, async (t) => {
  for (const fault of ["forged", "stale", "missing", "bytes", "prepublication"]) {
    await t.test(fault, async (t) => {
      let tamper = true;
      let builds = 0;
      const worker = readingWorker();
      const s = await trialServer(t, {
        readingParser: async () => pdfFixture([miniature(1)]), readingWorker: worker,
        wrapStepAccess: (service) => Object.create(service, { withJournalCorpus: { value: async (...args) => {
          const fn = args[3];
          args[3] = (state) => fn({ ...state, corpusStore: {
            ...state.corpusStore,
            async readJsonObject(input) {
              const value = await state.corpusStore.readJsonObject(input);
              if (tamper && worker.calls.some(({ packet }) => !packet.page) && args[2].requiredScope === "case:write") {
                if (input.objectId === READING_RECEIPTS) {
                  if (fault === "forged") value.transitions[2].receipt.attestation_hmac_sha256 = "0".repeat(64);
                  if (fault === "stale") value.generation = "reading-" + "1".repeat(32);
                  if (fault === "missing") throw Object.assign(new Error("synthetic disappearance"), { code: "ENOENT" });
                }
                if (input.objectId === readingPageId(1) && fault === "bytes") value.text = "invented but altered after signing";
              }
              return value;
            },
            async writeJsonObject(input) {
              if (input.objectId.startsWith("graph:")) {
                builds += 1;
                if (fault === "prepublication" && tamper) {
                  await state.corpusStore.writeJsonObject(input);  // The object made it to disk before the failure.
                  throw Object.assign(new Error("invented disk failure"), { code: "ENOSPC" });
                }
              }
              return state.corpusStore.writeJsonObject(input);
            }
          } });
          return service.withJournalCorpus(...args);
        } } })
      });
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      await previewAndRead(s, caseId);
      const held = await waitJournal(s, caseId, ({ reading }) => reading?.state === "copy_ready" && reading.code);
      assert.equal(held.copy, null);
      if (fault === "bytes") assert.equal(held.reading.code, "JOURNAL_READING_FIRST_PAGE_BINDING_INVALID");
      const saved = await journalOf(s, caseId);
      assert.equal(saved.corpus_id, null);
      assert.equal(saved.uploads, undefined);
      assert.equal(builds, fault === "prepublication" ? 1 : 0);
      const count = worker.calls.length;
      tamper = false;
      assert.equal((await post(s.base, COPY, { caseId })).status, 202);
      await waitJournal(s, caseId, ({ copy }) => Boolean(copy));
      assert.equal(worker.calls.length, count);
    });
  }
});

test("stage 3: a published copy is busy until naming, and withdrawal or bytes that fail session-use verification tombstone it", { timeout: 45_000 }, async (t) => {
  for (const fault of ["bytes", "reader", "withdraw", "cancel", "delete", "delete lock refused", "delete vault refused", "rename"]) {
    await t.test(fault, async (t) => {
      const inReadback = Promise.withResolvers();
      const release = Promise.withResolvers();
      t.after(() => release.resolve());
      let readingId, announced = false;
      const s = await trialServer(t, {
        launcher: { ask: unwanted },
        readingParser: async () => pdfFixture([miniature(1)]), readingWorker: readingWorker(),
        wrapStepAccess: (service) => Object.create(service, { withJournalCorpus: { value: async (...args) => {
          const fn = args[3];
          args[3] = async (state) => {
            if (args[2].requiredScope === "case:read" && state.reference.active_generation && !announced) {
              announced = true;
              readingId = args[1];
              inReadback.resolve(state.reference);
              await release.promise;
              if (fault === "bytes" || fault === "reader") {
                const corpusStore = { ...state.corpusStore, async readJsonObject(input) {
                  const value = await state.corpusStore.readJsonObject(input);
                  if (fault === "bytes" && input.objectId.includes(":representation:")) value.text = "wrong encrypted source bytes";
                  if (fault === "reader" && input.objectId.includes(":index:record_lookup:")) value.entries = [];
                  return value;
                } };
                return fn({ ...state, corpusStore });
              }
            }
            return fn(state);
          };
          return service.withJournalCorpus(...args);
        } } })
      });
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2), stampConsent(2));
      const bytes = Buffer.from("%PDF-invented-1");
      await previewAndRead(s, caseId, bytes);
      await inReadback.promise;
      for (const action of ["stop", "restart"]) {
        const busy = await post(s.base, `/v1/runner/${action}`, { confirmed: true });
        assert.equal(busy.json.code, "RUNNER_BUSY");
        assert.ok(busy.json.running.includes("copy"));
      }
      assert.equal((await journalOf(s, caseId)).uploads, undefined);
      let deletion, withdrawal;
      switch (fault) {
        case "withdraw":
          withdrawal = post(s.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: ["journal"] });
          await pollValue(async () => (await journalOf(s, caseId)).consent.withdrawn_at, "The page did not record withdrawal.");
          break;
        case "cancel":
          assert.equal((await post(s.base, cancelRoute, { caseId })).status, 200);
          break;
        case "delete":
        case "delete lock refused":
        case "delete vault refused": {
          const deleting = new AsyncLocalStorage();
          if (fault === "delete lock refused") {
            const open = fs.open;
            t.mock.method(fs, "open", async (file, ...args) => {
              if (deleting.getStore() && file === path.join(s.home, TRIAL_FOLDER_LOCK_FILE) && args[0] === "wx") {
                throw Object.assign(new Error("Invented Delete lock failure"), { code: "EACCES" });
              }
              return open(file, ...args);
            });
          }
          if (fault === "delete vault refused") s.refuseNextDelete();
          deletion = deleting.run(true, () => post(s.base, "/v1/case/delete", { caseId, confirmation: "DELETE" }));
          for (let i = 0; i < 200 && !s.trial.journalSteps.deleting(caseId); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
          assert.equal((await journalStatus(s, caseId)).body.code, "RUNNER_JOURNAL_CASE_DELETING");
          break;
        }
        case "rename": {
          const rename = fs.rename;
          fs.rename = async (from, to) => {
            if (to === path.join(s.home, "clients.json")) throw Object.assign(new Error("invented list rename failure"), { code: "ENOSPC" });
            return rename(from, to);
          };
          t.after(() => { fs.rename = rename; });
          break;
        }
        default: break;
      }
      release.resolve();
      if (withdrawal) assert.equal((await withdrawal).status, 200);
      if (deletion) {
        const reply = await deletion;
        if (fault === "delete lock refused") {
          assert.equal(reply.json.code, "EACCES");
          assert.deepEqual(s.order, []);
        } else if (fault === "delete vault refused") {
          assert.equal(reply.json.code, "PRIVATE_CASE_ACCESS_DENIED");
          assert.deepEqual(s.order, ["vault refused"]);
        } else assert.equal(reply.status, 200);
      }
      await waitJournal(s, caseId, ({ reading }) => !reading || reading.state === "unavailable");
      const access = await stepAccess(t, s, caseId);
      if (fault === "delete") {
        await assert.rejects(access.service.loadPrivateRuntimeCase(caseId, access.auth), { code: "PRIVATE_CASE_NOT_FOUND" });
      } else {
        const reference = (await access.service.inspectJournalCorpus(caseId, readingId,
          { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth)).reference;
        assert.equal(reference.active_generation, null);
        assert.equal(reference.visibility_epoch, 1);
        if (deletion) {
          const gate = createRunnerJournalGate({ trialDir: s.home, caseAccessService: access.service, readerFor: unwanted });
          assert.equal(await gate.openNow({ caseId, authContext: access.auth }), false);
        }
      }
      const journal = await journalOf(s, caseId);
      assert.equal(journal.corpus_id, null);
      assert.equal(journal.uploads, undefined);
    });
  }
});

test("round 3: a second reading of the same bytes is refused before staging or sending", { timeout: 12_000 }, async (t) => {
  const readyToSend = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const publications = [];
  const worker = readingWorker();
  const s = await trialServer(t, {
    readingParser: async () => pdfFixture([miniature(1)]), readingWorker: {
      async call(input) {
        readyToSend.resolve();
        await release.promise;
        return worker.call(input);
      }
    },
    wrapStepAccess: (service) => Object.create(service, {
      publishJournalGeneration: { value: (...args) => {
        publications.push(args[0]);
        return service.publishJournalGeneration(...args);
      } }
    })
  });
  const [caseId, other] = s.clientCases;
  await setWords(s.home, stampConsent(2), stampConsent(2));
  const bytes = Buffer.from("%PDF-competing-invented-copies");
  const second = await upload(s.base, other, "pdf", bytes);
  assert.equal(second.status, 200);
  const { previewId } = await second.json();
  await previewAndRead(s, caseId, bytes);
  await readyToSend.promise;
  assert.equal(worker.calls.length, 0);
  const refused = await post(s.base, READ, { caseId: other, previewId, dateOrder: "day_first", confirmed: true });
  assert.deepEqual([refused.status, refused.json], [409, { code: "RUNNER_JOURNAL_FILE_OTHER_CASE", error: "This file is already being read or was copied for another person." }]);
  assert.equal(worker.calls.length, 0);
  assert.equal((await journalOf(s, other)).reading, undefined);
  assert.equal((await journalOf(s, other)).upload_claim, undefined);
  assert.deepEqual(publications, []);
  release.resolve();
  await waitJournal(s, caseId, ({ copy }) => Boolean(copy));
  assert.deepEqual(publications, [caseId]);
  assert.ok(worker.calls.length > 0);
  const journal = await journalOf(s, caseId);
  assert.equal(journal.upload_claim, undefined);
  const access = await stepAccess(t, s, caseId);
  const { reference } = await access.service.inspectJournalCorpus(caseId, journal.corpus_id,
    { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth);
  assert.ok(reference.active_generation);
});

test("stage 3: Cancel after a rollback failure leaves an unnamed publication for the next start's sweep", { timeout: 8000 }, async (t) => {
  for (const fault of ["lock timeout", "tombstone write"]) {
    await t.test(fault, async (t) => {
      let refuseLock = false;
      let rejectReadback = true;
      let refuseTombstone = fault === "tombstone write";
      const s = await trialServer(t, {
        readingParser: async () => pdfFixture([miniature(1)]), readingWorker: readingWorker(),
        wrapStepAccess: (service) => Object.create(service, {
          withJournalCorpus: { value: async (...args) => {
            const fn = args[3];
            args[3] = (state) => {
              if (rejectReadback && args[2].requiredScope === "case:read" && state.reference.active_generation) {
                rejectReadback = false;
                refuseLock = fault === "lock timeout";
                throw new Error("Invented readback failure");
              }
              return fn(state);
            };
            return service.withJournalCorpus(...args);
          } },
          tombstoneJournalCorpus: { value: async (...args) => {
            if (refuseTombstone) {
              refuseTombstone = false;
              throw Object.assign(new Error("Invented tombstone write failure"), { code: "ENOSPC" });
            }
            return service.tombstoneJournalCorpus(...args);
          } }
        })
      });
      const open = fs.open;
      t.mock.method(fs, "open", async (file, ...args) => {
        if (refuseLock && file === path.join(s.home, TRIAL_FOLDER_LOCK_FILE) && args[0] === "wx") {
          refuseLock = false;
          throw Object.assign(new Error("Invented rollback lock timeout"), { code: "RUNNER_FOLDER_LOCKED" });
        }
        return open(file, ...args);
      });
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      await previewAndRead(s, caseId);
      const failed = await waitJournal(s, caseId, ({ reading }) => reading?.state === "unavailable" && reading.code);
      assert.equal(failed.reading.code, fault === "lock timeout" ? "RUNNER_FOLDER_BUSY" : "ENOSPC");
      const { reading } = await journalOf(s, caseId);
      assert.equal((await post(s.base, cancelRoute, { caseId })).status, 200);
      const cancelled = await journalOf(s, caseId);
      assert.equal(cancelled.reading, undefined);
      assert.equal(cancelled.corpus_id, null);
      const access = await stepAccess(t, s, caseId);
      const inspect = async () => (await access.service.inspectJournalCorpus(caseId, reading.corpus_id,
        { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth)).reference;
      assert.ok((await inspect()).active_generation);
      const gate = createRunnerJournalGate({ trialDir: s.home, caseAccessService: s.service, readerFor: unwanted });
      assert.equal(await gate.openNow({ caseId, authContext: s.authFor(caseId) }), false);
      const fresh = s.freshServer();
      await fresh.trial.journalSteps.sweep();
      const swept = await inspect();
      assert.equal(swept.active_generation, null);
      assert.equal(swept.visibility_epoch, 1);
    });
  }
});

test("stage 3: the owner's reading and copy use the same gate, and sweep and Delete remove unfinished publications and the reading key", { timeout: 12_000 }, async (t) => {
  const worker = readingWorker();
  const s = await trialServer(t, { labels: [], readingParser: async () => pdfFixture([miniature(1)]), readingWorker: worker });
  const caseId = s.ownCase;
  const ownConsent = await post(s.base, "/v1/runner/consent", { caseId, action: "confirm", parts: ["journal"], words: 2,
    revision: await revisionOf(s.base, caseId) });
  assert.equal(ownConsent.status, 200);
  await previewAndRead(s, caseId);
  await waitJournal(s, caseId, ({ copy }) => Boolean(copy));
  const own = await journalOf(s, caseId);
  const access = await stepAccess(t, s, caseId);
  const orphan = "journal-upload-" + "5".repeat(32);
  await access.service.createJournalCorpus(caseId, { corpusId: orphan, manifestObjectId: "synthetic:staging" }, access.auth);
  await access.service.publishJournalGeneration(caseId, { corpusId: orphan, generation: "synthetic:generation", manifestObjectId: "synthetic:manifest" }, access.auth);
  await s.trial.journalSteps.sweep();
  const record = await access.service.loadPrivateRuntimeCase(caseId, access.auth);
  assert.equal(record.journal_corpora.find(({ corpus_id }) => corpus_id === orphan).active_generation, null);
  assert.ok(record.journal_corpora.find(({ corpus_id }) => corpus_id === own.corpus_id).active_generation);
  const gate = createRunnerJournalGate({ trialDir: s.home, caseAccessService: access.service, ownCaseId: caseId, readerFor: unwanted });
  assert.equal((await gate.freezeResponseEvidenceJournal({ caseId, authContext: access.auth })).omissions[0].reason, "cold_test_receipt_missing");
  const deleted = await post(s.base, "/v1/case/delete", { caseId, confirmation: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await journalOf(s, caseId), { case_id: caseId, corpus_id: null, consent: own.consent });
  await assert.rejects(fs.stat(clientJournalFolder(s.home, caseId)), { code: "ENOENT" });
});

test("stage 3: launcher Start and Restart reach health while holding the lock before the sweep", { timeout: 14_000 }, async (t) => {
  for (const launcher of [false, true]) {
    await t.test(launcher ? "icon launcher" : "terminal Start", async (t) => {
      const s = await trialServer(t, { labels: [] });
      const caseId = s.ownCase;
      const access = await stepAccess(t, s, caseId);
      const orphan = "journal-upload-" + "6".repeat(32);
      await access.service.createJournalCorpus(caseId, { corpusId: orphan, manifestObjectId: "synthetic:staging" }, access.auth);
      await access.service.publishJournalGeneration(caseId, { corpusId: orphan, generation: "synthetic:generation", manifestObjectId: "synthetic:manifest" }, access.auth);
      const publication = async () => (await access.service.inspectJournalCorpus(caseId, orphan,
        { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth)).reference.active_generation;
      const statusRoute = `${STATUS}?caseId=${caseId}`;
      let server;
      await withTrialFolderLock(s.home, async () => {
        server = serveTrialChild(t, s, { launcher });
        const health = await server.health();
        assert.equal(health.runnerTrial, "on");
        assert.equal(health.runnerLauncher, launcher ? "on" : "off");
        const busy = await server.request(statusRoute);
        assert.equal(busy.status, 503);
        assert.equal(busy.body.code, "RUNNER_FOLDER_BUSY");
        assert.equal(await publication(), "synthetic:generation");
      });
      await pollValue(async () => (await server.request(statusRoute)).status === 200, "Journal admissions did not reopen after the sweep.");
      assert.equal(await publication(), null);
    });
  }
});

test("stage 3: server shutdown reaps the sealed worker started by a reading", { timeout: 14_000 }, async (t) => {
  for (const [label, launcher, holdProbe] of [["terminal SIGTERM", false, false], ["launcher disconnect", true, false],
    ["terminal SIGTERM during the worker probe", false, true]]) {
    await t.test(label, async (t) => {
      const s = await trialServer(t);
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      const fake = await waitingCodex(t, s.home, { holdProbe });
      const server = serveTrialChild(t, s, { launcher, command: fake.command });
      assert.equal((await server.health()).runnerTrial, "on");
      await pollValue(async () => (await server.request(`${STATUS}?caseId=${caseId}`)).status === 200, "The journal startup sweep did not finish.");
      const upload = await server.request(previewRoute, { method: "POST", headers: {
        "content-type": "application/octet-stream", "x-runner-case": caseId, "x-runner-journal-kind": "text"
      }, body: miniature(1) });
      assert.equal(upload.status, 200, JSON.stringify(upload.body));
      const started = await server.request(READ, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ caseId, dateOrder: "day_first", previewId: upload.body.previewId, confirmed: true }) });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const { pid, packet } = await fake.received();
      assert.equal(packet?.page ?? null, holdProbe ? null : 1);
      if (launcher) server.child.disconnect();
      else server.child.kill("SIGTERM");
      assert.deepEqual(await server.exited, [0, null]);
      assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
    });
  }
});

test("stage 3: aborting the sealed Codex worker kills its subprocess before it settles", { timeout: 5000 }, async (t) => {
  const dir = await tempDir(t, "reading-abort");
  const marker = path.join(dir, "pid");
  const command = path.join(dir, "invented-codex");
  await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.slice(2).join(" ") === "login status") {
  console.log("Logged in using ChatGPT");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, args: process.argv }));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const worker = new SealedCodexWorker({ command, environment: { CODEX_HOME: dir }, effort: "medium" });
  worker.capabilities = async () => ({ flags: {} });
  const abort = new AbortController();
  t.after(() => abort.abort());
  const running = worker.call({ system: "Invented instructions.", user: "Invented packet.", schema: { type: "object" },
    timeoutMs: 3000, stage: "source_reader", signal: abort.signal });
  const done = assert.rejects(running, { message: "Invented stop" });
  let processInfo;
  for (let i = 0; !processInfo && i < 200; i += 1) {
    processInfo = await fs.readFile(marker, "utf8").then(JSON.parse).catch(() => null);
    if (!processInfo) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(processInfo);
  assert.ok(processInfo.args.includes("model_reasoning_effort=\"medium\""));
  assert.ok(processInfo.args.includes("--ephemeral"));
  assert.ok(processInfo.args.includes("read-only"));
  abort.abort(new Error("Invented stop"));
  let deadline;
  try {
    await Promise.race([done, new Promise((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("The worker waited for its timeout instead of handling the abort.")), 1000);
    })]);
  } finally { clearTimeout(deadline); }
  assert.throws(() => process.kill(processInfo.pid, 0), { code: "ESRCH" });
});

test("stage 3: a subprocess deadline settles with a pipe held outside the killed group", { timeout: 5000 }, async (t) => {
  const dir = await tempDir(t, "subprocess-deadline");
  const marker = path.join(dir, "pids");
  const closedPipe = path.join(dir, "closed-pipe");
  const escapedWorker = `
    let closed = false;
    process.stdout.on("error", (error) => {
      if (error.code !== "EPIPE") throw error;
      closed = true;
      require("node:fs").writeFileSync(process.argv[1], "closed");
    });
    setInterval(() => { if (!closed) process.stdout.write("invented data"); }, 25);
  `;
  const worker = `
    const { spawn } = require("node:child_process");
    const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(escapedWorker)}, process.argv[2]], {
      detached: true, stdio: ["ignore", 1, 2]
    });
    require("node:fs").writeFileSync(process.argv[1], JSON.stringify([process.pid, descendant.pid]));
    setInterval(() => {}, 1000);
  `;
  const running = runSubprocess({ command: process.execPath, args: ["-e", worker, marker, closedPipe], timeoutMs: 800, label: "Invented worker" });
  const done = assert.rejects(running, { message: "Invented worker timed out after 800 ms." });
  const [pid, descendant] = await pollValue(() => fs.readFile(marker, "utf8").then(JSON.parse).catch(() => null), "The descendant didn't start.");
  let timer;
  try {
    await Promise.race([done, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The deadline waited for an escaped descendant's pipe.")), 1500);
    })]);
    assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
    assert.doesNotThrow(() => process.kill(descendant, 0), "the escaped descendant is still running");
    await pollValue(() => fs.readFile(closedPipe, "utf8").catch(() => null), "The deadline left the escaped descendant's pipe open.");
  } finally {
    clearTimeout(timer);
    process.kill(descendant, "SIGKILL");
    try { process.kill(-pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    await done;
  }
});

test("stage 3: subprocess abort retries SIGKILL and reports a group that outlasts the bound", { timeout: 6000 }, async (t) => {
  for (const persistent of [false, true]) {
    await t.test(persistent ? "group persists" : "group exits after another kill", async (t) => {
      const dir = await tempDir(t, "subprocess-group");
      const marker = path.join(dir, "pid");
      const worker = `
        process.on("SIGTERM", () => {});
        require("node:fs").writeFileSync(process.argv[1], String(process.pid));
        setInterval(() => {}, 1000);
      `;
      const abort = new AbortController();
      const running = runSubprocess({ command: process.execPath, args: ["-e", worker, marker], timeoutMs: 3500, signal: abort.signal });
      const done = assert.rejects(running, persistent
        ? { code: "SUBPROCESS_GROUP_STILL_RUNNING", message: "The subprocess group did not stop." }
        : { message: "Invented abort" });
      // Catch early on a mutant that settles with the wrong error.
      void done.catch(() => {});
      const pid = await pollValue(() => fs.readFile(marker, "utf8").then(Number).catch(() => null), "The worker didn't start.");
      const kill = process.kill;
      let signals = 0;
      t.mock.method(process, "kill", (target, signal) => {
        if (target === -pid && signal === "SIGKILL" && (++signals === 1 || persistent)) return true;
        return kill(target, signal);
      });
      try {
        kill(-pid, "SIGTERM");
        const started = performance.now();
        abort.abort(new Error("Invented abort"));
        await done;
        assert.ok(performance.now() - started < 1900, "abort settles within its fixed grace");
        assert.ok(signals > 1, "abort sent SIGKILL again while the group existed");
        if (persistent) assert.doesNotThrow(() => kill(-pid, 0));
        else assert.throws(() => kill(-pid, 0), { code: "ESRCH" });
      } finally {
        try { kill(-pid, "SIGKILL"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    });
  }
});

test("stage 3: a persistent group is reported at the deadline and when abort interrupts its grace", { timeout: 8000 }, async (t) => {
  for (const abortInGrace of [false, true]) {
    await t.test(abortInGrace ? "abort during deadline grace" : "deadline without abort", async (t) => {
      const dir = await tempDir(t, "deadline-abort");
      const marker = path.join(dir, "pid");
      const worker = `
    require("node:fs").writeFileSync(process.argv[1], String(process.pid));
    setInterval(() => {}, 1000);
      `;
      const abort = new AbortController();
      const running = runSubprocess({ command: process.execPath, args: ["-e", worker, marker], timeoutMs: 800, signal: abort.signal });
      const done = assert.rejects(running, { code: "SUBPROCESS_GROUP_STILL_RUNNING" });
      void done.catch(() => {});
      const pid = await pollValue(() => fs.readFile(marker, "utf8").then(Number).catch(() => null), "The worker didn't start.");
      const kill = process.kill;
      let signals = 0;
      let abortedAt;
      t.mock.method(process, "kill", (target, signal) => {
        if (target !== -pid || signal !== "SIGKILL") return kill(target, signal);
        if (++signals === 1 && abortInGrace) queueMicrotask(() => {
          abortedAt = performance.now();
          abort.abort(new Error("Invented stop in the deadline grace"));
        });
        return true;
      });
      try {
        await done;
        assert.equal(abort.signal.aborted, abortInGrace);
        if (abortInGrace) {
          assert.ok(signals > 1, "abort rechecked and retried SIGKILL during deadline grace");
          assert.ok(performance.now() - abortedAt > 750, "the deadline grace did not end the abort check early");
        }
        assert.doesNotThrow(() => kill(-pid, 0));
      } finally { kill(-pid, "SIGKILL"); }
    });
  }
});

test("stage 3: Stop reports a surviving sealed worker and Go and Restart refuse while its group exists", { timeout: 10_000 }, async (t) => {
  const dir = await tempDir(t, "reading-group");
  const fake = await waitingCodex(t, dir);
  const worker = new SealedCodexWorker({ command: fake.command, environment: { CODEX_HOME: dir } });
  const launched = [];
  const s = await trialServer(t, { readingWorker: worker, launcher: { async ask(action) { launched.push(action); } } });
  t.after(() => s.trial.journalSteps.shutdown());
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId, Buffer.from(miniature(1)), "text");
  const { pid, packet } = await fake.received();
  assert.equal(packet.page, 1);
  const kill = process.kill;
  let signals = 0;
  const intercept = t.mock.method(process, "kill", (target, signal) => {
    if (target !== -pid || signal !== "SIGKILL") return kill(target, signal);
    signals += 1;
    return true;
  });
  const refused = {
    status: 409,
    json: { code: "SUBPROCESS_GROUP_STILL_RUNNING", error: "The reading's worker may still be running. Try again in a moment." },
    text: null
  };
  try {
    const stopping = post(s.base, `${READ}/stop`, { caseId });
    await pollValue(() => signals > 0, "Stop did not signal the worker.");
    const going = post(s.base, READ, { caseId });
    assert.deepEqual(await Promise.all([stopping, going]), [refused, refused]);
    assert.equal((await journalStatus(s, caseId)).body.reading.code, refused.json.code);
    assert.deepEqual(await post(s.base, "/v1/runner/restart", { confirmed: true }), refused);
    assert.deepEqual(launched, []);
    assert.doesNotThrow(() => kill(-pid, 0));
  } finally {
    intercept.mock.restore();
    kill(-pid, "SIGKILL");
    await pollValue(() => {
      try { kill(-pid, 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }, "The stand-in group did not exit.");
  }
  assert.equal((await post(s.base, READ, { caseId })).status, 202);
  assert.equal((await fake.received({ afterPid: pid })).packet.page, 1);
  assert.equal((await post(s.base, `${READ}/stop`, { caseId })).status, 200);
  assert.equal((await post(s.base, "/v1/runner/restart", { confirmed: true })).status, 202);
  assert.deepEqual(launched, ["restart"]);
});

test("stage 3: a reading stops and restarts while an ordinary reply's shared capability probe is still running", { timeout: 10_000 }, async (t) => {
  const dir = await tempDir(t, "shared-probe");
  const fake = await waitingCodex(t, dir, { holdProbe: true });
  const ordinary = new SealedCodexWorker({ command: fake.command, environment: { CODEX_HOME: dir } });
  const reading = new SealedCodexWorker({ command: fake.command, environment: { CODEX_HOME: dir } });
  const capabilities = reading.capabilities;
  let waits = 0;
  t.mock.method(reading, "capabilities", function (signal) {
    const result = capabilities.call(this, signal);
    waits += 1;
    return result;
  });
  const s = await trialServer(t, { readingWorker: reading, launcher: { async ask() {} } });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const ordinaryReply = ordinary.call({ system: "Invented instructions.", user: "Invented reply packet.", schema: {}, stage: "reply" });
  const ordinaryDone = assert.rejects(ordinaryReply, { code: "PRIVATE_INFERENCE_ISOLATION_UNAVAILABLE" });
  void ordinaryDone.catch(() => {});
  const { pid, packet } = await fake.received();
  assert.equal(packet, null);
  async function promptly(response) {
    let timer;
    try {
      return await Promise.race([response, new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("The reading waited for the ordinary reply's help probe.")), 2000);
      })]);
    } finally { clearTimeout(timer); }
  }
  try {
    await previewAndRead(s, caseId, Buffer.from(miniature(1)), "text");
    await pollValue(() => waits === 1, "The reading did not join the help probe.");
    assert.equal((await promptly(post(s.base, `${READ}/stop`, { caseId }))).status, 200);
    assert.equal((await promptly(post(s.base, READ, { caseId }))).status, 202);
    await pollValue(() => waits === 2, "Go did not start another reading attempt.");
    assert.equal((await promptly(post(s.base, "/v1/runner/restart", { confirmed: true }))).status, 202);
    assert.doesNotThrow(() => process.kill(-pid, 0), "the ordinary reply still owns its help probe");
  } finally {
    process.kill(-pid, "SIGKILL");
    await ordinaryDone;
  }
});

test("stage 3: version 2 alone authorizes GPT's questions and confirmation in the earlier words cannot dispatch a packet", { timeout: 10_000 }, async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(1));
  const paragraphs = inventedParagraphs({ size: 40 });
  assert.equal((await upload(s.base, caseId, "sealed", await sealedFor(t, s, caseId, paragraphs))).status, 200);
  let sent = 0;
  const options = { home: s.home, number: 1, gptQuestions: true, provider: "mixed", workerFor: () => ({ call: unwanted }),
    questionWorker: { async call({ beforeSend }) {
      await beforeSend();
      sent += 1;
      throw Object.assign(new Error("Invented GPT dispatch"), { code: "PLAN_LIMIT" });
    } } };
  await assert.rejects(runClientColdTest(options), /Ask again in the new words/u);
  assert.equal(sent, 0);
  await assert.rejects(fs.stat(path.join(clientJournalFolder(s.home, caseId), COLD_TEST_ATTEMPT_FILE)), { code: "ENOENT" });
  await setWords(s.home, stampConsent(2));
  await assert.rejects(runClientColdTest(options), /Invented GPT dispatch/u);
  assert.equal(sent, 1);
});

test("stage 3: People sends the selected date order after disclosure and renders private progress, Read again and the untested result", async (t) => {
  const one = { entries: 1, passages: 2, undatedEntries: 0, ambiguousDates: 1, outOfOrder: 0, writingDays: 1, questionFloorMet: false,
    reading: { pages: 1, unreadablePages: 0, heldBackPages: 0, calls: 2, minimumSeconds: 60, maximumSeconds: 180 } };
  const statusRoute = `${STATUS}?caseId=${CASE_A}`;
  const status = (reading, copy = null) => ({ status: 200, body: { consent: "confirmed", words: 2, reading, copy } });
  const previewId = "4".repeat(64);
  const reading = { state: "reading", pages: 3, read: 1, shortenedPages: 1, pending: [], toRead: 2, page: 2, minutes: 6, minutesLeft: 4, calls: 3 };
  const pending = { ...reading, state: "pending", page: null, toRead: 0, pending: [
    { page: 2, reason: "reader_unavailable", retryable: true }, { page: 3, reason: "reader_output_invalid", retryable: false }
  ] };
  const p = await peoplePage(t, { view: viewOf([clientEntry({ consent: "confirmed", words: 2 })]), answers: {
    [previewRoute]: [{ status: 200, body: { kind: "text", previewId, bytes: 20, dateOrders: { month_first: one, day_first: one }, preferred: "month_first", pdf: null } }],
    [READ]: [{ status: 202, body: { accepted: true } }],
    [statusRoute]: [{ status: 503, body: { code: "RUNNER_FOLDER_BUSY" } },
      status(reading), status({ ...reading, state: "stopped", code: "SUBPROCESS_GROUP_STILL_RUNNING" }),
      status(pending), status(null, { state: "copied", pages: 3, passages: 6, shortenedPages: 2, tested: false })]
  } });
  await vm.runInContext("loadRunnerJournalStatuses()", p.context);
  assert.match(p.document.querySelector(".runner-person-journal-progress").textContent, /The journal steps are busy checking for unfinished copies/u);
  const stored = p.stored();
  vm.runInContext("runnerTrial.journalReadingWithClaude = true", p.context);
  p.button(0, "Add journal").click();
  await vm.runInContext('uploadRunnerJournal({ name: "invented.txt", size: 20 })', p.context);
  p.document.querySelector("#runner-journal-date-order").value = "day_first";
  p.document.querySelector("#runner-journal-read").click();
  await p.settle();
  assert.deepEqual(JSON.parse(p.fetched.find(({ url }) => url === READ).body), { caseId: CASE_A, previewId, dateOrder: "day_first", confirmed: true });
  assert.match(p.asked[0], /whole journal goes to OpenAI.*even when the replies use Claude/u);
  assert.match(p.asked[0], /on your ChatGPT plan/u);
  assert.match(p.document.querySelector(".runner-person-journal-progress").textContent, /Reading: page 2 of 3.*about 4 minutes left.*Calls made: 3/u);
  assert.match(p.document.querySelector(".runner-person-journal-progress").textContent, /Page observations shortened for the summary: 1\./u);
  assert.ok(p.button(0, "Stop"));
  await vm.runInContext("loadRunnerJournalStatuses()", p.context);
  assert.match(p.document.querySelector(".runner-person-journal-progress").textContent, /The reading's worker may still be running\./u);
  await vm.runInContext("loadRunnerJournalStatuses()", p.context);
  assert.ok(p.button(0, "Read again"));
  assert.match(p.document.querySelector(".runner-person-journal-progress").textContent, /Page 3 — GPT didn't answer in the form/u);
  const posted = () => p.fetched.filter(({ method }) => method === "POST");
  const beforeDeclining = posted();
  p.page.confirm = false;
  p.button(0, "Read again").click();
  await p.settle();
  assert.match(p.asked.at(-1), /The pages that can be read again go to OpenAI.*on your ChatGPT plan/u);
  assert.deepEqual(posted(), beforeDeclining, "declining the retry sends no POST");
  p.page.confirm = true;
  p.button(0, "Read again").click();
  await p.settle();
  assert.deepEqual(JSON.parse(p.fetched.filter(({ url }) => url === READ).at(-1).body), { caseId: CASE_A, mode: "again" });
  assert.match(p.document.querySelector(".runner-person-journal-progress").textContent, /Copied in: 3 pages, 6 passages.*Not tested yet: no reply uses it/u);
  assert.match(p.document.querySelector(".runner-person-journal-progress").textContent, /Page observations shortened for the summary: 2\./u);
  assert.equal(p.stored(), stored);
});

test("stage 3: a CLI withdrawal aborts an in-flight reading and that answer is skipped even if the worker returns it", { timeout: 8000 }, async (t) => {
  const underway = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const worker = readingWorker(async (_packet, result, { signal }) => {
    underway.resolve(signal);
    await release.promise;
    return result;
  });
  const s = await trialServer(t, { readingParser: async () => pdfFixture([miniature(1), miniature(2)]), readingWorker: worker });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId);
  const signal = await underway.promise;
  const aborted = once(signal, "abort");
  await commandConsent(s.home, "withdraw");
  await aborted;
  release.resolve();
  const paused = await waitJournal(s, caseId, ({ reading, consent }) => reading?.state === "stopped" && consent === "withdrawn");
  assert.equal(paused.reading.read, 0);
  assert.equal(worker.calls.length, 1);
  const journal = await journalOf(s, caseId);
  const access = await stepAccess(t, s, caseId);
  await access.service.withJournalCorpus(caseId, journal.reading.corpus_id, {}, async ({ corpusStore }) => {
    assert.equal(await readReadingObject(corpusStore, readingEvidenceId(1)), null);
  }, access.auth);
  assert.equal((await post(s.base, READ, { caseId })).json.code, "RUNNER_JOURNAL_CONSENT_WORDS");
});

test("stage 3: the CLI cannot record withdrawal between the final check and the worker's stdin handoff", { timeout: 8000 }, async (t) => {
  const handingOff = Promise.withResolvers();
  const writePacket = Promise.withResolvers();
  const closeInput = Promise.withResolvers();
  const unlocked = Promise.withResolvers();
  const dir = await tempDir(t, "send-lock");
  const fake = await waitingCodex(t, dir);
  const worker = new SealedCodexWorker({ command: fake.command, environment: { CODEX_HOME: dir } });
  const s = await trialServer(t, { readingParser: async () => pdfFixture([miniature(1)]), readingWorker: worker });
  t.after(async () => {
    writePacket.resolve();
    closeInput.resolve();
    await s.trial.journalSteps.shutdown();
  });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const end = Socket.prototype.end;
  t.mock.method(Socket.prototype, "end", function (data, callback) {
    if (typeof data !== "string" || !data.includes('"output_schema_id":"source-reading-result"')) return end.apply(this, arguments);
    handingOff.resolve();
    void writePacket.promise.then(() => {
      end.call(this, data, (error) => { void closeInput.promise.then(() => callback(error)); });
    });
    return this;
  });
  await previewAndRead(s, caseId);
  await handingOff.promise;
  const withdrawal = commandConsent(s.home, "withdraw", unlocked.resolve);
  void withdrawal.catch(() => {});
  let pid;
  try {
    assert.equal(await unlocked.promise, "EEXIST", "the CLI tried the same lock during the handoff");
    assert.equal((await journalOf(s, caseId)).consent.withdrawn_at, null);
    writePacket.resolve();
    const received = await fake.received();
    pid = received.pid;
    assert.equal(received.packet.page, 1);
    assert.equal((await journalOf(s, caseId)).consent.withdrawn_at, null);
  } finally {
    writePacket.resolve();
    closeInput.resolve();
    await withdrawal.catch(() => {});
  }
  await withdrawal;
  await s.trial.journalSteps.shutdown();
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  const journal = await journalOf(s, caseId);
  assert.notEqual(journal.consent.withdrawn_at, null);
  const access = await stepAccess(t, s, caseId);
  await access.service.withJournalCorpus(caseId, journal.reading.corpus_id, {}, async ({ corpusStore }) => {
    assert.equal(await readReadingObject(corpusStore, readingEvidenceId(1)), null);
  }, access.auth);
});

const longest = (size, prefix = "X") => prefix + "\u0001".repeat(size - 1);

function fillLargestPageAnswer(result, anchor, prefix) {
  result.reading.source_specific_understanding = longest(2500, prefix);
  result.reading.exact_source_anchors = Array.from({ length: 25 }, () => ({ exact_text: anchor, occurrence: null }));
  result.reading.source_findings = Array.from({ length: 30 }, () => ({
    statement: longest(4000), required_qualifiers: Array(20).fill(longest(1000)),
    anchor_indices: Array.from({ length: 10 }, (_, i) => i)
  }));
}

test("stage 3: the largest valid page answer still produces a summary and stays complete in encrypted storage", { timeout: 12_000 }, async (t) => {
  const anchor = "x".repeat(1200);
  const understanding = longest(2500);
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let summarizing = false;
  let findings;
  const worker = readingWorker(async (packet, result) => {
    if (packet.page) {
      fillLargestPageAnswer(result, anchor);
      findings = result.reading.source_findings;
    } else {
      summarizing = true;
      await release.promise;
      assert.equal(packet.observations[0].source_specific_understanding, understanding);
      assert.deepEqual(packet.observations[0].source_findings, []);
      assert.ok(Buffer.byteLength(JSON.stringify(packet.observations[0])) <= 20_000);
    }
    return result;
  });
  const s = await trialServer(t, { readingParser: async () => pdfFixture([miniature(1) + "\n\n" + anchor]), readingWorker: worker });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId);
  const duringSummary = await waitJournal(s, caseId, ({ reading }) => summarizing || Boolean(reading?.code));
  assert.ok(summarizing, JSON.stringify(duringSummary.reading));
  assert.equal(duringSummary.reading.shortenedPages, 1);
  release.resolve();
  const finished = await waitJournal(s, caseId, ({ copy, reading }) => Boolean(copy) || Boolean(reading?.code));
  const { corpus_id: corpusId } = await journalOf(s, caseId);
  assert.ok(corpusId, "the maximum-size answer reached a summary and a named copy");
  assert.equal(finished.copy.shortenedPages, 1);
  assert.equal((await journalStatus(s.freshServer(), caseId)).body.copy.shortenedPages, 1);
  assert.deepEqual(worker.calls.map(({ packet }) => packet.page ?? "summary"), [1, "summary"]);
  const access = await stepAccess(t, s, caseId);
  await access.service.withJournalCorpus(caseId, corpusId, {}, async ({ corpusStore }) => {
    const { observation } = await readReadingObject(corpusStore, readingEvidenceId(1));
    assert.equal(observation.source_specific_understanding, understanding);
    assert.deepEqual(observation.source_findings, findings);
    assert.equal(observation.exact_source_anchors.length, 25);
  }, access.auth);
});

test("stage 3: Unicode code points at the schema limits reach the encrypted copy", { timeout: 8000 }, async (t) => {
  const overview = "Invented " + "🏮".repeat(2_491);
  const statement = "Invented " + "🏮".repeat(3_991);
  const qualifier = "Invented " + "🏮".repeat(991);
  const summary = "Invented " + "🏮".repeat(12_991);
  const worker = readingWorker((packet, result) => {
    if (packet.page) {
      result.reading.source_specific_understanding = overview;
      result.reading.source_findings[0].statement = statement;
      result.reading.source_findings[0].required_qualifiers = [qualifier];
    } else {
      assert.equal(packet.observations[0].source_specific_understanding, overview);
      result.provisional_longitudinal_summary = summary;
    }
    return result;
  });
  const s = await trialServer(t, { readingWorker: worker });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId, Buffer.from(miniature(1)), "text");
  const { copy, reading } = await waitJournal(s, caseId, (view) => Boolean(view.copy || view.reading?.code || view.reading?.state === "pending"));
  assert.ok(copy, JSON.stringify(reading));
  const { corpus_id: corpusId } = await journalOf(s, caseId);
  const access = await stepAccess(t, s, caseId);
  await access.service.withJournalCorpus(caseId, corpusId, {}, async ({ corpusStore }) => {
    const { observation } = await readReadingObject(corpusStore, readingEvidenceId(1));
    assert.equal(observation.source_specific_understanding, overview);
    assert.deepEqual(observation.source_findings[0], { statement, required_qualifiers: [qualifier], anchor_indices: [0] });
    const receipts = await readReadingObject(corpusStore, READING_RECEIPTS);
    const ref = receipts.transitions.find(({ stage }) => stage === "LONGITUDINAL_SYNTHESIZED").receipt.synthesis_evidence_ref;
    const saved = await readReadingObject(corpusStore, ref);
    assert.equal(saved.provisional_synthesis.provisional_longitudinal_summary, summary);
  }, access.auth);
});

test("stage 3: the dense 16-page reading estimates through the last aggregate, even after a retry", { timeout: 12_000 }, async (t) => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let aggregating = false;
  let retried = false;
  const worker = readingWorker(async (packet, result) => {
    if (packet.page) result.reading.source_specific_understanding = longest(2_500);
    else {
      if (!retried) {
        retried = true;
        return { malformed: true };
      }
      result.provisional_longitudinal_summary = longest(13_000);
      if (packet.review_scope === "chronological_aggregate:2:0") {
        aggregating = true;
        await release.promise;
      }
    }
    return result;
  });
  const sources = Array.from({ length: 16 }, (_, i) => miniature(i + 1));
  const s = await trialServer(t, { readingParser: async () => pdfFixture(sources), readingWorker: worker });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(T0) });
  const preview = await previewAndRead(s, caseId);
  assert.deepEqual(preview.dateOrders.day_first.reading, {
    pages: 16, unreadablePages: 0, heldBackPages: 0, calls: 31, minimumSeconds: 510, maximumSeconds: 2790
  });
  const active = await waitJournal(s, caseId, ({ reading }) => aggregating || Boolean(reading?.code));
  assert.equal(aggregating, true, JSON.stringify(active.reading));
  assert.equal(active.reading.read, 16);
  assert.equal(active.reading.calls, 32, "16 pages, 15 synthesis calls and one retry");
  assert.ok(active.reading.minutesLeft > 0, JSON.stringify(active.reading));
  release.resolve();
  await waitJournal(s, caseId, ({ copy }) => Boolean(copy));
});

test("stage 3: an invalid summary is asked twice more, then a fresh service reuses the saved pages", { timeout: 8000 }, async (t) => {
  let badSummary = true;
  const worker = readingWorker((packet, result) => packet.page || !badSummary ? result : { malformed: true });
  const s = await trialServer(t, { readingParser: async () => pdfFixture([miniature(1), miniature(2)]), readingWorker: worker });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  await previewAndRead(s, caseId);
  const stopped = await waitJournal(s, caseId, ({ reading }) => reading?.state === "stopped" && reading.code === "INVALID_STRUCTURED_OUTPUT");
  assert.equal(stopped.reading.read, 2);
  assert.equal(worker.calls.length, 5);
  assert.equal((await post(s.base, COPY, { caseId })).json.code, "RUNNER_JOURNAL_READING_NOT_COMPLETE");
  badSummary = false;
  const fresh = s.freshServer();
  assert.equal((await journalStatus(fresh, caseId)).body.reading.read, 2);
  assert.equal((await post(fresh.base, READ, { caseId })).status, 202);
  await waitJournal(fresh, caseId, ({ copy }) => Boolean(copy));
  assert.deepEqual(worker.calls.map(({ packet }) => packet.page ?? "summary"), [1, 2, "summary", "summary", "summary", "summary"]);
});

test("stage 3: Cancel before publication prevents it, and a lost publication acknowledgement leaves a tombstone", { timeout: 12_000 }, async (t) => {
  for (const fault of ["cancel before publication", "publish then throw"]) {
    await t.test(fault, async (t) => {
      const built = Promise.withResolvers();
      const release = Promise.withResolvers();
      t.after(() => release.resolve());
      let publishes = 0;
      const cancel = fault === "cancel before publication";
      const s = await trialServer(t, { readingParser: async () => pdfFixture([miniature(1)]), readingWorker: readingWorker(),
        wrapStepAccess: (service) => Object.create(service, {
          withJournalCorpus: { async value(...args) {
            const result = await service.withJournalCorpus(...args);
            if (result?.graph?.generation && cancel) {
              built.resolve();
              await release.promise;
            }
            return result;
          } },
          publishJournalGeneration: { async value(...args) {
            publishes += 1;
            await service.publishJournalGeneration(...args);
            throw Object.assign(new Error("Invented lost publication acknowledgement"), { code: "ENOSPC" });
          } }
        })
      });
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      await previewAndRead(s, caseId);
      const reading = (await journalOf(s, caseId)).reading;
      if (cancel) {
        await built.promise;
        assert.equal((await post(s.base, cancelRoute, { caseId })).status, 200);
        release.resolve();
      }
      await waitJournal(s, caseId, ({ reading }) => !reading || reading.state === "unavailable");
      assert.equal(publishes, cancel ? 0 : 1);
      const access = await stepAccess(t, s, caseId);
      const { reference } = await access.service.inspectJournalCorpus(caseId, reading.corpus_id,
        { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth);
      assert.equal(reference.active_generation, null);
      assert.equal(reference.visibility_epoch, cancel ? 0 : 1);
      assert.equal((await journalOf(s, caseId)).corpus_id, null);
    });
  }
});

const rawSha = (value) => createHash("sha256").update(value).digest("hex");

async function assertTrialFilesOmit(directory, values) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await assertTrialFilesOmit(file, values);
      continue;
    }
    const raw = await fs.readFile(file, "utf8");
    let bytes = raw;
    if (entry.name.endsWith(".journal-object.json")) {
      // Remove just the documented envelope checksum. The object ID and
      // every other field remain subject to the same check as the filename.
      const envelope = JSON.parse(raw);
      delete envelope.payload.sha256;
      bytes = JSON.stringify(envelope);
    }
    for (const value of values) {
      assert.ok(!entry.name.includes(value) && !bytes.includes(value), `Plain fingerprint found in ${file}: ${value}`);
    }
  }
}

test("whole PR: an old preview expires on CLI withdrawal even if the client reconfirms", { timeout: 10_000 }, async (t) => {
  const worker = readingWorker();
  const s = await trialServer(t, { readingWorker: worker });
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const steps = s.trial.journalSteps;
  const ticket = steps.admit(caseId);
  const preview = async () => {
    const answer = await upload(s.base, caseId, "text", Buffer.from(miniature(1)));
    assert.equal(answer.status, 200);
    return (await answer.json()).previewId;
  };
  const watched = await preview();
  await commandConsent(s.home, "withdraw");
  await pollValue(() => {
    try { steps.getPreview(ticket, watched); }
    catch (error) { if (error.code === "RUNNER_JOURNAL_PREVIEW_GONE") return true; throw error; }
    return false;
  }, "CLI withdrawal did not discard the ready preview.");
  await commandConsent(s.home, "confirm");
  assert.equal((await post(s.base, READ, { caseId, previewId: watched, dateOrder: "day_first", confirmed: true })).json.code, "RUNNER_JOURNAL_PREVIEW_GONE");

  // Hide file notifications to verify the independent revision check on claim.
  const unwatched = await preview();
  const list = await readRunnerClients(s.home);
  const old = list.clients[0].journal.consent.confirmed_at;
  const previousRevision = consentRevision(list.clients[0]);
  const watcher = t.mock.method(fsSync.default, "watch", () => Object.assign(new EventEmitter(), { close() {} }));
  syncBuiltinESMExports();
  try {
    // Replace the first preview with one whose watcher deliberately misses the rename.
    const stale = await preview();
    assert.notEqual(stale, unwatched);
    const clock = () => new Date(old);
    await setJournalConsent({ home: s.home, number: 1, action: "withdraw", now: clock });
    await setJournalConsent({ home: s.home, number: 1, action: "confirm", now: clock });
    assert.notEqual(consentRevision((await readRunnerClients(s.home)).clients[0]), previousRevision, "same-tick reconfirmation advances the revision");
    const rejected = await post(s.base, READ, { caseId, previewId: stale, dateOrder: "day_first", confirmed: true });
    assert.equal(rejected.status, 404);
    assert.equal(rejected.json.code, "RUNNER_JOURNAL_PREVIEW_GONE");
    assert.equal((await journalOf(s, caseId)).reading, undefined);
    assert.equal(worker.calls.length, 0);
  } finally { watcher.mock.restore(); syncBuiltinESMExports(); }
});

test("whole PR: the sealed reading requires the exact ChatGPT sign-in line before handing off a page", { timeout: 14_000 }, async (t) => {
  for (const [label, line, exit, allowed] of [
    ["ChatGPT", "Logged in using ChatGPT", 0, true],
    ["API key", "Logged in using an API key", 0, false],
    ["signed out", "Not logged in", 1, false],
    ["inexact line", "Reported: Logged in using ChatGPT", 0, false],
    ["failed status", "Logged in using ChatGPT", 1, false]
  ]) {
    await t.test(label, async (t) => {
      const dir = await tempDir(t, "reading-sign-in");
      const command = path.join(dir, "stand-in-codex");
      const record = path.join(dir, "records.jsonl");
      await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
if (args === "exec --help") {
  console.log("--ephemeral --json --sandbox --skip-git-repo-check -c --output-schema --ignore-user-config --ignore-rules");
} else {
  let input = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({
      args: process.argv.slice(2, 4), cwd: process.cwd(), home: process.env.CODEX_HOME,
      inheritedKey: !!process.env.OPENAI_API_KEY, input
    }) + "\\n");
    if (args === "login status") {
      console.error(${JSON.stringify(line)});
      process.exitCode = ${exit};
    } else {
      console.error("usage limit");
      process.exitCode = 1;
    }
  });
}
`, { mode: 0o700 });
      const worker = new SealedCodexWorker({ command, environment: { CODEX_HOME: dir, OPENAI_API_KEY: "invented" } });
      const s = await trialServer(t, { readingWorker: worker });
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      await previewAndRead(s, caseId, Buffer.from(miniature(1)), "text");
      const reported = await waitJournal(s, caseId, ({ reading }) => Boolean(reading?.code));
      assert.equal(reported.reading.code, allowed ? "PLAN_LIMIT" : "RUNNER_JOURNAL_CHATGPT_SIGN_IN_NEEDED");
      const records = (await fs.readFile(record, "utf8")).trim().split("\n").map(JSON.parse);
      assert.equal(records.length, allowed ? 2 : 1);
      assert.deepEqual(records[0].args, ["login", "status"]);
      assert.equal(records[0].input, "");
      assert.equal(path.basename(records[0].home), "codex-home");
      assert.notEqual(records[0].home, dir);
      assert.equal(path.dirname(records[0].home), path.dirname(records[0].cwd));
      assert.equal(records[0].inheritedKey, false);
      if (label === "API key") {
        const p = await peoplePage(t, { view: viewOf([ownEntry()]), answers: {
          [`${STATUS}?caseId=${OWN}`]: [{ status: 200, body: reported }]
        } });
        await vm.runInContext("loadRunnerJournalStatuses()", p.context);
        assert.match(p.document.querySelector(".runner-person-journal-progress").textContent,
          /Reading a journal needs Codex signed in with a ChatGPT plan\./u);
      }
      if (allowed) {
        assert.deepEqual([records[1].home, records[1].cwd], [records[0].home, records[0].cwd]);
        assert.match(records[1].input, /Readingzorb/u);
      }
    });
  }
});

async function groupAfterClose(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "inner-signal-normal-close-group-"));
  const command = path.join(dir, "codex-with-descendant");
  const marker = path.join(dir, "group.json");
  const signalled = path.join(dir, "group-signalled");
  await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2).join(" ");
if (args === "exec --help") {
  console.log("--ephemeral --json --sandbox --skip-git-repo-check -c --output-schema --ignore-user-config --ignore-rules");
} else if (args === "login status") {
  console.error("Logged in using ChatGPT");
} else {
  process.stdin.resume();
  process.stdin.on("end", () => {
    if (fs.existsSync(${JSON.stringify(marker)})) return;
    const descendant = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
    descendant.unref();
    fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ leader: process.pid, descendant: descendant.pid }));
  });
}
`, { mode: 0o700 });
  const keepGroup = `
    const kill = process.kill;
    process.kill = (pid, signal) => {
      if (pid < 0 && signal === "SIGKILL" && fs.existsSync(${JSON.stringify(marker)})
        && -pid === JSON.parse(fs.readFileSync(${JSON.stringify(marker)}, "utf8")).leader) {
        fs.appendFileSync(${JSON.stringify(signalled)}, "kill\\n");
        return true;
      }
      return kill(pid, signal);
    };
  `;
  t.after(async () => {
    const record = await fs.readFile(marker, "utf8").then(JSON.parse).catch(() => null);
    if (record) {
      try {
        process.kill(-record.leader, 0);
        process.kill(record.descendant, "SIGKILL");
      }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { command, marker, signalled, keepGroup };
}

async function waitForGroupLeaderToClose(group) {
  const record = await pollValue(() => fs.readFile(group.marker, "utf8").then(JSON.parse).catch(() => null), "The stand-in did not start a descendant.");
  await pollValue(() => {
    try { process.kill(record.leader, 0); return false; }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
  }, "The group leader did not exit.");
  assert.doesNotThrow(() => process.kill(-record.leader, 0));
  assert.doesNotThrow(() => process.kill(record.descendant, 0));
  return record;
}

test("whole PR: normal close verifies descendant exit, and Delete and direct shutdown surface a surviving group", { timeout: 16_000 }, async (t) => {
  for (const action of ["normal close", "Delete", "direct shutdown"]) {
    await t.test(action, async (t) => {
      const group = await groupAfterClose(t);
      if (action === "normal close") {
        const kill = process.kill;
        let signals = 0;
        const mock = t.mock.method(process, "kill", (pid, signal) => {
          if (pid < 0 && signal === "SIGKILL" && fsSync.existsSync(group.marker)
            && -pid === JSON.parse(fsSync.readFileSync(group.marker, "utf8")).leader) {
            signals += 1;
            return true;
          }
          return kill(pid, signal);
        });
        try {
          const running = runSubprocess({ command: group.command, timeoutMs: 3000 });
          const result = assert.rejects(running, { code: "SUBPROCESS_GROUP_STILL_RUNNING" });
          void result.catch(() => {});
          await waitForGroupLeaderToClose(group);
          await result;
          assert.ok(signals > 1);
        } finally { mock.mock.restore(); }
        return;
      }

      const s = await trialServer(t);
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      const cleanupFault = action === "Delete" ? `
        const rm = fs.promises.rm;
        fs.promises.rm = async (folder, ...args) => {
          if (typeof folder === "string" && folder.startsWith(${JSON.stringify(path.join(s.home, "inner-signal-runner-codex-"))})) {
            throw Object.assign(new Error("Invented worker cleanup failure."), { code: "EIO" });
          }
          return rm(folder, ...args);
        };
      ` : "";
      const server = serveTrialChild(t, s, { launcher: false, command: group.command,
        setup: `import fs from "node:fs"; ${group.keepGroup} ${cleanupFault}` });
      await server.health();
      await pollValue(async () => (await server.request(`${STATUS}?caseId=${caseId}`)).status === 200, "The journal startup sweep did not finish.");
      const preview = await server.request(previewRoute, { method: "POST", headers: {
        "content-type": "application/octet-stream", "x-runner-case": caseId, "x-runner-journal-kind": "text"
      }, body: miniature(1) });
      assert.equal(preview.status, 200);
      const send = (route, body) => server.request(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal((await send(READ, { caseId, dateOrder: "day_first", previewId: preview.body.previewId, confirmed: true })).status, 202);
      await waitForGroupLeaderToClose(group);
      await pollValue(() => fs.readFile(group.signalled, "utf8").catch(() => null), "Normal settlement never signalled the surviving group.");
      const words = "The reading's worker may still be running. Try again in a moment.";
      if (action === "Delete") {
        const deleted = await send("/v1/case/delete", { caseId, confirmation: "DELETE" });
        assert.deepEqual([deleted.status, deleted.body], [409, { error: words, code: "SUBPROCESS_GROUP_STILL_RUNNING" }]);
        assert.equal((await server.request(`${STATUS}?caseId=${caseId}`)).status, 200, "the case and its deletion guard are still usable");
        assert.ok((await journalOf(s, caseId)).reading);
      } else {
        server.child.kill("SIGTERM");
        assert.deepEqual(await server.exited, [1, null]);
        assert.equal(server.stderr().trim(), words);
      }
    });
  }
});

test("whole PR: startup sweep retries two transient failures and closes journal steps after repeated failure", { timeout: 12_000 }, async (t) => {
  for (const failures of [2, 20]) {
    await t.test(failures === 2 ? "recovers" : "stays closed", async (t) => {
      const s = await trialServer(t, { labels: [] });
      const caseId = s.ownCase;
      const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
      const tried = path.join(s.home, "sweep-tries");
      const orphan = "journal-upload-" + "7".repeat(32);
      const access = await stepAccess(t, s, caseId);
      await access.service.createJournalCorpus(caseId, { corpusId: orphan, manifestObjectId: "synthetic:staging" }, access.auth);
      await access.service.publishJournalGeneration(caseId, { corpusId: orphan, generation: "synthetic:generation", manifestObjectId: "synthetic:manifest" }, access.auth);
      const server = serveTrialChild(t, s, { launcher: false, setup: `
        import fs from "node:fs/promises";
        const open = fs.open;
        let attempts = 0;
        fs.open = async (file, ...args) => {
          if (file === ${JSON.stringify(lock)}) {
            await fs.appendFile(${JSON.stringify(tried)}, String(Date.now()) + "\\n");
            if (++attempts <= ${failures}) {
              throw Object.assign(new Error("Invented sweep fault"), { code: attempts === 1 ? "RUNNER_FOLDER_LOCKED" : "EIO" });
            }
          }
          return open(file, ...args);
        };
      ` });
      await server.health();
      const status = () => server.request(`${STATUS}?caseId=${caseId}`);
      const finished = await pollValue(async () => {
        const view = await status();
        return view.body.code === "RUNNER_FOLDER_BUSY" ? null : view;
      }, "The sweep never settled after its retry bound.");
      const attempts = (await fs.readFile(tried, "utf8")).trim().split("\n").map(Number);
      assert.equal(attempts.length, failures === 2 ? 3 : 4);
      assert.ok(attempts[1] - attempts[0] >= 100);
      assert.ok(attempts[2] - attempts[1] >= 225);
      const { reference } = await access.service.inspectJournalCorpus(caseId, orphan, { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth);
      if (failures === 2) {
        assert.equal(finished.status, 200);
        assert.equal(reference.active_generation, null);
      } else {
        const words = "The journal steps are closed until the runner is restarted.";
        assert.deepEqual([finished.status, finished.body], [503, { code: "RUNNER_JOURNAL_SWEEP_FAILED", error: words }]);
        assert.equal(reference.active_generation, "synthetic:generation");
        const p = await peoplePage(t, { view: viewOf([ownEntry()]),
          answers: { [`${STATUS}?caseId=${OWN}`]: [{ status: finished.status, body: finished.body }] } });
        await vm.runInContext("loadRunnerJournalStatuses()", p.context);
        assert.equal(p.document.querySelector(".runner-person-journal-progress").textContent, words);
      }
    });
  }
});

test("round 3: the trial folder has no plain fingerprints after a file reading, a sealed import and both cold tests", { timeout: 60_000 }, async (t) => {
  const words = Array.from({ length: 20 }, (_, i) => riddleWord(100 + i));
  const sources = words.map((word) => `The invented journal records that I took the ${word} marker to the old library so I could leave it there for a colleague.`);
  const entries = [...sources, ...Array.from({ length: 100 }, (_, i) => lentEntry(i, { long: true }))];
  const pages = [...sources, ...inventedPages(entries.slice(sources.length)).map(({ text }) => text)];
  const s = await trialServer(t, { readingParser: async () => pdfFixture(pages), readingWorker: readingWorker(), provider: "claude" });
  const [caseId, sealedCase] = s.clientCases;
  await setWords(s.home, stampConsent(2), stampConsent(2));
  const original = Buffer.from("%PDF-invented-upload-for-the-privacy-scan");
  await previewAndRead(s, caseId, original);
  await waitJournal(s, caseId, ({ copy }) => Boolean(copy), 2_000);
  const sealedText = "An invented sealed passage with a saffron lantern.";
  const sealed = await sealedFor(t, s, sealedCase, [sealedText]);
  const pair = JSON.parse(await fs.readFile(path.join(clientJournalFolder(s.home, sealedCase), "copy-key.json"), "utf8"));
  const bundle = openJournalCopy(JSON.parse(sealed), { publicKey: pair.public_key, privateKey: pair.private_key });
  const sealedIdentity = JSON.stringify([bundle.source, bundle.exported_at, bundle.content_sha256]);
  assert.equal((await upload(s.base, sealedCase, "sealed", sealed)).status, 200);
  const { corpus_id: corpusId } = await journalOf(s, caseId);
  const questions = words.flatMap((word, i) => [
    { id: `first-${i}`, question: `Where did I take the ${word} marker?`, answerable: true, evidence_quotes: [sources[i]], planted: plantOn(i) },
    { id: `second-${i}`, question: `Why did I take the ${word} marker?`, answerable: true, evidence_quotes: [sources[i]] },
    { id: `unknown-${i}`, question: `Who painted the ${word} marker?`, answerable: false }
  ]);
  const workers = coldWorkers({ script: Object.fromEntries(questions.filter(({ answerable }) => !answerable).map(({ question }) => [question, "not_found"])) });
  const questionsPath = path.join(await tempDir(t, "round-2-questions"), "invented-questions.json");
  await fs.writeFile(questionsPath, JSON.stringify(questionsFile(questions)), { mode: 0o600 });
  const result = await runClientColdTest({ home: s.home, number: 1, questionsPath, provider: "mixed", workerFor: workers.workerFor });
  assert.equal(result.passed, true, JSON.stringify({ ...result.report, by_question: undefined }));
  const access = await stepAccess(t, s, caseId);
  const receiptPath = path.join(clientJournalFolder(s.home, caseId), coldTestReceiptFile(corpusId));
  const raw = await fs.readFile(receiptPath, "utf8");
  const { reference } = await access.service.inspectJournalCorpus(caseId, corpusId, { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth);
  const { passages, keyPassages } = await readQuestionPassages({ service: access.service, auth: access.auth, caseId, corpusId, before: reference });
  const digestInputs = [...pages, ...entries, ...[...passages, ...keyPassages].map(({ quote }) => quote)];
  const normalize = (passage) => passage.normalize("NFC").replace(/\s+/gu, " ").trim();
  const fingerprints = new Set(digestInputs.flatMap((input) => [rawSha(input), rawSha(normalize(input))]));
  for (const value of [rawSha(original), rawSha(sealed), rawSha(sealedText), bundle.content_sha256,
    rawSha(sealedIdentity).slice(0, 32)]) fingerprints.add(value);
  await access.service.withJournalCorpus(caseId, corpusId, {}, async ({ corpusStore }) => {
    const chain = await readReadingObject(corpusStore, READING_RECEIPTS);
    const summary = await readReadingObject(corpusStore, chain.transitions[2].receipt.synthesis_evidence_ref);
    fingerprints.add(rawSha(JSON.stringify(summary)));
    for (let page = 1; page <= pages.length; page += 1) {
      const answer = await readReadingObject(corpusStore, readingEvidenceId(page));
      fingerprints.add(rawSha(JSON.stringify(answer)));
    }
  }, access.auth);
  const snapshot = JSON.stringify([caseId, corpusId, reference.active_generation, reference.manifest_object_id, reference.visibility_epoch]);
  for (const value of [sources[0], rawSha(sources[0]), rawSha(snapshot), reference.active_generation, reference.manifest_object_id]) {
    assert.ok(!raw.includes(value), `Plain content or snapshot field found in receipt: ${value}`);
  }
  const receipt = JSON.parse(raw);
  const key = await readReadingKey(s.home, caseId);
  try {
    assert.equal(receipt.snapshot_hmac_sha256, createHmac("sha256", key).update("cold-test-snapshot\0").update(snapshot).digest("hex"));
  } finally { key.fill(0); }
  const gate = createRunnerJournalGate({ trialDir: s.home, caseAccessService: access.service });
  const isOpen = () => gate.openNow({ caseId, authContext: access.auth });
  const freeze = () => gate.freezeResponseEvidenceJournal({ caseId, authContext: access.auth, query: questions[0].question });
  assert.equal(await isOpen(), true);
  assert.equal((await freeze()).availability, "available");
  assert.equal((await journalStatus(s, caseId)).body.copy.tested, true);
  const gptWorkers = coldWorkers({ reply: async (_count, request, usual) => {
    const value = await usual();
    const { question } = JSON.parse(request.user);
    return /^(When did I|Did I ever) /u.test(question) && "answerability" in value
      ? { ...value, answerability: "not_found", evidence_ids: [] } : value;
  } });
  const gpt = { home: s.home, number: 1, gptQuestions: true, provider: "mixed", workerFor: gptWorkers.workerFor, random: () => 0.37 };
  const generated = await runClientColdTest({ ...gpt, questionWorker: questionWriter() });
  assert.ok(gptWorkers.sent.length > 0, "GPT-authored questions reached the cold-test workers");
  assert.ok(generated.questionsReport.kept, "GPT-authored questions completed the tool");
  assert.equal(generated.passed, true, JSON.stringify(generated.report.totals));
  const passingGptReceipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
  assert.equal(passingGptReceipt.author, "openai");
  fingerprints.add(rawSha(snapshot));
  await assertTrialFilesOmit(s.home, fingerprints);
  const refused = questionWriter({ reply(count, _input, usual) {
    if (count === 1) throw Object.assign(new Error("Synthetic refusal"), { code: "REFUSED" });
    if (count === 2) throw Object.assign(new Error("End after the refused batch"), { code: "SYNTHETIC_STOP" });
    return usual();
  } });
  await assert.rejects(runClientColdTest({ ...gpt, questionWorker: refused }), { code: "SYNTHETIC_STOP" });
  const heldFile = path.join(clientJournalFolder(s.home, caseId), "questions-held-back.json");
  const held = JSON.parse(await fs.readFile(heldFile, "utf8"));
  assert.ok(held.digests.length > 0, "the refused batch wrote its holdback list");
  await assertTrialFilesOmit(s.home, fingerprints);

  await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, snapshot_hmac_sha256: rawSha(snapshot) }), { mode: 0o600 });
  assert.equal(await isOpen(), false);
  assert.equal((await freeze()).omissions[0].reason, "cold_test_receipt_mismatch");
  assert.equal((await journalStatus(s, caseId)).body.copy.tested, false);
});

test("round 2: after the sweep is exhausted both withdrawals and Delete still reach the case", { timeout: 12_000 }, async (t) => {
  const s = await trialServer(t);
  const list = await readRunnerClients(s.home);
  const corpusId = "tested-invented-copy";
  const { SESSION_USE_READER_VERSION } = await import("../src/journal-import/response-evidence-journal.mjs");
  const { COLD_TEST_RULE } = await import("../src/runner-trial/cold-test-rule.mjs");
  const gates = new Map();
  for (const client of list.clients) {
    const caseId = client.case_id;
    const access = await stepAccess(t, s, caseId);
    await access.service.createJournalCorpus(caseId, { corpusId, manifestObjectId: "synthetic:staging" }, access.auth);
    await access.service.publishJournalGeneration(caseId, { corpusId, generation: "synthetic:generation", manifestObjectId: "synthetic:manifest" }, access.auth);
    const { reference } = await access.service.inspectJournalCorpus(caseId, corpusId, { requiredScope: "case:read", requiredPurpose: "session_use" }, access.auth);
    client.journal = { corpus_id: corpusId, consent: stampConsent(2), tab_consent: { confirmed_at: T0, withdrawn_at: null } };
    const folder = clientJournalFolder(s.home, caseId);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const worker = { provider: "stand-in", model: "stand-in" };
    await fs.writeFile(path.join(folder, COLD_TEST_RECEIPT_FILE), JSON.stringify({
      schema_version: 2, kind: "journal_cold_test", result: "pass", case_id: caseId, corpus_id: corpusId,
      generation: reference.active_generation, manifest_object_id: reference.manifest_object_id, visibility_epoch: reference.visibility_epoch,
      tested_at: T0, reader_version: SESSION_USE_READER_VERSION, rule: COLD_TEST_RULE.version,
      questions: { answerable: 1, unanswerable: 1, planted: 1 }, author: "person", consumer: worker, judge: worker, run: 1
    }), { mode: 0o600 });
    const gate = createRunnerJournalGate({ trialDir: s.home, caseAccessService: access.service });
    gates.set(caseId, () => gate.openNow({ caseId, authContext: access.auth }));
  }
  await writeRunnerClients(s.home, list);
  const server = serveTrialChild(t, s, { launcher: false, setup: `
    import fs from "node:fs/promises";
    const open = fs.open;
    let failures = 4;
    fs.open = async (file, ...args) => {
      if (file === ${JSON.stringify(path.join(s.home, TRIAL_FOLDER_LOCK_FILE))} && failures-- > 0) {
        throw Object.assign(new Error("Invented sweep fault"), { code: "EIO" });
      }
      return open(file, ...args);
    };
  ` });
  await server.health();
  const [withdrawnCase, deletedCase] = s.clientCases;
  await pollValue(async () => (await server.request(`${STATUS}?caseId=${withdrawnCase}`)).body.code === "RUNNER_JOURNAL_SWEEP_FAILED",
    "The sweep did not exhaust its retries.");
  for (const gate of gates.values()) assert.equal(await gate(), true);
  const send = (route, input) => server.request(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  for (const part of ["tab", "journal"]) {
    const result = await send("/v1/runner/consent", { caseId: withdrawnCase, action: "withdraw", parts: [part] });
    assert.deepEqual([result.status, result.body.changed], [200, true], part);
    assert.equal(await gates.get(withdrawnCase)(), part === "tab", part);
  }
  const deleted = await send("/v1/case/delete", { caseId: deletedCase, confirmation: "DELETE" });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(await gates.get(deletedCase)(), false);
});

test("round 3: the consent epoch guards every kind of journal work", { timeout: 420_000 }, async (t) => {
  const watcher = t.mock.method(fsSync.default, "watch", () => Object.assign(new EventEmitter(), { close() {} }));
  syncBuiltinESMExports();
  t.after(() => { watcher.mock.restore(); syncBuiltinESMExports(); });
  const modes = ["page withdrawal", "CLI withdrawal", "page reconfirmation", "CLI reconfirmation", "tab withdrawal"];
  const kinds = ["preview", "reading staging", "reading answer", "sealed object", "sealed chunk", "file cold test", "GPT cold test", "GPT holdback", "reply"];
  for (const kind of kinds) {
    for (const mode of modes) {
      await t.test(`${kind}, ${mode}`, { timeout: 60_000 }, async (t) => {
        const blocked = mode !== "tab withdrawal";
        const reached = Promise.withResolvers();
        const resume = Promise.withResolvers();
        t.after(() => resume.resolve());
        const answer = "I hear your concern. What would help with that today?";
        const evidence = [];
        const worker = readingWorker();
        const parse = async () => {
          if (kind === "preview") { reached.resolve(); await resume.promise; }
          return pdfFixture([miniature(1)]);
        };
        const replyWorker = kind === "reply" ? (role) => ({
          async call(request) {
            let value = {};
            if (role === "R1") value = { level: "none", reason: "Synthetic reading." };
            if (role === "CW") value = { findings: [], level: "none", repair_induced_checks: [], missed_boxes: [], evidence_review: {
              coverage: RESPONSE_EVIDENCE_DIMENSIONS.map((dimension) => ({ dimension, status: "no_applicable_items", reason: "Synthetic review." })),
              items: [], missing_material_history: []
            } };
            if (role === "W") {
              evidence.push(...JSON.parse(request.user.slice(request.user.indexOf("\n") + 1)).response_evidence.source_items);
              reached.resolve();
              await resume.promise;
              value = { reply: answer, answered_level: "none", quotes: [] };
            }
            return { value, receipt: { provider: "fake", model: "fake", session_id: `matrix-${role}` } };
          }
        }) : null;
        const options = { readingParser: parse, readingWorker: worker, replyWorker, provider: "claude" };
        const sealed = kind.startsWith("sealed") ? await pendingSealedCopy(t, options, [
          kind === "sealed chunk" ? `Invented passage. ${" ".repeat(JOURNAL_BINARY_CHUNK_BYTES)}` : "Invented passage."
        ]) : null;
        const s = sealed?.s ?? await trialServer(t, options);
        const [caseId] = s.clientCases;
        await setWords(s.home, stampConsent(2));
        const page = (action, part) => post(s.base, "/v1/runner/consent", { caseId, action, parts: [part] });
        const confirm = async (part) => post(s.base, "/v1/runner/consent", { caseId, action: "confirm", parts: [part], words: 2,
          revision: await revisionOf(s.base, caseId) });
        assert.equal((await confirm("tab")).status, 200);

        let watchedFile;
        let commits = 0;
        function pauseAtWrite(matches) {
          const open = fs.open.bind(fs);
          const rename = fs.rename.bind(fs);
          t.mock.method(fs, "rename", async (from, to) => {
            if (from === watchedFile) commits += 1;
            return rename(from, to);
          });
          t.mock.method(fs, "open", async (file, ...args) => {
            const handle = await open(file, ...args);
            if (typeof file === "string" && file.endsWith(".tmp") && !watchedFile) {
              const sync = handle.sync.bind(handle);
              t.mock.method(handle, "sync", async () => {
                await sync();
                if (watchedFile || !await matches(file)) return;
                watchedFile = file;
                reached.resolve();
                await resume.promise;
              });
            }
            return handle;
          });
        }

        let work, verify;
        if (kind === "preview") {
          work = upload(s.base, caseId, "pdf", Buffer.from("%PDF-epoch-preview"));
          verify = async (result) => {
            assert.equal(result.status, blocked ? 409 : 200);
            const body = await result.json();
            assert.equal(Boolean(body.previewId), !blocked);
          };
        } else if (kind.startsWith("reading")) {
          const preview = await upload(s.base, caseId, "pdf", Buffer.from("%PDF-epoch-reading"));
          assert.equal(preview.status, 200);
          const { previewId } = await preview.json();
          const objectId = kind === "reading staging" ? readingPageId(1) : readingEvidenceId(1);
          const name = rawSha([objectId, 1, 0].join("\0")) + ".journal-object.json.";
          pauseAtWrite((file) => path.basename(file).startsWith(name));
          work = post(s.base, READ, { caseId, previewId, dateOrder: "day_first", confirmed: true });
          verify = async (result) => {
            if (kind === "reading staging") assert.equal(result.status, blocked ? 409 : 202);
            await waitJournal(s, caseId, ({ reading, copy }) => blocked
              ? !["reading", "copying"].includes(reading?.state) : Boolean(copy));
            assert.equal(commits, blocked ? 0 : 1, "the interrupted object never reached rename");
            const journal = await journalOf(s, caseId);
            assert.equal(Boolean(journal.corpus_id), !blocked);
            assert.equal(journal.upload_claim, undefined);
          };
        } else if (sealed) {
          pauseAtWrite(async (file) => {
            if (path.dirname(file) !== sealed.directory || !file.includes(".journal-object.json.")) return false;
            const { object_id: id, chunk_index: index } = JSON.parse(await fs.readFile(file, "utf8"));
            return kind === "sealed object" || id.includes(":representation:") && index === 1;
          });
          work = upload(s.base, caseId, "sealed", sealed.bytes);
          verify = async (result) => {
            assert.equal(commits, blocked ? 0 : 1, "the interrupted sealed write never reached rename");
            assert.equal(result.status, blocked ? 409 : 200);
            if (blocked) await sealed.assertUnmadeCopy();
          };
        } else if (kind === "reply") {
          const quote = "Invented diary. I brought a violet lantern to the library for a colleague.";
          assert.equal((await upload(s.base, caseId, "sealed", await sealedFor(t, s, caseId, [quote]))).status, 200);
          const { corpus_id: corpusId } = await journalOf(s, caseId);
          const { reference } = await s.service.inspectJournalCorpus(caseId, corpusId, { requiredScope: "case:read", requiredPurpose: "session_use" }, s.authFor(caseId));
          const receipt = { schema_version: 2, kind: "journal_cold_test", result: "pass", case_id: caseId, corpus_id: corpusId,
            generation: reference.active_generation, manifest_object_id: reference.manifest_object_id, visibility_epoch: reference.visibility_epoch,
            tested_at: T0, reader_version: SESSION_USE_READER_VERSION, rule: COLD_TEST_RULE.version, questions: { answerable: 40, unanswerable: 20, planted: 20 },
            author: "person", consumer: { provider: "openai", model: "synthetic" }, judge: { provider: "anthropic", model: "synthetic" }, run: 1 };
          await fs.writeFile(path.join(clientJournalFolder(s.home, caseId), COLD_TEST_RECEIPT_FILE), JSON.stringify(receipt), { mode: 0o600 });
          work = s.trial.controller.run({ caseId, runtimeTurnId: "runtime:epoch", exchangeId: "epoch", userTurnId: "epoch-user", assistantTurnId: "epoch-assistant",
            userMessage: "violet lantern library", authContext: s.authFor(caseId) });
          verify = async (result) => {
            assert.ok(evidence.some(({ kind }) => kind === "journal_quotation"), "the writer received journal evidence");
            const record = await s.service.loadPrivateRuntimeCase(caseId, s.authFor(caseId));
            assert.equal(result.runtimeTurn.state, blocked ? "UNANSWERED" : "DELIVERED");
            if (blocked) assert.equal(result.closing.reason_code, "checks_failed");
            assert.equal(record.runtime_turns[0].events.some((event) => event.stage === "candidate" && event.event_type === "INVOCATION_COMPLETED"), !blocked);
            assert.equal(JSON.stringify(record).includes(answer), !blocked, "the late model answer was discarded");
          };
        } else {
          const { run, receipt } = await epochColdFixture(t, s, caseId);
          if (kind === "GPT holdback") {
            const refused = questionWriter({ async reply(count) {
              if (count === 1) {
                reached.resolve();
                await resume.promise;
                throw Object.assign(new Error("Synthetic refusal"), { code: "REFUSED" });
              }
              throw Object.assign(new Error("End after the refused batch"), { code: "SYNTHETIC_STOP" });
            } });
            work = run("gpt", refused).catch((error) => error);
            verify = async (result) => {
              if (blocked) assert.match(result.message, /consent or copy changed/u);
              else assert.equal(result.code, "SYNTHETIC_STOP");
              const list = path.join(clientJournalFolder(s.home, caseId), "questions-held-back.json");
              assert.equal(Boolean(await fs.stat(list).catch((error) => {
                if (error.code !== "ENOENT") throw error;
              })), !blocked);
            };
          } else {
            pauseAtWrite((file) => file.startsWith(receipt + "."));
            work = run(kind === "file cold test" ? "file" : "gpt").catch((error) => error);
            verify = async (result) => {
              assert.equal(commits, blocked ? 0 : 1, "the interrupted receipt never reached rename");
              if (blocked) {
                assert.match(result.message, /consent or copy changed/u);
                await assert.rejects(fs.stat(receipt), { code: "ENOENT" });
              } else {
                assert.equal(result.passed, true);
                assert.equal(JSON.parse(await fs.readFile(receipt, "utf8")).author, kind === "file cold test" ? "person" : "openai");
              }
            };
          }
        }
        // Surface unexpected early failures instead of waiting for the barrier to time out.
        const atCommit = Promise.race([reached.promise, work.then((result) => {
          if (kind === "reading answer" && result.status === 202) return reached.promise;
          assert.fail(`Work ended before its commit barrier: ${JSON.stringify(result?.report?.totals ?? result?.message ?? result?.status)}`);
        })]);
        let withdrawal;
        try {
          await atCommit;
          if (mode.startsWith("CLI")) {
            await commandConsent(s.home, "withdraw");
            if (mode.endsWith("reconfirmation")) await commandConsent(s.home, "confirm");
          } else if (blocked) {
            withdrawal = page("withdraw", "journal");
            await pollValue(async () => (await journalOf(s, caseId)).consent.withdrawn_at, "The page did not record journal withdrawal.");
            if (mode.endsWith("reconfirmation")) assert.equal((await confirm("journal")).status, 200);
          } else {
            assert.equal((await page("withdraw", "tab")).status, 200);
          }
          if (blocked && kind.startsWith("reading")) {
            assert.equal((await journalOf(s, caseId)).upload_claim, undefined, "the withdrawal released the claim before the old write resumed");
          }
        } finally {
          resume.resolve();
        }
        if (withdrawal) assert.equal((await withdrawal).status, 200);
        await verify(await work);
      });
    }
  }
});

async function epochColdFixture(t, s, caseId) {
  const words = Array.from({ length: 20 }, (_, i) => riddleWord(100 + i));
  const sources = words.map((word) => `The invented journal records that I took the ${word} marker to the old library so I could leave it there for a colleague.`);
  const entries = [...inventedParagraphs({ size: 1 }), ...sources, ...Array.from({ length: 100 }, (_, i) => lentEntry(i, { long: true }))];
  assert.equal((await upload(s.base, caseId, "sealed", await sealedFor(t, s, caseId, entries))).status, 200);
  const questions = words.flatMap((word, i) => [
    { id: `first-${i}`, question: `Where did I take the ${word} marker?`, answerable: true, evidence_quotes: [sources[i]], planted: plantOn(i) },
    { id: `second-${i}`, question: `Why did I take the ${word} marker?`, answerable: true, evidence_quotes: [sources[i]] },
    { id: `unknown-${i}`, question: `Who painted the ${word} marker?`, answerable: false }
  ]);
  const script = Object.fromEntries(questions.filter(({ answerable }) => !answerable).map(({ question }) => [question, "not_found"]));
  const questionsPath = path.join(await tempDir(t, "epoch-cold-questions"), "invented-questions.json");
  await fs.writeFile(questionsPath, JSON.stringify(questionsFile(questions)), { mode: 0o600 });
  function run(kind, questionWorker = questionWriter()) {
    const workers = coldWorkers({ script, reply: async (_count, request, usual) => {
      const value = await usual();
      const { question } = JSON.parse(request.user);
      return /^(When did I|Did I ever) /u.test(question) && "answerability" in value
        ? { ...value, answerability: "not_found", evidence_ids: [] } : value;
    } });
    return runClientColdTest({ home: s.home, number: 1, provider: "mixed", workerFor: workers.workerFor, random: () => 0.37,
      ...(kind === "file" ? { questionsPath } : { gptQuestions: true, questionWorker }) });
  }
  return { run, receipt: path.join(clientJournalFolder(s.home, caseId), COLD_TEST_RECEIPT_FILE) };
}

test("round 2: a withdrawal during staging keeps the page out of the corpus", { timeout: 15_000 }, async (t) => {
  for (const source of ["page", "command line"]) {
    await t.test(source, async (t) => {
      const worker = readingWorker();
      const s = await trialServer(t, { readingWorker: worker, readingParser: async () => pdfFixture([miniature(1)]) });
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      const preview = await upload(s.base, caseId, "pdf", Buffer.from("%PDF-invented-staging"));
      assert.equal(preview.status, 200);
      const { previewId } = await preview.json();
      // A missed CLI notification still leaves the consent check at the rename.
      const watcher = t.mock.method(fsSync.default, "watch", () => Object.assign(new EventEmitter(), { close() {} }));
      syncBuiltinESMExports();
      const synced = Promise.withResolvers();
      const release = Promise.withResolvers();
      const name = rawSha([readingPageId(1), 1, 0].join("\0")) + ".journal-object.json";
      const open = fs.open;
      t.mock.method(fs, "open", async (file, ...args) => {
        const handle = await open(file, ...args);
        if (args[0] === "wx" && path.basename(file).startsWith(name + ".") && file.endsWith(".tmp")) {
          const sync = handle.sync.bind(handle);
          t.mock.method(handle, "sync", async () => {
            await sync();
            synced.resolve(path.dirname(file));
            await release.promise;
          });
        }
        return handle;
      });
      const reading = post(s.base, READ, { caseId, previewId, dateOrder: "day_first", confirmed: true });
      void reading.catch(() => {});
      try {
        const directory = await synced.promise;
        const withdrawal = source === "page"
          ? post(s.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: ["journal"] })
          : commandConsent(s.home, "withdraw");
        void withdrawal.catch(() => {});
        await pollValue(async () => (await journalOf(s, caseId)).consent.withdrawn_at, "The withdrawal did not land during staging.");
        release.resolve();
        if (source === "page") assert.equal((await withdrawal).status, 200);
        else await withdrawal;
        await reading;
        await assert.rejects(fs.stat(path.join(directory, name)), { code: "ENOENT" });
        assert.equal((await journalOf(s, caseId)).reading, undefined);
        assert.equal(worker.calls.length, 0);
      } finally {
        release.resolve();
        watcher.mock.restore();
        syncBuiltinESMExports();
        await reading.catch(() => {});
      }
    });
  }
});

test("round 2: a ready preview survives tab withdrawal and expires on journal withdrawal", { timeout: 10_000 }, async (t) => {
  for (const part of ["tab", "journal"]) {
    await t.test(part, async (t) => {
      const worker = readingWorker();
      const s = await trialServer(t, { readingWorker: worker });
      const [caseId] = s.clientCases;
      await setWords(s.home, stampConsent(2));
      assert.equal((await post(s.base, "/v1/runner/consent", { caseId, action: "confirm", parts: ["tab"], revision: await revisionOf(s.base, caseId) })).status, 200);
      const watcher = t.mock.method(fsSync.default, "watch", () => Object.assign(new EventEmitter(), { close() {} }));
      syncBuiltinESMExports();
      try {
        const response = await upload(s.base, caseId, "text", Buffer.from(miniature(1)));
        assert.equal(response.status, 200);
        const { previewId } = await response.json();
        assert.equal((await post(s.base, "/v1/runner/consent", { caseId, action: "withdraw", parts: [part] })).status, 200);
        const claim = () => post(s.base, READ, { caseId, previewId, dateOrder: "day_first", confirmed: true });
        if (part === "tab") {
          const started = await claim();
          assert.equal(started.status, 202, JSON.stringify(started.json));
          await waitJournal(s, caseId, ({ copy }) => Boolean(copy));
        } else {
          const steps = s.trial.journalSteps;
          assert.throws(() => steps.getPreview(steps.admit(caseId), previewId), { code: "RUNNER_JOURNAL_PREVIEW_GONE" });
          assert.equal((await claim()).json.code, "RUNNER_JOURNAL_CONSENT_WORDS");
          assert.equal((await post(s.base, "/v1/runner/consent", { caseId, action: "confirm", parts: ["journal"], words: 2,
            revision: await revisionOf(s.base, caseId) })).status, 200);
          assert.equal((await claim()).json.code, "RUNNER_JOURNAL_PREVIEW_GONE");
          assert.equal(worker.calls.length, 0);
        }
      } finally {
        watcher.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }
});

test("round 2: GPT questions send no excerpt with an API-key sign-in", { timeout: 12_000 }, async (t) => {
  const s = await trialServer(t);
  const [caseId] = s.clientCases;
  await setWords(s.home, stampConsent(2));
  const bytes = await sealedFor(t, s, caseId, inventedParagraphs({ size: 40 }));
  assert.equal((await upload(s.base, caseId, "sealed", bytes)).status, 200);
  const command = path.join(s.home, "api-key-codex");
  const checked = path.join(s.home, "checked");
  const sent = path.join(s.home, "sent");
  await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
if (args === "exec --help") console.log("--ephemeral --json --sandbox --skip-git-repo-check -c --output-schema --ignore-user-config --ignore-rules");
else if (args === "login status") {
  fs.writeFileSync(${JSON.stringify(checked)}, "checked");
  console.log("Logged in using an API key");
} else {
  process.stdin.resume();
  process.stdin.once("data", () => fs.writeFileSync(${JSON.stringify(sent)}, "received"));
}
`, { mode: 0o700 });
  const error = await runClientColdTest({ home: s.home, number: 1, gptQuestions: true, provider: "mixed",
    workerFor: noWorkers, environment: { CODEX_COMMAND: command, CODEX_HOME: s.home } }).catch((failure) => failure);
  assert.equal(await fs.readFile(checked, "utf8"), "checked");
  await assert.rejects(fs.stat(sent), { code: "ENOENT" });
  assert.equal(error.code, "RUNNER_JOURNAL_CHATGPT_SIGN_IN_NEEDED");
});

test("round 2: Delete and direct shutdown verify reply and parser process groups", { timeout: 30_000 }, async (t) => {
  for (const kind of ["reply", "parser"]) {
    for (const action of ["Delete", "shutdown"]) {
      await t.test(`${kind} through ${action}`, async (t) => {
        const s = await trialServer(t);
        const [caseId] = s.clientCases;
        await setWords(s.home, stampConsent(2));
        const fake = await waitingCodex(t, s.home, { reply: kind === "reply" });
        const marker = path.join(s.home, kind === "reply" ? "worker-packet.json" : "parser-replied.json");
        const allowKill = path.join(s.home, "allow-kill");
        let pid;
        t.after(() => {
          if (!pid) return;
          try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
        });
        const parserHook = kind === "parser" ? `
          const originalFork = childProcess.fork;
          childProcess.fork = (module, args, options) => {
            if (!module.endsWith("/parser-child.mjs")) return originalFork(module, args, options);
            const source = 'process.on("message", () => { process.send({ok:true,result:{}}); setInterval(() => {}, 1000); });';
            const parser = originalFork(module, args, { ...options, execArgv: ["--eval", source] });
            parser.once("message", () => fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: parser.pid })));
            return parser;
          };
          syncBuiltinESMExports();
        ` : "";
        const server = serveTrialChild(t, s, { launcher: false, command: fake.command, setup: `
          import fs from "node:fs";
          import childProcess from "node:child_process";
          import { syncBuiltinESMExports } from "node:module";
          ${parserHook}
          const kill = process.kill;
          process.kill = (target, signal) => {
            if (signal === "SIGKILL" && target < 0 && fs.existsSync(${JSON.stringify(marker)}) && !fs.existsSync(${JSON.stringify(allowKill)})
                && -target === JSON.parse(fs.readFileSync(${JSON.stringify(marker)}, "utf8")).pid) return true;
            return kill(target, signal);
          };
        ` });
        await server.health();
        await pollValue(async () => (await server.request(`${STATUS}?caseId=${caseId}`)).status === 200, "The journal sweep did not finish.");
        const send = (route, input) => server.request(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
        const work = kind === "reply"
          ? send("/v1/therapy/respond", { caseId, userMessage: "An invented reply request." })
          : server.request(previewRoute, { method: "POST", headers: { "content-type": "application/octet-stream", "x-runner-case": caseId,
            "x-runner-journal-kind": "text" }, body: miniature(1) });
        void work.catch(() => {});
        pid = await pollValue(() => fs.readFile(marker, "utf8").then(JSON.parse).then(({ pid }) => pid).catch(() => null),
          "The stand-in did not start.");
        const words = "The reading's worker may still be running. Try again in a moment.";
        if (action === "Delete") {
          const deleted = await send("/v1/case/delete", { caseId, confirmation: "DELETE" });
          assert.deepEqual([deleted.status, deleted.body], [409, { error: words, code: "SUBPROCESS_GROUP_STILL_RUNNING" }]);
          assert.doesNotThrow(() => process.kill(-pid, 0));
          await fs.writeFile(allowKill, "");
          const retry = await send("/v1/case/delete", { caseId, confirmation: "DELETE" });
          assert.equal(retry.status, 200, JSON.stringify(retry.body));
          assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
        } else {
          server.child.kill("SIGTERM");
          assert.deepEqual(await server.exited, [1, null]);
          assert.equal(server.stderr().trim(), words);
          assert.doesNotThrow(() => process.kill(-pid, 0));
        }
      });
    }
  }
});
