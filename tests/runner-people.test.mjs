import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
const writeConsent = (s, caseId, part, action, words = 2) =>
  s.request(CONSENT, { caseId, part, action, ...(action === "confirm" ? { words } : {}) });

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
      journalConsent: "none", journalConsentWords: null, tabConsent: "none" }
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

  assert.equal((await body(writeConsent(s, existing.caseId, "journal", "confirm", 1), 409)).code, "RUNNER_CONSENT_WORDS_OUTDATED");
  assert.equal((await body(writeConsent(s, s.caseId, "journal", "confirm"), 404)).code, "RUNNER_CASE_UNKNOWN");
  assert.equal((await body(writeConsent(s, existing.caseId, "tab", "confirm"), 409)).code, "RUNNER_TAB_CONSENT_NEEDS_JOURNAL");
  const onDisk = async () => (await readJson(file)).clients[0].journal;
  assert.deepEqual(await onDisk(), { corpus_id: null, consent: null, tab_consent: null });
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "journal", "confirm")), { changed: true, state: "confirmed" });
  const confirmed = (await onDisk()).consent;
  assert.equal(confirmed.words, 2);
  assert.equal(confirmed.withdrawn_at, null);
  assert.ok(Number.isFinite(Date.parse(confirmed.confirmed_at)));
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "journal", "confirm")), { changed: false, state: "confirmed" });
  assert.deepEqual((await onDisk()).consent, confirmed);
  assert.deepEqual(statesOf((await body(s.request(PEOPLE))).people), [["confirmed", "none"], ["none", "none"]]);
  assert.equal((await readJson(credentials)).grants[1].purposes, undefined, "the existing grant also waits for restart");
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "tab", "confirm")), { changed: true, state: "confirmed" });
  const tab = (await onDisk()).tab_consent;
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
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "journal", "withdraw")), { changed: true, state: "withdrawn" });
  assert.equal(await checkGate(), "journal_consent_missing", "withdrawal reaches the existing gate before another start");
  const withdrawn = (await onDisk()).consent;
  assert.equal(withdrawn.confirmed_at, confirmed.confirmed_at);
  assert.ok(Date.parse(withdrawn.withdrawn_at) >= Date.parse(confirmed.confirmed_at));
  assert.deepEqual((await onDisk()).tab_consent, tab, "withdrawing the journal preserves the tab's separate record");
  assert.deepEqual(statesOf((await body(s.request(PEOPLE))).people), [["withdrawn", "confirmed"], ["none", "none"]]);
  assert.deepEqual(await body(writeConsent(s, existing.caseId, "tab", "withdraw")), { changed: true, state: "withdrawn" });
  const withdrawnTab = (await onDisk()).tab_consent;
  assert.equal(withdrawnTab.confirmed_at, tab.confirmed_at);
  assert.ok(Date.parse(withdrawnTab.withdrawn_at) >= Date.parse(tab.confirmed_at));
  assert.deepEqual((await onDisk()).consent, withdrawn);
  assert.deepEqual(statesOf((await body(s.request(PEOPLE))).people), [["withdrawn", "withdrawn"], ["none", "none"]]);

  assert.deepEqual(await addClient({ home: s.home, label: "Added in the terminal" }), { number: 3 });
  assert.deepEqual(await setJournalConsent({ home: s.home, number: 2, action: "confirm" }), { changed: true, state: "confirmed" });
  assert.deepEqual(await setJournalConsent({ home: s.home, number: 2, action: "withdraw" }), { changed: true, state: "withdrawn" });
  const final = await readJson(file);
  assert.equal(final.schema_version, 2);
  assert.equal(final.own_journal, null);
  assert.deepEqual(final.clients.map(({ label }) => label), ["Existing client", "Added on the page", "Added in the terminal"]);
  assert.equal(final.clients[1].journal.consent.words, 2);
  assert.ok(final.clients[1].journal.consent.withdrawn_at);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("a version 1 list is read as version 2 without rewriting it and the first change writes version 2", async (t) => {
  const confirmed = { confirmed_at: "2026-11-24T08:00:00.000Z", withdrawn_at: null };
  let legacy;
  const s = await runnerPeopleServer(t, {
    labels: ["Legacy client"],
    beforeStart: async ({ home, prepared }) => {
      legacy = { schema_version: 1, clients: [{ case_id: Object.keys(prepared.clientTokens)[0], label: "Legacy client",
        added_at: confirmed.confirmed_at, journal: { corpus_id: null, consent: confirmed } }] };
      await fs.writeFile(path.join(home, "clients.json"), JSON.stringify(legacy));
    }
  });
  const file = path.join(s.home, "clients.json");
  const oldClient = legacy.clients[0];
  const first = (await body(s.request(PEOPLE))).people[1];
  assert.deepEqual([first.journalConsent, first.journalConsentWords, first.tabConsent], ["confirmed", 1, "none"]);
  assert.deepEqual(await readRunnerClients(s.home), {
    schema_version: 2, own_journal: null, clients: [{ ...oldClient, journal: { corpus_id: null, consent: { ...confirmed, words: 1 }, tab_consent: null } }]
  });
  assert.deepEqual(await readJson(file), legacy, "a read alone leaves the file alone");
  await body(writeConsent(s, first.caseId, "journal", "confirm"));
  const upgraded = await readJson(file);
  assert.equal(upgraded.schema_version, 2);
  assert.equal(upgraded.own_journal, null);
  assert.equal(upgraded.clients[0].journal.consent.words, 2);
  assert.ok(Date.parse(upgraded.clients[0].journal.consent.confirmed_at) > Date.parse(confirmed.confirmed_at));
  assert.equal(upgraded.clients[0].journal.tab_consent, null);
  const bad = structuredClone(upgraded);
  bad.clients[0].journal.consent.words = 99;
  assert.throws(() => validateRunnerClients(bad), { code: "RUNNER_CLIENTS_INVALID" });
  bad.clients[0].journal.consent.words = 2;
  bad.clients[0].journal.tab_consent = { ...confirmed, unknown: true };
  assert.throws(() => validateRunnerClients(bad), { code: "RUNNER_CLIENTS_INVALID" });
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
  assert.equal((await request(PEOPLE, { "sec-fetch-site": "same-origin", referer: s.base + "/" })).status, 200);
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
  for (const attempt of [s.request(PEOPLE), s.request(ADD, { label: "Locked" }), writeConsent(s, list.clients[0].case_id, "journal", "confirm")]) {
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

test("the People tab leaves the selected client, transcript and typed message alone through adds, both consents and a lock refusal", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["<b>Synthetic client</b>"] });
  const client = (await body(s.request(PEOPLE))).people[1];
  const message = "Synthetic transcript before opening People.";
  const sent = await s.request("/v1/therapy/respond", { caseId: client.caseId, exchangeId: "existing-client-turn", userMessage: message });
  assert.equal(sent.status, 200);
  await sent.json();

  const html = await (await fetch(s.base + "/")).text();
  const source = await (await fetch(s.base + "/app.js")).text();
  const dom = new JSDOM(html, { url: s.base, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  const requests = [];
  window.fetch = (route, options = {}) => {
    requests.push(route);
    return fetch(new URL(route, s.base), { ...options, headers: { ...options.headers, origin: s.base } });
  };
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
  const unchanged = () => assert.deepEqual(
    { id: state().caseId, therapy: JSON.stringify(state().therapy), html: transcript.innerHTML, draft: composer.value }, original
  );
  const status = $("#runner-people-status");
  const waitForStatus = (text) => until(() => status.textContent.includes(text) && !$("#runner-people-refresh").disabled, text);
  const requestStart = requests.length;
  $("#runner-people-tab").click();
  await until(() => $("#runner-people-list").textContent.includes(client.label), "People loaded");
  assert.equal($("#runner-people").hidden, false);
  assert.equal($("#therapy").hidden, true);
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

  for (const [part, action] of [["journal", "confirm"], ["tab", "confirm"], ["tab", "withdraw"], ["journal", "withdraw"]]) {
    const name = part === "journal" ? "Journal consent" : "Journal-tab consent";
    const label = `${action === "confirm" ? "Record" : "Withdraw"} ${name} for client 1`;
    $(`button[aria-label="${label}"]`).click();
    assert.equal($("#runner-consent-form").hidden, false);
    if (action === "confirm") {
      assert.equal($("#runner-consent-words").textContent, WORDS[part]);
      assert.match($("#runner-consent-effect").textContent, /next start/u);
    } else assert.match($("#runner-consent-effect").textContent, /holds at once/u);
    unchanged();
    $("#runner-consent-record").click();
    await waitForStatus(action === "confirm" ? "Consent recorded" : "Consent withdrawn");
    unchanged();
  }
  await leaveEndedProcessLock(s.home);
  $("#runner-people-refresh").click();
  await waitForStatus("ended and left");
  assert.equal($("#runner-people").contains(status), true);
  unchanged();
  window.document.querySelector('[data-tab="therapy"]').click();
  assert.equal($("#therapy").hidden, false);
  assert.equal(select.value, client.caseId);
  unchanged();
  assert.deepEqual(requests.slice(requestStart), [PEOPLE, ADD, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, PEOPLE],
    "People never requests the conversation case list or reconcile");
});
