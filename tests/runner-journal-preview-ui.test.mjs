import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { readRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";
import { runnerPeopleServer } from "./helpers/runner-people-server.mjs";

const PEOPLE = "/v1/runner/people";
const CONSENT = "/v1/runner/consent";
const DELETE = "/v1/case/delete";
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
  let holdDelete = null;
  let holdPeopleRead = null;
  let peopleAnswerReady = false;
  window.fetch = async (route, options = {}) => {
    const headers = { ...options.headers, origin: server.base };
    if (route === PREVIEW) uploads.push({ route, ...options });
    if (route === DELETE && holdDelete) return holdDelete;
    const response = await fetch(new URL(route, server.base), { ...options, headers });
    if (route === PREVIEW && holdPreview) await holdPreview;
    if (route === PEOPLE && holdPeopleRead) {
      peopleAnswerReady = true;
      await holdPeopleRead;
    }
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

  choose("Private filename.txt", "Date: 6 March 2020\n\nAn invented entry before Delete.");
  await until(() => result.textContent.includes("2020-03-06"), "preview appeared before Delete");
  const deleting = Promise.withResolvers();
  holdDelete = deleting.promise;
  const readingPeople = Promise.withResolvers();
  holdPeopleRead = readingPeople.promise;
  window.prompt = () => "DELETE";
  window.alert = () => {};
  const deleteButton = $("#runner-delete-case");
  deleteButton.click();
  assert.equal(panel.hidden, true, "confirmed Delete closes its client's preview before answering");
  assert.equal(result.textContent, "");
  refresh.click();
  const deleteRefusal = Response.json({ error: "Synthetic deletion refusal" }, { status: 409 });
  try {
    await until(() => peopleAnswerReady, "the People response started during Delete");
    deleting.resolve(deleteRefusal);
    await until(() => !deleteButton.disabled, "Delete finished");
  } finally {
    deleting.resolve(deleteRefusal);
    holdPeopleRead = null;
    readingPeople.resolve();
  }
  await afterRefresh(() => panel.hidden, "the People response during Delete arrived after it finished");
  assert.equal(add(), null, "a fresh read is required after Delete finishes");
  unchanged();
  refresh.click();
  await afterRefresh(add, "fresh People read allows a new preview");
  add().click();
  await writeRunnerClients(server.home, { ...changed, clients: [] });
  refresh.click();
  await afterRefresh(() => panel.hidden && add() === null, "removal cleared the preview");
  unchanged();
  assert.equal(modelCalls, 1, "only the explicit conversation setup reached a model stub");
});

const PREVIEW_SUMMARY = {
  kind: "txt", sizeBytes: 30, entries: 1, passages: 1, undatedEntries: 0,
  firstDate: "2020-03-05", lastDate: "2020-03-05", writingDays: 1, ambiguousDates: 0, numericDateOrder: "month-first",
  coldTestPossible: false, readingPages: 1, unreadablePages: 0, readingCalls: 2, readingSecondsMin: 30, readingSecondsMax: 90
};

async function controlledPeoplePreview(t) {
  const [html, source] = await Promise.all(["index.html", "app.js"].map((name) => readFile(new URL(`../apps/web/${name}`, import.meta.url), "utf8")));
  const { window } = new JSDOM(html, { url: "http://127.0.0.1/", runScripts: "outside-only" });
  t.after(() => window.close());
  const $ = (selector) => window.document.querySelector(selector);
  const view = {
    words: { version: 2, journal: "Synthetic journal words", tab: "Synthetic tab words" },
    people: [
      { kind: "own", label: "You" },
      ...[1, 2].map((number) => ({
        kind: "client", number, label: `Invented client ${number}`, caseId: `synthetic-${number}`, ready: false,
        journalConsent: "confirmed", journalConsentWords: 2, journalRecord: { confirmed_at: "2020-03-04T00:00:00.000Z", withdrawn_at: null },
        tabConsent: "none", tabRecord: null
      }))
    ]
  };
  const read = { reply: () => Response.json(view) };
  const write = Promise.withResolvers();
  const preview = Promise.withResolvers();
  const requests = [];
  window.$ = $;
  window.runnerTrial = { on: true };
  window.fetch = async (route, options) => {
    if (route === PEOPLE) return read.reply();
    if (route === CONSENT) return write.promise;
    assert.equal(route, PREVIEW);
    requests.push(options);
    // This server stand-in delivers its result even after the browser aborts.
    return preview.promise;
  };
  const start = source.indexOf("// People owns its own display");
  const end = source.indexOf("// The menu of cases", start);
  assert.ok(start > 0 && end > start);
  window.eval(source.slice(start, end));
  const add = () => $('button[aria-label="Add journal for client 1"]');
  const panel = $("#runner-journal-preview");
  const result = $("#runner-journal-result");
  const refresh = $("#runner-people-refresh");
  const status = $("#runner-people-status");
  $("#runner-people-tab").click();
  await until(add, "People permit a preview for the confirmed client before restart");
  add().click();
  const input = $("#runner-journal-file");
  Object.defineProperty(input, "files", { value: [new File(["Invented content"], "private.txt")] });
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.equal(requests.length, 1);
  return {
    add, panel, result, refresh, status, view, read, write, preview,
    confirm(label) {
      $(`button[aria-label="${label}"]`).click();
      $("#runner-consent-record").click();
    },
    closed() {
      assert.ok(panel.hidden);
      assert.equal(result.textContent, "");
      assert.ok(requests[0].signal.aborted);
    },
    async answerPreview() {
      const readResponse = Promise.withResolvers();
      preview.resolve({ ok: true, json: () => { readResponse.resolve(); return PREVIEW_SUMMARY; } });
      await readResponse.promise;
      await setImmediate();
    }
  };
}

test("a same-client consent attempt closes the preview before its outcome, and late answers stay out", async (t) => {
  const changes = [
    ["successful withdrawal and failed People reload", "Withdraw Journal consent for client 1", ({ read, write }) => {
      read.reply = () => Response.json({ error: "Synthetic People reload failure" }, { status: 500 });
      write.resolve(Response.json({ changed: true }));
    }, /Synthetic People reload failure/u],
    ["refused withdrawal", "Withdraw Journal consent for client 1", ({ write }) => {
      write.resolve(Response.json({ error: "Synthetic refusal" }, { status: 409 }));
    }, /Synthetic refusal/u],
    ["unknown withdrawal outcome", "Withdraw Journal consent for client 1", ({ write }) => {
      write.reject(new TypeError("Synthetic lost answer"));
    }, /Synthetic lost answer/u],
    ["another change to the same client", "Record Journal-tab consent for client 1", ({ write }) => {
      write.resolve(Response.json({ changed: true }));
    }, /Consent recorded/u]
  ];
  for (const [name, label, finishWrite, message] of changes) {
    await t.test(name, async (t) => {
      const page = await controlledPeoplePreview(t);
      page.confirm(label);
      page.closed();
      finishWrite(page);
      await until(() => !page.refresh.disabled && message.test(page.status.textContent), "the consent attempt finished");
      if (label.startsWith("Withdraw")) assert.equal(page.add(), null, "a stale People read cannot allow the preview again");
      await page.answerPreview();
      page.closed();
    });
  }
});

test("a People read closes the preview when consent can no longer be verified", async (t) => {
  for (const outcome of ["unavailable", "client missing", "withdrawn", "earlier words"]) {
    await t.test(outcome, async (t) => {
      const page = await controlledPeoplePreview(t);
      if (outcome === "unavailable") page.read.reply = () => Promise.reject(new Error("Synthetic People read failure"));
      else if (outcome === "client missing") page.view.people.splice(1, 1);
      else if (outcome === "withdrawn") page.view.people[1].journalConsent = "withdrawn";
      else page.view.people[1].journalConsentWords = 1;
      page.refresh.click();
      await until(() => !page.refresh.disabled, "People finished loading");
      page.closed();
      assert.equal(page.add(), null);
      await page.answerPreview();
      page.closed();
    });
  }
});

test("a change to a different client leaves the still-consented preview intact", async (t) => {
  const page = await controlledPeoplePreview(t);
  page.confirm("Record Journal-tab consent for client 2");
  page.view.people[2].tabConsent = "confirmed";
  page.write.resolve(Response.json({ changed: true }));
  await until(() => !page.refresh.disabled, "the second client's consent was saved");
  await page.answerPreview();
  assert.equal(page.panel.hidden, false);
  assert.match(page.result.textContent, /First date read2020-03-05/u);
});
