import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { readRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";
import { runnerPeopleServer } from "./helpers/runner-people-server.mjs";

const PEOPLE = "/v1/runner/people";
const PREVIEW = "/v1/runner/journal/preview";
const REMOVE_MESSAGE = "Synthetic transcript for the selected client.";
const NO_RETENTION = "Nothing was kept, and nothing was sent anywhere. Reading it and copying it in comes with a later update.";

async function until(check, description) {
  for (let i = 0; i < 300; i += 1) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail(description);
}

test("the People journal picker leaves the open client and draft alone through previews, refusals and consent changes", async (t) => {
  let modelCalls = 0;
  const server = await runnerPeopleServer(t, {
    labels: ["Invented client"],
    reader: () => {
      modelCalls += 1;
      return {
        level: "acted_or_about_to", wish_or_intent: "not_applicable", pain_linked: false, danger_to_others: false,
        in_danger_from_someone: false, asking_about_someone_else: false, may_be_under_18: false, home_unsafe: false,
        reason: "Synthetic transcript fixture.", provisional_reply: null
      };
    }
  });
  const { people: [, client] } = await (await server.request(PEOPLE)).json();
  const turn = await server.request("/v1/therapy/respond", {
    caseId: client.caseId, exchangeId: "preview-ui-existing-turn", userMessage: REMOVE_MESSAGE
  });
  assert.equal(turn.status, 200);
  assert.equal((await turn.json()).emergencyLineShown, true);
  assert.equal(modelCalls, 1);
  const list = await readRunnerClients(server.home);
  const legacy = { confirmed_at: "2026-11-23T10:00:00.000Z", withdrawn_at: null };
  list.clients[0].journal.consent = legacy;
  await writeRunnerClients(server.home, list);

  const [html, source] = await Promise.all(["/", "/app.js"].map(async (route) => (await fetch(server.base + route)).text()));
  const dom = new JSDOM(html, { url: server.base, runScripts: "outside-only" });
  const { window } = dom;
  t.after(() => window.close());
  const uploads = [];
  let holdPreview = null;
  window.fetch = async (route, options = {}) => {
    const headers = { ...options.headers, origin: server.base };
    if (route === PREVIEW) uploads.push({ route, ...options });
    const response = await fetch(new URL(route, server.base), { ...options, headers });
    if (route === PREVIEW && holdPreview) await holdPreview;
    return response;
  };
  window.TextDecoder = TextDecoder;
  window.AbortController = AbortController;
  const [speech, supervisor] = await Promise.all([
    import("../apps/web/speech-playback.js"), import("../apps/web/supervisor-panel.js")
  ]);
  window.createSpeechPlaybackController = speech.createSpeechPlaybackController;
  window.deriveSpeechPlaybackUi = speech.deriveSpeechPlaybackUi;
  window.initSupervisorPanel = (options) => supervisor.initSupervisorPanel({ ...options, document: window.document, fetchImpl: window.fetch });
  window.eval(`${source.replace(/^import .*;$/gmu, "").replace(/^export /gmu, "")}
window.previewTestState = () => ({ caseId: state.caseId, transcript: state.therapy });`);

  const $ = (selector) => window.document.querySelector(selector);
  const select = $("#runner-client");
  await until(() => select.options.length === 3 && !$("#runner-people-tab").hidden, "runner initialized");
  select.value = client.caseId;
  select.dispatchEvent(new window.Event("change"));
  const transcript = $("#therapy-transcript");
  await until(() => transcript.textContent.includes(REMOVE_MESSAGE), "client transcript reconciled");
  const composer = $("#therapy-message");
  composer.value = "An unsent synthetic draft.";
  composer.dispatchEvent(new window.Event("input", { bubbles: true }));

  const conversation = () => ({
    selection: select.value, state: JSON.stringify(window.previewTestState()), transcript: transcript.innerHTML, draft: composer.value
  });
  const before = conversation();
  const unchanged = () => assert.deepEqual(conversation(), before);

  $("#runner-people-tab").click();
  const add = () => $('button[aria-label="Add journal for client 1"]');
  const people = $("#runner-people-list");
  const panel = $("#runner-journal-preview");
  const result = $("#runner-journal-result");
  const status = $("#runner-journal-status");
  const input = $("#runner-journal-file");
  const refresh = $("#runner-people-refresh");
  const afterRefresh = (check, message) => until(() => !refresh.disabled && check(), message);
  const choose = (filename, contents) => {
    const file = new File([contents], filename);
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    return file;
  };

  await afterRefresh(() => people.textContent.includes("The journal preview needs consent in the new words."), "legacy instructions");
  assert.equal(add(), null);
  assert.ok($('button[aria-label="Ask again in the new words Journal consent for client 1"]'));
  const consent = await server.request("/v1/runner/consent", {
    caseId: client.caseId, part: "journal", action: "confirm", expected: legacy, words: 2
  });
  assert.equal(consent.status, 200);
  refresh.click();
  await afterRefresh(add, "button after consent upgrade");
  assert.equal(people.querySelector("li").querySelector("[data-journal-preview-case]"), null);
  add().click();
  assert.equal(panel.hidden, false);
  assert.deepEqual([...panel.querySelectorAll("button")].map((button) => button.textContent), ["Close"]);
  const journal = choose("Private filename.md", "## 3 March 2020\n\nInvented page text.");
  await until(() => result.textContent.includes(NO_RETENTION), "real preview appeared");
  assert.match(result.textContent, /First date read2020-03-03/u);
  assert.doesNotMatch(result.textContent, /Private filename|Invented page text/u);
  assert.equal(uploads[0].body, journal);
  assert.equal(uploads[0].route, PREVIEW);
  assert.deepEqual({ ...uploads[0].headers }, {
    "content-type": "application/octet-stream", "x-runner-case-id": client.caseId, "x-journal-kind": "md"
  });
  unchanged();

  refresh.click();
  await afterRefresh(add, "refreshed People");
  assert.match(result.textContent, /Nothing was kept/u);
  $("#runner-journal-close").click();
  assert.ok(panel.hidden);
  assert.equal(result.textContent, "");
  assert.equal(window.document.activeElement, add());
  unchanged();

  add().click();
  choose("Private filename.sealed.json", "not uploaded");
  assert.match(status.textContent, /comes with the copy step/u);
  assert.equal(uploads.length, 1);
  unchanged();
  choose("Private filename.pdf", "not a PDF");
  await until(() => status.textContent.includes("matches its extension"), "fixed refusal arrived");
  assert.equal(result.textContent, "");
  unchanged();
  choose("Private filename.txt", "Date: 4 March 2020\n\nAnother invented entry.");
  await until(() => result.textContent.includes("2020-03-04"), "a new file replaced the refusal");
  assert.equal(status.textContent, "");
  unchanged();

  const held = Promise.withResolvers();
  holdPreview = held.promise;
  choose("Private filename.txt", "Date: 5 March 2020\n\nAn invented entry with a delayed response.");
  await until(() => uploads.length === 4, "new preview request started");
  const withdraw = await server.request("/v1/runner/consent", {
    caseId: client.caseId, part: "journal", action: "withdraw", expected: legacy
  });
  assert.equal(withdraw.status, 200);
  refresh.click();
  try {
    await afterRefresh(() => panel.hidden && add() === null, "withdrawal cleared the pending preview");
    assert.equal(result.textContent, "");
    assert.ok(uploads[3].signal.aborted);
  } finally {
    held.resolve();
    holdPreview = null;
  }
  unchanged();

  const changed = await readRunnerClients(server.home);
  const confirm = await server.request("/v1/runner/consent", {
    caseId: client.caseId, part: "journal", action: "confirm", expected: changed.clients[0].journal.consent, words: 2
  });
  assert.equal(confirm.status, 200);
  refresh.click();
  await afterRefresh(add, "consent restored");
  add().click();
  choose("unknown.csv", "not uploaded");
  assert.match(status.textContent, /Choose a PDF/u);
  assert.equal(uploads.length, 4);
  await writeRunnerClients(server.home, { ...changed, clients: [] });
  refresh.click();
  await afterRefresh(() => panel.hidden && add() === null, "removal cleared the preview");
  unchanged();
  assert.equal(modelCalls, 1, "only the explicit conversation setup reached a model stub");
});
