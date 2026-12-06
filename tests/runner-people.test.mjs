import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { addClient, prepareTrialFolder, setJournalConsent } from "../scripts/runner-trial-start.mjs";
import { readRunnerClients, validateRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";
import { createRunnerJournalGate } from "../src/runner-trial/journal-gate.mjs";
import { leaveEndedProcessLock, runnerPeopleServer } from "./helpers/runner-people-server.mjs";

const PEOPLE = "/v1/runner/people";
const ADD = "/v1/runner/people/add";
const CONSENT = "/v1/runner/consent";
const WORDS = {
  version: 2,
  journal: "InnerSignal may use my journal in these sessions. When it is added, the whole journal goes to OpenAI, whose model (GPT) reads all of it before it is copied in; in the sessions and their tests, my words and excerpts of my journal go to Anthropic and OpenAI, whose models answer, check and write the test's questions.",
  tab: "The person who runs these sessions may see my Journal tab on their computer: the days I wrote on, and short passages of my journal in my own words, with their dates."
};
const readJson = async (file) => JSON.parse(await fs.readFile(file, "utf8"));

async function body(response, expected = 200) {
  const result = await response;
  const json = await result.json();
  assert.equal(result.status, expected, JSON.stringify(json));
  assert.equal(result.headers.get("cache-control"), "no-store");
  return json;
}

const statesOf = (people) => people.filter(({ kind }) => kind === "client").map(({ journalConsent, tabConsent }) => [journalConsent, tabConsent]);
const writeConsent = (s, caseId, part, action, expected = null, words = 2) =>
  s.request(CONSENT, { caseId, part, action, expected, ...(action === "confirm" ? { words } : {}) });
const peopleClient = async (s) => (await body(s.request(PEOPLE))).people[1];
const consentFile = (s) => path.join(s.home, "consents.json");
const clientFile = (s) => path.join(s.home, "clients.json");
const snapshot = (s) => Promise.all([fs.readFile(clientFile(s), "utf8"), fs.readFile(consentFile(s), "utf8")]);

test("People and the terminal share client keys, numbers, grants, and the two consent records", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Existing client"] });
  const file = path.join(s.home, "clients.json");
  const credentials = path.join(s.home, "credentials.json");
  const original = await readJson(credentials);
  const initial = await body(s.request(PEOPLE));
  assert.deepEqual(initial.words, WORDS);
  const [, existing] = initial.people;
  assert.deepEqual(initial.people, [
    { kind: "own", label: "You" },
    { kind: "client", caseId: existing.caseId, number: 1, label: "Existing client", ready: true,
      journalConsent: "none", journalConsentWords: null, tabConsent: "none", journalRecord: null, tabRecord: null }
  ]);
  assert.deepEqual(await body(s.request(ADD, { label: " Added on the page " }), 201), { number: 2 });
  const { people } = await body(s.request(PEOPLE));
  assert.deepEqual(people[2], { ...existing, caseId: people[2].caseId, number: 2, label: "Added on the page", ready: false });
  const { caseId } = people[2];
  const keys = await readJson(credentials);
  assert.deepEqual(keys.grants, original.grants, "adding never grants the case to the running server");
  for (const [id, oldKeys] of Object.entries(original.case_keys)) assert.deepEqual(keys.case_keys[id], oldKeys);
  assert.equal(Buffer.from(keys.case_keys[caseId].routine_kek_base64, "base64").length, 32);
  const listed = await (await s.request("/v1/runner/clients")).json();
  assert.deepEqual(listed.cases.map(({ caseId }) => caseId), [s.caseId, existing.caseId]);
  assert.equal(listed.clientsAwaitingRestart, 1);

  assert.equal((await body(writeConsent(s, existing.caseId, "journal", "confirm", null, 1), 409)).code, "RUNNER_CONSENT_WORDS_OUTDATED");
  assert.equal((await body(writeConsent(s, s.caseId, "journal", "confirm"), 404)).code, "RUNNER_CASE_UNKNOWN");
  assert.equal((await body(writeConsent(s, existing.caseId, "tab", "confirm"), 409)).code, "RUNNER_TAB_CONSENT_NEEDS_JOURNAL");
  const onDisk = async () => (await readJson(file)).clients[0].journal;
  assert.deepEqual(await onDisk(), { corpus_id: null, consent: null });
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "journal", "confirm")), { changed: true, state: "confirmed" });
  const confirmed = (await onDisk()).consent;
  const extra = async () => (await readJson(consentFile(s))).records[existing.caseId];
  assert.deepEqual(await extra(), { journal: { confirmed_at: confirmed.confirmed_at, words: 2 }, tab: null });
  assert.equal(confirmed.withdrawn_at, null);
  assert.ok(Number.isFinite(Date.parse(confirmed.confirmed_at)));
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "journal", "confirm", confirmed)), { changed: false, state: "confirmed" });
  assert.deepEqual((await onDisk()).consent, confirmed);
  assert.deepEqual(statesOf((await body(s.request(PEOPLE))).people), [["confirmed", "none"], ["none", "none"]]);
  assert.equal((await readJson(credentials)).grants[1].purposes, undefined, "the existing grant also waits for restart");
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "tab", "confirm")), { changed: true, state: "confirmed" });
  const tab = (await extra()).tab;
  assert.equal(tab.withdrawn_at, null);
  assert.ok(Number.isFinite(Date.parse(tab.confirmed_at)));

  const list = await readRunnerClients(s.home);
  list.clients[0].journal.corpus_id = "synthetic-legacy-copy";
  await writeRunnerClients(s.home, list);
  const gate = createRunnerJournalGate({
    trialDir: s.home, caseAccessService: null, readerFor: () => assert.fail("the existing gate must stop before reading")
  });
  const restarted = await prepareTrialFolder({ home: s.home, provider: "codex" });
  assert.ok(restarted.clientTokens[caseId], "the next start grants the new case");
  assert.deepEqual((await readJson(credentials)).grants[1].purposes, ["session_use"]);
  const checkGate = async () => (await gate.freezeResponseEvidenceJournal({ caseId: existing.caseId })).omissions[0].reason;
  assert.equal(await checkGate(), "cold_test_receipt_missing", "the existing gate sees a standing consent");
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "journal", "withdraw", confirmed)), { changed: true, state: "withdrawn" });
  assert.equal(await checkGate(), "journal_consent_missing", "withdrawal reaches the existing gate before another start");
  const withdrawn = (await onDisk()).consent;
  assert.equal(withdrawn.confirmed_at, confirmed.confirmed_at);
  assert.ok(Date.parse(withdrawn.withdrawn_at) >= Date.parse(confirmed.confirmed_at));
  assert.deepEqual((await extra()).tab, tab, "withdrawing the journal preserves the tab's separate record");
  assert.deepEqual(statesOf((await body(s.request(PEOPLE))).people), [["withdrawn", "confirmed"], ["none", "none"]]);
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "tab", "withdraw", tab)), { changed: true, state: "withdrawn" });
  const withdrawnTab = (await extra()).tab;
  assert.equal(withdrawnTab.confirmed_at, tab.confirmed_at);
  assert.ok(Date.parse(withdrawnTab.withdrawn_at) >= Date.parse(tab.confirmed_at));
  assert.deepEqual((await onDisk()).consent, withdrawn);
  assert.deepEqual(statesOf((await body(s.request(PEOPLE))).people), [["withdrawn", "withdrawn"], ["none", "none"]]);

  assert.deepEqual(await addClient({ home: s.home, label: "Added in the terminal" }), { number: 3 });
  assert.deepEqual(await setJournalConsent({ home: s.home, number: 2, action: "confirm" }), { changed: true, state: "confirmed" });
  assert.deepEqual(await setJournalConsent({ home: s.home, number: 2, action: "withdraw" }), { changed: true, state: "withdrawn" });
  const final = await readJson(file);
  assert.deepEqual(Object.keys(final), ["schema_version", "clients"]);
  assert.equal(final.schema_version, 1);
  assert.equal(validateRunnerClients(final), final);
  assert.deepEqual(final.clients.map(({ label }) => label), ["Existing client", "Added on the page", "Added in the terminal"]);
  assert.deepEqual((await readJson(consentFile(s))).records[caseId].journal, { confirmed_at: final.clients[1].journal.consent.confirmed_at, words: 2 });
  assert.ok(final.clients[1].journal.consent.withdrawn_at);
  for (const privateFile of [file, consentFile(s)]) assert.equal((await fs.stat(privateFile)).mode & 0o777, 0o600);
});

test("a rollback can read and change the version 1 list, and People ignores mismatched or orphaned records", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Legacy client"] });
  const first = await peopleClient(s);
  await body(writeConsent(s, first.caseId, "journal", "confirm"));
  const list = await readJson(clientFile(s));
  assert.deepEqual(Object.keys(list), ["schema_version", "clients"]);
  assert.equal(list.schema_version, 1);
  assert.equal(validateRunnerClients(list), list);
  const { consent } = list.clients[0].journal;
  assert.deepEqual(Object.keys(consent), ["confirmed_at", "withdrawn_at"]);
  const words = (await readJson(consentFile(s))).records[first.caseId].journal;
  assert.deepEqual(words, { confirmed_at: consent.confirmed_at, words: 2 });
  assert.equal((await peopleClient(s)).journalConsentWords, 2);

  // A main build reads and writes only these fields. It can confirm again without seeing consents.json.
  const earlierBuildConsent = { confirmed_at: "2026-11-24T08:00:00.000Z", withdrawn_at: null };
  list.clients[0].journal.consent = earlierBuildConsent;
  await writeRunnerClients(s.home, list);
  const records = await readJson(consentFile(s));
  const orphan = "case-00000000-0000-4000-8000-000000000000";
  records.records[orphan] = { journal: words, tab: earlierBuildConsent };
  await fs.writeFile(consentFile(s), JSON.stringify(records));
  const legacy = await body(s.request(PEOPLE));
  assert.equal(legacy.people.length, 2);
  assert.deepEqual([legacy.people[1].journalConsent, legacy.people[1].journalConsentWords, legacy.people[1].tabConsent],
    ["confirmed", 1, "none"]);
  assert.deepEqual(await readJson(consentFile(s)), records, "the read doesn't rewrite either file");
  assert.deepEqual(await readJson(clientFile(s)), list);
  await body(s.request(ADD, { label: "Another client" }), 201);
  assert.equal(Object.hasOwn((await readJson(consentFile(s))).records, orphan), false, "the next write drops stray records");

  // If the metadata rename lands but the client-list write fails, the earlier journal record still controls the gate.
  const { rename } = fs;
  const mock = t.mock.method(fs, "rename", (from, to) => {
    if (to === clientFile(s)) throw Object.assign(new Error("Synthetic list write failure."), { code: "EIO" });
    return rename(from, to);
  });
  assert.equal((await body(writeConsent(s, first.caseId, "journal", "confirm", earlierBuildConsent), 500)).code, "RUNNER_CLIENTS_UNWRITTEN");
  mock.mock.restore();
  const after = await peopleClient(s);
  assert.deepEqual(after.journalRecord, earlierBuildConsent);
  assert.equal(after.journalConsentWords, 1);
  assert.equal((await readJson(clientFile(s))).schema_version, 1);
});

test("the consent records file rejects loose permissions, links and invalid records without changing the client list", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const client = await peopleClient(s);
  await body(writeConsent(s, client.caseId, "journal", "confirm"));
  const [clients, saved] = await snapshot(s);
  const file = consentFile(s);
  await fs.chmod(file, 0o644);
  assert.equal((await body(s.request(PEOPLE), 500)).code, "RUNNER_CONSENT_RECORDS_INVALID");
  await fs.chmod(file, 0o600);
  await fs.rename(file, file + ".saved");
  await fs.symlink(file + ".saved", file);
  assert.equal((await body(s.request(PEOPLE), 500)).code, "RUNNER_CONSENT_RECORDS_INVALID");
  await fs.unlink(file);
  await fs.rename(file + ".saved", file);
  const malformed = JSON.parse(saved);
  malformed.records[client.caseId].journal.words = 99;
  await fs.writeFile(file, JSON.stringify(malformed));
  assert.equal((await body(s.request(PEOPLE), 500)).code, "RUNNER_CONSENT_RECORDS_INVALID");
  assert.equal(await fs.readFile(clientFile(s), "utf8"), clients);
});

for (const part of ["journal", "tab"]) {
  test(`a stale ${part} form cannot reverse a newer record and withdrawal`, async (t) => {
    const s = await runnerPeopleServer(t, { labels: ["Client"] });
    const { caseId } = await peopleClient(s);
    if (part === "tab") await body(writeConsent(s, caseId, "journal", "confirm"));
    const field = part === "journal" ? "journalRecord" : "tabRecord";
    const [first, second] = await Promise.all([peopleClient(s), peopleClient(s)]);
    assert.equal(first[field], null);
    assert.equal(second[field], null);
    assert.deepEqual(await body(writeConsent(s, caseId, part, "confirm", first[field])), { changed: true, state: "confirmed" });
    const confirmed = (await peopleClient(s))[field];
    assert.deepEqual(await body(writeConsent(s, caseId, part, "withdraw", confirmed)), { changed: true, state: "withdrawn" });
    const before = await snapshot(s);
    for (const [action, expected] of [["confirm", second[field]], ["withdraw", confirmed]]) {
      assert.deepEqual(await body(writeConsent(s, caseId, part, action, expected), 409), {
        code: "RUNNER_CONSENT_CHANGED",
        error: "The consent changed since this form was opened. Reload People before trying again."
      });
      assert.deepEqual(await snapshot(s), before, "a stale request leaves both files unchanged");
    }
    const reopened = (await peopleClient(s))[field];
    assert.deepEqual(await body(writeConsent(s, caseId, part, "confirm", reopened)), { changed: true, state: "confirmed" });
  });
}

test("a stalled People read holds no folder lock and a client Delete completes before that read resumes", { timeout: 10000 }, async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const { caseId } = await peopleClient(s);
  const sent = await s.request("/v1/therapy/respond", { caseId, exchangeId: "delete-during-people-read", userMessage: "Synthetic text to delete." });
  assert.equal(sent.status, 200);
  await sent.json();

  const readStarted = Promise.withResolvers();
  const continueRead = Promise.withResolvers();
  const { open } = fs;
  const mock = t.mock.method(fs, "open", async (file, ...options) => {
    if (file === consentFile(s)) {
      readStarted.resolve();
      await continueRead.promise;
    }
    return open(file, ...options);
  });
  syncBuiltinESMExports();
  const reading = s.request(PEOPLE);
  try {
    await Promise.race([readStarted.promise, reading.then(() => assert.fail("People replied without reading consent records"))]);
    await assert.rejects(fs.stat(path.join(s.home, ".trial-folder.lock")), { code: "ENOENT" });
    const deletion = await s.request("/v1/case/delete", { caseId, confirmation: "DELETE" });
    assert.equal(deletion.status, 200);
    assert.equal((await deletion.json()).deleted, true);
  } finally {
    continueRead.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
    await body(reading);
  }
});

test("People routes enforce the owner channel, JSON limit, labels, and the same folder lock", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Taken"] });
  const off = await runnerPeopleServer(t, { enabled: false });
  const request = (route, headers = {}, input = {}) => fetch(s.base + route, {
    headers, ...(route === PEOPLE ? {} : { method: "POST", body: JSON.stringify(input) })
  });
  for (const route of [PEOPLE, ADD, CONSENT]) {
    assert.equal((await off.request(route, route === PEOPLE ? undefined : {})).status, 404);
    for (const headers of [{}, { origin: "http://example.test" }, { origin: s.base, authorization: "Bearer synthetic" }]) {
      assert.equal((await request(route, headers)).status, 403);
    }
  }
  assert.equal((await request(PEOPLE, { "sec-fetch-site": "same-origin" })).status, 403);
  assert.equal((await request(PEOPLE, { "sec-fetch-site": "same-origin", referer: s.base + "/" })).status, 200);
  assert.equal((await s.request(CONSENT, { caseId: s.caseId, part: "journal", action: "withdraw" })).status, 400);
  assert.equal((await request(ADD, { origin: s.base })).status, 415);
  assert.equal((await s.request(ADD, { label: "x".repeat(1025) })).status, 413);
  assert.equal((await body(s.request(ADD, { label: "  taken  " }), 409)).code, "RUNNER_CLIENT_LABEL_TAKEN");
  assert.equal((await body(s.request(ADD, { label: "bad\nlabel" }), 400)).code, "RUNNER_CLIENTS_INVALID");

  const file = path.join(s.home, "clients.json");
  const list = await readRunnerClients(s.home);
  for (let n = 2; n <= 50; n += 1) {
    list.clients.push({ ...list.clients[0], case_id: `case-${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`, label: `Synthetic client ${n}` });
  }
  await writeRunnerClients(s.home, list);
  assert.equal((await body(s.request(ADD, { label: "Over the limit" }), 409)).code, "RUNNER_CLIENTS_FULL");
  const before = await fs.readFile(file, "utf8");
  const lock = await leaveEndedProcessLock(s.home);
  await body(s.request(PEOPLE));
  for (const attempt of [s.request(ADD, { label: "Locked" }), writeConsent(s, list.clients[0].case_id, "journal", "confirm")]) {
    assert.equal((await body(attempt, 409)).code, "RUNNER_FOLDER_LOCK_LEFT");
  }
  assert.equal(await fs.readFile(file, "utf8"), before);
  assert.equal(await fs.readFile(lock.file, "utf8"), lock.text);
});

async function until(check, description) {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(description);
}

test("People keeps both emergency lines and the conversation visible during actions and failures", async (t) => {
  const s = await runnerPeopleServer(t, {
    labels: ["<b>Synthetic client</b>"],
    reader: () => ({
      level: "acted_or_about_to", wish_or_intent: "not_applicable", pain_linked: false,
      danger_to_others: false, in_danger_from_someone: false, asking_about_someone_else: false,
      may_be_under_18: false, home_unsafe: false, reason: "Synthetic crisis fixture.", provisional_reply: null
    })
  });
  const client = (await body(s.request(PEOPLE))).people[1];
  const message = "Synthetic transcript before opening People.";
  const sent = await s.request("/v1/therapy/respond", { caseId: client.caseId, exchangeId: "existing-client-turn", userMessage: message });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).emergencyLineShown, true);

  const html = await (await fetch(s.base + "/")).text();
  const source = await (await fetch(s.base + "/app.js")).text();
  const dom = new JSDOM(html, { url: s.base, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  const requests = [];
  let failNetwork = false;
  window.fetch = (route, options = {}) => {
    const isPeople = [PEOPLE, ADD, CONSENT].includes(route);
    requests.push({ route, ...options });
    if (isPeople && failNetwork) return Promise.reject(new TypeError("Synthetic network error"));
    const headers = { ...options.headers };
    if (route === PEOPLE) {
      headers["sec-fetch-site"] = "same-origin";
      if (options.referrerPolicy === "same-origin") headers.referer = s.base + "/";
    } else {
      headers.origin = s.base;
    }
    return fetch(new URL(route, s.base), { ...options, headers });
  };
  const css = window.document.createElement("style");
  css.textContent = await (await fetch(s.base + "/styles.css")).text();
  window.document.head.append(css);
  window.TextDecoder = TextDecoder;
  const [speech, supervisor] = await Promise.all([
    import("../apps/web/speech-playback.js"), import("../apps/web/supervisor-panel.js")
  ]);
  window.createSpeechPlaybackController = speech.createSpeechPlaybackController;
  window.deriveSpeechPlaybackUi = speech.deriveSpeechPlaybackUi;
  window.initSupervisorPanel = (options) => supervisor.initSupervisorPanel({ ...options, document: window.document, fetchImpl: window.fetch });
  window.eval(`${source.replace(/^import .*;$/gmu, "").replace(/^export /gmu, "")}\nwindow.readTestState = () => state;
`);
  const $ = (selector) => window.document.querySelector(selector);
  const state = window.readTestState;
  const select = $("#runner-client");
  await until(() => !$("#runner-people-tab").hidden && select.querySelectorAll("option").length === 3, "runner initialized");
  select.value = client.caseId;
  select.dispatchEvent(new window.Event("change"));
  const transcript = $("#therapy-transcript");
  await until(() => transcript.textContent.includes(message), "the selected client has a reconciled transcript");
  const composer = $("#therapy-message");
  composer.value = "A synthetic unsent draft.";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));
  const original = { id: state().caseId, therapy: JSON.stringify(state().therapy), html: transcript.innerHTML, draft: composer.value };
  const fixedLine = $("#runner-emergency-line");
  const crisisLine = [...transcript.children].find((entry) => entry.textContent.includes(fixedLine.textContent));
  assert.ok(fixedLine.textContent.trim());
  assert.ok(crisisLine, "reconcile restored the crisis line to the transcript");
  const unchanged = () => {
    assert.deepEqual({ id: state().caseId, therapy: JSON.stringify(state().therapy), html: transcript.innerHTML, draft: composer.value }, original);
    for (const line of [fixedLine, crisisLine]) {
      assert.ok(line.isConnected);
      for (let node = line; node; node = node.parentElement) {
        assert.equal(node.hidden, false, `hidden ancestor ${node.id}`);
        assert.notEqual(window.getComputedStyle(node).display, "none", `display:none ancestor ${node.id}`);
      }
    }
  };
  const status = $("#runner-people-status");
  const waitForStatus = (text) => until(() => status.textContent.includes(text) && !$("#runner-people-refresh").disabled, text);
  const requestStart = requests.length;
  $("#runner-people-tab").click();
  await until(() => $("#runner-people-list").textContent.includes(client.label), "People loaded");
  assert.equal($("#runner-people").hidden, false);
  assert.equal($("#therapy").hidden, false);
  assert.equal($("#runner-people-list b"), null, "labels are rendered as text");
  assert.equal($("#runner-people-list h3").textContent, "You");
  unchanged();

  const label = $("#runner-add-client-label");
  label.value = "Added from the browser";
  $("#runner-add-client-button").click();
  await waitForStatus("Client added");
  assert.equal(label.value, "");
  assert.match($("#runner-people-list").textContent, /Added from the browser.*after the next Restart/u);
  unchanged();

  for (const [part, action] of [["journal", "confirm"], ["tab", "confirm"], ["journal", "withdraw"], ["tab", "withdraw"]]) {
    const name = part === "journal" ? "Journal consent" : "Journal-tab consent";
    const label = `${action === "confirm" ? "Record" : "Withdraw"} ${name} for client 1`;
    $(`button[aria-label="${label}"]`).click();
    assert.equal($("#runner-consent-form").hidden, false);
    if (action === "confirm") {
      assert.equal($("#runner-consent-words").textContent, WORDS[part]);
      assert.match($("#runner-consent-effect").textContent, part === "journal"
        ? /last started.*can take effect at once.*next start/u : /only while the journal consent stands/u);
    } else assert.match($("#runner-consent-effect").textContent, /holds at once/u);
    unchanged();
    $("#runner-consent-record").click();
    await waitForStatus(action === "confirm" ? "Consent recorded" : "Consent withdrawn");
    if (part === "journal" && action === "withdraw") {
      assert.match($("#runner-people-list").textContent, /Journal-tab consent: confirmed \(recorded and out of force until journal consent is confirmed again/u);
    }
    if (part === "journal" && action === "confirm") assert.match(status.textContent, /at once.*next start/u);
    if (part === "tab" && action === "confirm") assert.match(status.textContent, /only while the journal consent stands/u);
    unchanged();
  }
  label.value = "Added from the browser";
  $("#runner-add-client-button").click();
  await waitForStatus("already has that label");
  unchanged();

  await leaveEndedProcessLock(s.home);
  label.value = "Locked browser add";
  $("#runner-add-client-button").click();
  await waitForStatus("ended and left");
  assert.equal($("#runner-people").contains(status), true);
  unchanged();

  failNetwork = true;
  $("#runner-people-refresh").click();
  await waitForStatus("Synthetic network error");
  unchanged();
  $("#runner-people-tab").click();
  assert.equal($("#runner-people").hidden, true);
  assert.equal(select.value, client.caseId);
  unchanged();

  const peopleRequests = requests.slice(requestStart);
  assert.deepEqual(peopleRequests.map(({ route }) => route),
    [PEOPLE, ADD, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, ADD, ADD, PEOPLE],
    "People never requests the conversation case list or reconcile");
  assert.ok(peopleRequests.every(({ referrerPolicy }) => referrerPolicy === "same-origin"));
  assert.ok(peopleRequests.filter(({ route }) => route === CONSENT).every(({ body }) => Object.hasOwn(JSON.parse(body), "expected")));
});
