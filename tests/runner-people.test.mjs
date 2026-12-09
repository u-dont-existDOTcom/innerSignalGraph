import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { addClient, prepareTrialFolder, setJournalConsent } from "../scripts/runner-trial-start.mjs";
import { readRunnerClients, validateRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";
import { readConsentRecords } from "../src/runner-trial/consent-records.mjs";
import { acquireTrialFolderLock, TRIAL_FOLDER_LOCK_FILE } from "../src/runner-trial/folder-lock.mjs";
import { createRunnerTrialRuntime } from "../src/runner-trial/runtime.mjs";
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
const CLOCK_REFUSAL = {
  code: "RUNNER_CONSENT_CLOCK_BEHIND",
  error: "Nothing changed: this computer's clock isn't past this consent's last recorded change. Check the clock, then try again."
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
const peopleDir = (s) => path.join(s.home, "people");
const consentFile = (s) => path.join(peopleDir(s), "consents.json");
const clientFile = (s) => path.join(s.home, "clients.json");
const snapshot = (s) => Promise.all([fs.readFile(clientFile(s), "utf8"), fs.readFile(consentFile(s), "utf8")]);

async function terminal(s, args, answer, { setup = "", code = 0 } = {}) {
  // Exercise the real terminal entry point with a stand-in TTY, without depending on a platform's PTY utility.
  const entry = fileURLToPath(new URL("../scripts/runner-trial-start.mjs", import.meta.url));
  const child = spawn(process.execPath, [
    "--input-type=module", "--eval",
    `import { pathToFileURL } from "node:url"; Object.defineProperty(process.stdin, "isTTY", { value: true }); ${setup}
await import(pathToFileURL(process.argv[1]));`,
    "--", entry, ...args, "--dir", s.home
  ], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const done = once(child, "close");
  child.stdin.end(`${answer}\r`);
  assert.deepEqual(await done, [code, null], output);
  return output;
}

const setChildClock = (time) => `
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["Date"], now: new Date(${JSON.stringify(time)}) });
`;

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
      journalConsent: "none", journalConsentWords: null, tabConsent: "none", journalRecord: null, journalWordsRecord: null, tabRecord: null }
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
  assert.deepEqual(await extra(), { journal: { confirmed_at: confirmed.confirmed_at, words: 2, agreed_at: confirmed.confirmed_at }, tab: null });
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
  assert.deepEqual((await readJson(consentFile(s))).records[caseId].journal, { confirmed_at: final.clients[1].journal.consent.confirmed_at, words: 2, agreed_at: final.clients[1].journal.consent.confirmed_at });
  assert.ok(final.clients[1].journal.consent.withdrawn_at);
  for (const privateFile of [file, consentFile(s)]) assert.equal((await fs.stat(privateFile)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(peopleDir(s))).mode & 0o777, 0o700);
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
  assert.deepEqual(words, { confirmed_at: consent.confirmed_at, words: 2, agreed_at: consent.confirmed_at });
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
  assert.deepEqual(await readJson(consentFile(s)), records, "adding a client touches only main's files");
  await body(writeConsent(s, first.caseId, "tab", "confirm"));
  const pruned = await readJson(consentFile(s));
  assert.equal(Object.hasOwn(pruned.records, orphan), false);
  assert.equal(pruned.records[first.caseId].journal, null, "mismatched wording is dropped on a People write");
});

test("failed writes preserve the old words or leave the newly saved journal consent in the earlier words", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const first = await peopleClient(s);
  await body(writeConsent(s, first.caseId, "journal", "confirm"));
  const confirmed = await peopleClient(s);
  await body(writeConsent(s, first.caseId, "journal", "withdraw", confirmed.journalRecord));
  const withdrawn = await peopleClient(s);
  const before = await snapshot(s);
  const { rename } = fs;
  let failPath = clientFile(s);
  const mock = t.mock.method(fs, "rename", (from, to) => {
    if (to === failPath) throw Object.assign(new Error("Synthetic write failure."), { code: "EIO" });
    return rename(from, to);
  });
  try {
    const failed = await body(writeConsent(s, first.caseId, "journal", "confirm", withdrawn.journalRecord), 500);
    assert.equal(failed.code, "RUNNER_CLIENTS_UNWRITTEN");
    assert.deepEqual(await snapshot(s), before, "a failed main write leaves the old words record intact");
    assert.equal((await peopleClient(s)).journalConsentWords, 2);

    failPath = consentFile(s);
    const saved = await body(writeConsent(s, first.caseId, "journal", "confirm", withdrawn.journalRecord));
    const current = await peopleClient(s);
    assert.deepEqual(saved, { changed: true, state: "confirmed", wordsNotSavedAt: current.journalRecord.confirmed_at });
    assert.equal(current.journalConsent, "confirmed");
    assert.equal(current.journalConsentWords, 1);
    assert.notEqual(current.journalRecord.confirmed_at, withdrawn.journalRecord.confirmed_at);
    assert.equal((await fs.readFile(consentFile(s), "utf8")), before[1]);
    assert.equal((await readJson(clientFile(s))).clients[0].journal.consent.withdrawn_at, null);
  } finally { mock.mock.restore(); }
});

test("damaged People records refuse only tab changes and leave all main operations working", async (t) => {
  for (const damage of ["invalid JSON", "mode 0644", "symlink", "hard link", "directory symlink"]) {
    await t.test(damage, async (t) => {
      const s = await runnerPeopleServer(t, { labels: ["Client"] });
      const { caseId } = await peopleClient(s);
      await body(writeConsent(s, caseId, "journal", "confirm"));
      const file = consentFile(s);
      let preserved = file;
      if (damage === "invalid JSON") await fs.writeFile(file, "{");
      if (damage === "mode 0644") await fs.chmod(file, 0o644);
      if (damage === "symlink" || damage === "hard link") {
        preserved = path.join(s.home, "original-consents.json");
        await fs.rename(file, preserved);
        if (damage === "symlink") await fs.symlink(preserved, file);
        else await fs.link(preserved, file);
      }
      if (damage === "directory symlink") {
        const other = path.join(s.home, "other-people-directory");
        await fs.rename(peopleDir(s), other);
        await fs.symlink(other, peopleDir(s));
        preserved = path.join(other, "consents.json");
      }
      const bytes = await fs.readFile(preserved, "utf8");
      const current = await peopleClient(s);
      assert.equal(current.journalConsent, "confirmed");
      assert.equal(current.journalConsentWords, null);
      assert.equal(current.tabConsent, "unreadable");
      for (const action of ["confirm", "withdraw"]) {
        const refused = await body(writeConsent(s, caseId, "tab", action), 500);
        assert.equal(refused.code, "RUNNER_CONSENT_RECORDS_INVALID");
        assert.equal(refused.error.includes(s.home), false);
      }

      for (const action of ["withdraw", "confirm"]) {
        const { journalRecord } = await peopleClient(s);
        const result = await body(writeConsent(s, caseId, "journal", action, journalRecord));
        assert.equal(result.state, action === "confirm" ? "confirmed" : "withdrawn");
        assert.equal(Object.hasOwn(result, "wordsNotSavedAt"), action === "confirm");
        assert.equal(validateRunnerClients(await readJson(clientFile(s))).schema_version, 1);
      }

      for (const action of ["withdraw", "confirm"]) {
        const said = await terminal(s, ["--journal-consent", action], "1");
        assert.match(said, /Recorded: client 1/u);
        if (action === "confirm") assert.match(said, /Saving the version of the words it was given in may not have finished, so the People list on the runner's page may show it in the earlier words or say its words version is unknown\./u);
        const { clients } = validateRunnerClients(await readJson(clientFile(s)));
        assert.deepEqual(Object.keys(clients[0].journal.consent).sort(), ["confirmed_at", "withdrawn_at"]);
        assert.equal(clients[0].journal.consent.withdrawn_at === null, action === "confirm");
      }
      await terminal(s, ["--add-client"], "Terminal client");
      assert.deepEqual(await body(s.request(ADD, { label: "Page client" }), 201), { number: 3 });
      const started = await prepareTrialFolder({ home: s.home, provider: "codex" });
      assert.equal(started.caseId, s.caseId);
      assert.equal(started.clientCount, 3);
      const credentials = await readJson(started.credentialsPath);
      assert.deepEqual(credentials.grants[0].case_ids, [s.caseId]);
      assert.deepEqual(credentials.grants[1].purposes, ["session_use"]);
      assert.equal(await fs.readFile(preserved, "utf8"), bytes);
    });
  }
});

test("the terminal re-confirms standing earlier words, and says Nothing changed when the words are already recorded", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const list = await readRunnerClients(s.home);
  const record = { confirmed_at: "2026-11-24T08:00:00.000Z", withdrawn_at: null };
  list.clients[0].journal.consent = record;
  await writeRunnerClients(s.home, list);
  const requestTime = "2026-12-08T09:10:11.123Z";
  const oldList = await fs.readFile(clientFile(s), "utf8");
  const said = await terminal(s, ["--journal-consent", "confirm"], "1", { setup: setChildClock(requestTime) });
  assert.equal(await fs.readFile(clientFile(s), "utf8"), oldList);
  assert.ok(said.includes(`confirmed on ${record.confirmed_at} in the earlier words (version 1)`));
  assert.ok(said.includes(`agreed to the current words (version 2) on ${requestTime}`));
  assert.match(said, /Recorded: client 1's journal consent\. If the consent stood when the runner last started, it can take effect at once; otherwise at the next start\./u);
  const confirmed = await peopleClient(s);
  assert.deepEqual(confirmed.journalRecord, record, "main leaves the standing consent in place");
  assert.equal(confirmed.journalConsentWords, 2);
  assert.deepEqual((await readJson(consentFile(s))).records[confirmed.caseId].journal,
    { confirmed_at: record.confirmed_at, words: 2, agreed_at: requestTime });
  const before = await snapshot(s);
  assert.match(await terminal(s, ["--journal-consent", "confirm"], "1"), /Nothing changed/u);
  assert.deepEqual(await snapshot(s), before);
});

test("the words record requires a UTC agreement at or after main's confirmation", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const { caseId } = await peopleClient(s);
  await body(writeConsent(s, caseId, "journal", "confirm"));
  const file = await readJson(consentFile(s));
  const journal = file.records[caseId].journal;
  for (const invalid of ["2000-01-01T00:00:00.000Z", "2100-01-01T01:00:00+01:00", undefined]) {
    journal.agreed_at = invalid;
    await fs.writeFile(consentFile(s), JSON.stringify(file));
    await assert.rejects(readConsentRecords(s.home), { code: "RUNNER_CONSENT_RECORDS_INVALID" });
  }
});

test("journal and Journal-tab writes refuse a clock behind the last consent change", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const { caseId } = await peopleClient(s);
  const first = Date.parse("2026-12-02T09:10:11.123Z");
  const at = (offset) => new Date(first + offset).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now: new Date(first) });
  await body(writeConsent(s, caseId, "journal", "confirm"));
  await body(writeConsent(s, caseId, "tab", "confirm"));
  const list = await readRunnerClients(s.home);
  list.clients[0].journal.corpus_id = "synthetic-copy";
  await writeRunnerClients(s.home, list);
  const gate = createRunnerJournalGate({
    trialDir: s.home, caseAccessService: null, readerFor: () => assert.fail("the receipt is absent")
  });
  const standing = await peopleClient(s);
  const before = await snapshot(s);
  t.mock.timers.setTime(first - 1);
  for (const part of ["journal", "tab"]) {
    const expected = standing[part + "Record"];
    assert.deepEqual(await body(writeConsent(s, caseId, part, "withdraw", expected), 409), CLOCK_REFUSAL);
    assert.deepEqual(await body(writeConsent(s, caseId, part, "confirm", expected)), { changed: false, state: "confirmed" });
    assert.deepEqual(await snapshot(s), before);
  }
  const reason = (await gate.freezeResponseEvidenceJournal({ caseId })).omissions[0].reason;
  assert.equal(reason, "cold_test_receipt_missing", "the gate still sees a standing journal consent");

  for (const part of ["journal", "tab"]) {
    const original = standing[part + "Record"];
    t.mock.timers.setTime(first + 5);
    await body(writeConsent(s, caseId, part, "withdraw", original));
    const withdrawn = (await peopleClient(s))[part + "Record"];
    assert.equal(withdrawn.withdrawn_at, at(5));
    const bytes = await snapshot(s);
    for (const offset of [0, 5]) {
      t.mock.timers.setTime(first + offset);
      assert.deepEqual(await body(writeConsent(s, caseId, part, "confirm", withdrawn), 409), CLOCK_REFUSAL);
      assert.deepEqual(await snapshot(s), bytes);
    }
    t.mock.timers.setTime(first + 6);
    await body(writeConsent(s, caseId, part, "confirm", withdrawn));
    assert.deepEqual((await peopleClient(s))[part + "Record"], { confirmed_at: at(6), withdrawn_at: null });
    const renewed = await snapshot(s);
    assert.equal((await body(writeConsent(s, caseId, part, "withdraw", original), 409)).code, "RUNNER_CONSENT_CHANGED");
    assert.deepEqual(await snapshot(s), renewed);
  }
  assert.deepEqual((await peopleClient(s)).journalWordsRecord, { confirmed_at: at(6), words: 2, agreed_at: at(6) });
});

test("the terminal refuses earlier withdrawals and accepts renewal only past the last withdrawal", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const first = Date.parse("2026-12-02T09:10:11.123Z");
  const at = (offset) => new Date(first + offset).toISOString();
  const run = (action, offset, code = 0) => terminal(s, ["--journal-consent", action], "1", { setup: setChildClock(at(offset)), code });
  await run("confirm", 0);
  const original = (await peopleClient(s)).journalRecord;
  const before = await snapshot(s);
  assert.ok((await run("withdraw", -1, 1)).includes(CLOCK_REFUSAL.error));
  assert.deepEqual(await snapshot(s), before);
  await run("withdraw", 5);
  assert.equal((await peopleClient(s)).journalRecord.withdrawn_at, at(5));
  const withdrawn = await snapshot(s);
  for (const offset of [0, 5]) {
    assert.ok((await run("confirm", offset, 1)).includes(CLOCK_REFUSAL.error));
    assert.deepEqual(await snapshot(s), withdrawn);
  }
  await run("confirm", 6);
  const { caseId, journalRecord } = await peopleClient(s);
  assert.deepEqual(journalRecord, { confirmed_at: at(6), withdrawn_at: null });
  const renewed = await snapshot(s);
  assert.equal((await body(writeConsent(s, caseId, "journal", "withdraw", original), 409)).code, "RUNNER_CONSENT_CHANGED");
  assert.deepEqual(await snapshot(s), renewed);
});

test("the first People directory entry is synced before opening or writing its records", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const { caseId } = await peopleClient(s);
  const events = [];
  const { open, mkdir } = fs;
  const opened = t.mock.method(fs, "open", async (file, ...options) => {
    const handle = await open(file, ...options);
    if ([s.home, peopleDir(s)].includes(file)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); events.push(`sync ${file}`); };
    }
    if (typeof file === "string" && file.startsWith(consentFile(s) + ".")) events.push("write records");
    return handle;
  });
  const made = t.mock.method(fs, "mkdir", async (dir, ...options) => {
    await mkdir(dir, ...options);
    if (dir === peopleDir(s)) events.push("mkdir people");
  });
  try {
    await body(writeConsent(s, caseId, "journal", "confirm"));
    assert.deepEqual(events, [`sync ${s.home}`, "mkdir people", `sync ${s.home}`, "write records", `sync ${peopleDir(s)}`]);
  } finally { opened.mock.restore(); made.mock.restore(); }
});

test("the terminal reports main's cleanup notice when the consent write and lock release fail", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  const said = await terminal(s, ["--journal-consent", "confirm"], "1", { code: 1, setup: `
    const fs = (await import("node:fs/promises")).default;
    fs.rename = async () => { throw Object.assign(new Error("Synthetic write failure"), { code: "EIO" }); };
    const rm = fs.rm;
    fs.rm = async (file, ...options) => {
      if (file === ${JSON.stringify(lock)}) throw new Error("Synthetic lock release failure");
      return rm(file, ...options);
    };
  ` });
  assert.match(said, /client list may not have been written \(EIO\)/u);
  assert.ok(said.includes(`The trial folder's lock was left; once no runner-trial command runs, remove ${lock} by hand.`));
  assert.ok((await fs.stat(lock)).isFile());
  assert.equal((await readRunnerClients(s.home)).clients[0].journal.consent, null);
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
  await fs.mkdir(peopleDir(s), { mode: 0o700 });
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

test("Journal-tab changes and conversation operations use different locks", { timeout: 15000 }, async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const { caseId } = await peopleClient(s);
  await body(writeConsent(s, caseId, "journal", "confirm"));
  const holder = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const holderDone = once(holder, "close");
  const lock = await acquireTrialFolderLock(s.home, { pid: holder.pid });
  try {
    await body(writeConsent(s, caseId, "tab", "confirm"));
    const confirmed = await peopleClient(s);
    await body(writeConsent(s, caseId, "tab", "withdraw", confirmed.tabRecord));
    assert.equal((await peopleClient(s)).tabConsent, "withdrawn");
  } finally {
    await lock.release();
    holder.stdin.end();
    await holderDone;
  }

  const left = await leaveEndedProcessLock(peopleDir(s));
  assert.equal((await body(writeConsent(s, caseId, "tab", "confirm", (await peopleClient(s)).tabRecord), 409)).code, "RUNNER_PEOPLE_LOCK_LEFT");
  // Exercise the real approved-reply publication path with a synthetic case known to have read its journal.
  const turn = { id: "synthetic-approved", state: "APPROVED", current_candidate_id: "synthetic-candidate" };
  let delivered = false;
  const gatedRuntime = createRunnerTrialRuntime({
    privateCaseSource: {
      loadOrCreate: async () => ({ runtime_turns: [turn], response_evidence_snapshots: [{ source_items: [{ kind: "journal_quotation" }] }] }),
      async deliverPrivateRuntimeCandidate(client, turnId) {
        assert.deepEqual([client, turnId], [caseId, turn.id]);
        assert.ok((await fs.stat(path.join(s.home, TRIAL_FOLDER_LOCK_FILE))).isFile());
        delivered = true;
      }
    },
    parts: {}, workerFor: () => assert.fail("publication calls no model"), trialDir: s.home,
    journalGate: { openNow: async () => (await readRunnerClients(s.home)).clients[0].journal.consent.withdrawn_at === null }
  });
  await gatedRuntime.deliverApproved({ caseId, runtimeTurn: turn });
  assert.equal(delivered, true);
  const sent = await s.request("/v1/therapy/respond", { caseId, exchangeId: "with-people-lock-left", userMessage: "Synthetic turn." });
  assert.equal(sent.status, 200);
  await sent.json();
  const reconciled = await s.request("/v1/runner/reconcile", { caseId, conversation: "current" });
  assert.equal(reconciled.status, 200);
  assert.equal((await reconciled.json()).turns.length, 1);
  const deleted = await s.request("/v1/case/delete", { caseId, confirmation: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).deleted, true);
  assert.equal((await prepareTrialFolder({ home: s.home, provider: "codex" })).caseId, s.caseId);
  assert.equal(await fs.readFile(left.file, "utf8"), left.text);
});

test("while words are being saved, main can withdraw and re-confirm without inheriting those words", { timeout: 10000 }, async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const { caseId } = await peopleClient(s);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { rename } = fs;
  const mock = t.mock.method(fs, "rename", async (from, to) => {
    if (to === consentFile(s)) {
      entered.resolve();
      await finish.promise;
    }
    return rename(from, to);
  });
  const first = writeConsent(s, caseId, "journal", "confirm");
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("confirmation ended before saving the words"))]);
    assert.ok((await fs.stat(path.join(peopleDir(s), TRIAL_FOLDER_LOCK_FILE))).isFile());
    await assert.rejects(fs.stat(path.join(s.home, TRIAL_FOLDER_LOCK_FILE)), { code: "ENOENT" });
    const original = (await peopleClient(s)).journalRecord;
    const touched = [];
    const { open } = fs;
    const observed = t.mock.method(fs, "open", async (file, ...options) => {
      if (typeof file === "string" && file.startsWith(peopleDir(s) + path.sep)) touched.push(file);
      return open(file, ...options);
    });
    syncBuiltinESMExports();
    try {
      await body(writeConsent(s, caseId, "journal", "withdraw", original));
      await body(s.request(ADD, { label: "Client added while the words write waits" }), 201);
      assert.deepEqual(touched, [], "journal withdrawal and Add Client never open People files");
    } finally {
      observed.mock.restore();
      syncBuiltinESMExports();
    }
    const withdrawn = (await peopleClient(s)).journalRecord;
    const second = await body(writeConsent(s, caseId, "journal", "confirm", withdrawn));
    const actual = (await peopleClient(s)).journalRecord;
    assert.deepEqual(second, { state: "confirmed", changed: true, wordsNotSavedAt: actual.confirmed_at });
    assert.notEqual(actual.confirmed_at, original.confirmed_at);
  } finally {
    finish.resolve();
    mock.mock.restore();
    await body(first);
  }
  const current = await peopleClient(s);
  assert.equal(current.journalConsent, "confirmed");
  assert.equal(current.journalConsentWords, 1, "the slow write cannot mark the new confirmation as version 2");
});

test("Restart and Stop wait for a People POST across listeners, including after its browser disconnects", { timeout: 10000 }, async (t) => {
  const asked = [];
  const s = await runnerPeopleServer(t, { launcher: { ask: async (action) => { asked.push(action); } } });
  const other = await s.addListener();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { rename } = fs;
  const mock = t.mock.method(fs, "rename", async (from, to) => {
    if (to === clientFile(s)) {
      started.resolve();
      await resume.promise;
    }
    return rename(from, to);
  });
  const controller = new AbortController();
  const pending = s.request(ADD, { label: "Save across disconnect" }, controller.signal);
  const ended = pending.catch((error) => error);
  const control = (action) => other.request(`/v1/runner/${action}`, { confirmed: true });
  const busy = async (action) => {
    const response = await control(action);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: "A People change is being saved: try again in a moment.", code: "RUNNER_BUSY", running: ["people"]
    });
  };
  try {
    await Promise.race([started.promise, ended.then(() => assert.fail("the POST ended before the write was stalled"))]);
    await busy("restart");
    await busy("stop");
    controller.abort();
    assert.equal((await ended).name, "AbortError");
    await busy("restart");
    assert.deepEqual(asked, []);
  } finally {
    resume.resolve();
    mock.mock.restore();
  }
  await until(async () => {
    const response = await control("restart");
    const json = await response.json();
    assert.ok([202, 409].includes(response.status));
    if (response.status === 409) assert.deepEqual(json.running, ["people"]);
    return response.status === 202;
  }, "restart admitted once the People write ends");
  assert.deepEqual(asked, ["restart"]);
  assert.deepEqual((await readRunnerClients(s.home)).clients.map((entry) => entry.label), ["Save across disconnect"]);
  assert.deepEqual(await body(s.request(ADD, { label: "Refused after close" }), 503), {
    error: "The runner is restarting: send it again once the page is back.", code: "RUNNER_CLOSING"
  });
});

for (const action of ["restart", "stop"]) {
  test(`a stalled People POST body doesn't block ${action} and is refused once the gate closes`, async (t) => {
    const asked = [];
    const s = await runnerPeopleServer(t, { labels: ["Existing client"], launcher: { ask: async (requested) => { asked.push(requested); } } });
    const before = await Promise.all(["credentials.json", "clients.json"].map((file) => fs.readFile(path.join(s.home, file))));
    const payload = JSON.stringify({ label: "Rejected late body" });
    const request = http.request(s.base + ADD, { method: "POST", headers: {
      origin: s.base, "content-type": "application/json", "content-length": Buffer.byteLength(payload), expect: "100-continue"
    } });
    t.after(() => request.destroy());
    const response = once(request, "response");
    const continued = once(request, "continue");
    request.write(payload.slice(0, 1));
    try {
      await continued;
      const result = await s.request(`/v1/runner/${action}`, { confirmed: true });
      assert.equal(result.status, 202, await result.text());
      assert.deepEqual(asked, [action]);
    } finally { request.end(payload.slice(1)); }
    const [refused] = await response;
    const chunks = [];
    for await (const chunk of refused) chunks.push(chunk);
    assert.equal(refused.statusCode, 503);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), {
      code: "RUNNER_CLOSING",
      error: action === "restart" ? "The runner is restarting: send it again once the page is back." : "The runner is stopping."
    });
    assert.deepEqual(await Promise.all(["credentials.json", "clients.json"].map((file) => fs.readFile(path.join(s.home, file)))), before);
  });
}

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
    if (await check()) return;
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
  const scrolls = [];
  $("#runner-people").scrollIntoView = (options) => scrolls.push({ ...options });
  const requestStart = requests.length;
  $("#runner-people-tab").click();
  await until(() => $("#runner-people-list").textContent.includes(client.label), "People loaded");
  assert.equal($("#runner-people").hidden, false);
  assert.deepEqual(scrolls, [{ behavior: "instant", block: "start" }]);
  assert.equal(window.document.activeElement, $("#runner-people-heading"));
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
  const { rename } = fs;
  const failWords = t.mock.method(fs, "rename", (from, to) => {
    if (to === consentFile(s)) throw Object.assign(new Error("Synthetic words write failure."), { code: "EIO" });
    return rename(from, to);
  });
  try {
    $('button[aria-label="Record Journal consent for client 1"]').click();
    $("#runner-consent-record").click();
    await waitForStatus("Consent recorded. Saving the version of the words it was given in may not have finished, so the list may show it in the earlier words.");
    assert.match($("#runner-people-list").textContent, /Journal consent: confirmed \(recorded in the earlier words, version 1/u);
    unchanged();
  } finally { failWords.mock.restore(); }

  label.value = "Added from the browser";
  $("#runner-add-client-button").click();
  await waitForStatus("already has that label");
  unchanged();

  const left = await leaveEndedProcessLock(s.home);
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
  assert.equal(window.document.activeElement, $("#runner-people-tab"));
  assert.equal(scrolls.length, 1);
  assert.equal(select.value, client.caseId);
  unchanged();

  const peopleRequests = requests.slice(requestStart);
  assert.deepEqual(peopleRequests.map(({ route }) => route),
    [PEOPLE, ADD, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, CONSENT, PEOPLE, ADD, ADD, PEOPLE],
    "People never requests the conversation case list or reconcile");
  assert.ok(peopleRequests.every(({ referrerPolicy }) => referrerPolicy === "same-origin"));
  assert.ok(peopleRequests.filter(({ route }) => route === CONSENT).every(({ body }) => Object.hasOwn(JSON.parse(body), "expected")));

  // A full list and open form render after the conversation, even when all fifty client labels have been loaded.
  await fs.unlink(left.file);
  const list = await readRunnerClients(s.home);
  for (let n = list.clients.length + 1; n <= 50; n += 1) {
    list.clients.push({ case_id: `case-${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`,
      label: `Synthetic client ${n}`, added_at: list.clients[0].added_at, journal: { corpus_id: null, consent: null } });
  }
  await writeRunnerClients(s.home, list);
  failNetwork = false;
  $("#runner-people-tab").click();
  const listNode = $("#runner-people-list");
  await until(() => listNode.children.length === 51, "People shows all fifty clients and the owner");
  $('button[aria-label="Ask again in the new words Journal consent for client 1"]').click();
  assert.equal($("#runner-consent-form").hidden, false);
  for (const node of [transcript, $("#therapy-form"), fixedLine]) {
    assert.ok(node.compareDocumentPosition($("#runner-people")) & window.Node.DOCUMENT_POSITION_FOLLOWING);
  }
  const maxHeight = Number.parseFloat(window.getComputedStyle(listNode).maxHeight);
  assert.ok(maxHeight > 0 && maxHeight < window.innerHeight, "the list is bounded by the viewport");
  assert.equal(window.getComputedStyle(listNode).overflowY, "auto");
  unchanged();
});

async function peoplePage(t, s) {
  const [html, source] = await Promise.all(["/", "/app.js"].map(async (route) => (await fetch(s.base + route)).text()));
  const dom = new JSDOM(html, { url: s.base, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = (selector) => window.document.querySelector(selector);
  window.$ = $;
  window.runnerTrial = { on: true };
  let reloadError = null;
  window.fetch = (route, options) => route === PEOPLE && reloadError ? Promise.reject(new Error(reloadError)) : fetch(s.base + route, {
    ...options, headers: { ...options.headers, origin: s.base, "sec-fetch-site": "same-origin" }
  });
  const start = source.indexOf("// People owns its own display");
  const end = source.indexOf("// The menu of cases", start);
  assert.ok(start > 0 && end > start);
  window.eval(source.slice(start, end));
  const open = async () => {
    $("#runner-people-tab").click();
    await until(() => $("#runner-people-list h3") !== null, "People loaded");
  };
  const confirm = (action = "Record") => {
    $(`button[aria-label="${action} Journal consent for client 1"]`).click();
    $("#runner-consent-record").click();
  };
  const status = () => $("#runner-people-status").textContent;
  const saved = async () => {
    await until(() => !$("#runner-people-refresh").disabled, "the People request and reload finished");
    return status();
  };
  return { open, confirm, saved, failReload: () => { reloadError = "Synthetic People list reload failure."; }, text: () => $("#runner-people-list").textContent };
}

async function legacyJournal(s) {
  const list = await readRunnerClients(s.home);
  const consent = { confirmed_at: "2026-12-02T09:10:11.123Z", withdrawn_at: null };
  list.clients[0].journal.consent = consent;
  await writeRunnerClients(s.home, list);
  return consent;
}

test("the page records a standing version 1 consent in the new words and shows both times", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const legacy = await legacyJournal(s);
  const original = await fs.readFile(clientFile(s), "utf8");
  const view = await peoplePage(t, s);
  await view.open();
  assert.match(view.text(), /earlier words, version 1/u);
  const agreed = "2026-12-08T13:27:47.456Z";
  t.mock.timers.enable({ apis: ["Date"], now: new Date(agreed) });
  view.confirm("Ask again in the new words");
  assert.match(await view.saved(), /^Consent recorded\./u);
  assert.equal(await fs.readFile(clientFile(s), "utf8"), original);
  const { caseId, journalWordsRecord } = await peopleClient(s);
  const expected = { confirmed_at: legacy.confirmed_at, words: 2, agreed_at: agreed };
  assert.deepEqual((await readJson(consentFile(s))).records[caseId].journal, expected);
  assert.deepEqual(journalWordsRecord, expected);
  assert.ok(view.text().includes(`confirmed on ${legacy.confirmed_at} in the earlier words (version 1)`));
  assert.ok(view.text().includes(`agreed to the current words (version 2) on ${agreed}`));
});

test("asking again before the original confirmation refuses the clock on the page and in the terminal", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const legacy = await legacyJournal(s);
  const before = await fs.readFile(clientFile(s), "utf8");
  const earlier = new Date(Date.parse(legacy.confirmed_at) - 1);
  const view = await peoplePage(t, s);
  await view.open();
  t.mock.timers.enable({ apis: ["Date"], now: earlier });
  view.confirm("Ask again in the new words");
  assert.equal(await view.saved(), CLOCK_REFUSAL.error);
  assert.equal(await fs.readFile(clientFile(s), "utf8"), before);
  await assert.rejects(fs.stat(consentFile(s)), { code: "ENOENT" });
  const refused = await terminal(s, ["--journal-consent", "confirm"], "1", { setup: setChildClock(earlier.toISOString()), code: 1 });
  assert.ok(refused.includes(CLOCK_REFUSAL.error));
  assert.equal(await fs.readFile(clientFile(s), "utf8"), before);
  await assert.rejects(fs.stat(consentFile(s)), { code: "ENOENT" });
});

test("a renewal with a failed words save cannot inherit the earlier agreement", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const legacy = await legacyJournal(s);
  const { caseId } = await peopleClient(s);
  const agreed = Date.parse(legacy.confirmed_at) + 10;
  t.mock.timers.enable({ apis: ["Date"], now: new Date(agreed) });
  await body(writeConsent(s, caseId, "journal", "confirm", legacy));
  const before = await fs.readFile(consentFile(s), "utf8");
  assert.equal((await peopleClient(s)).journalWordsRecord.agreed_at, new Date(agreed).toISOString());
  await body(writeConsent(s, caseId, "journal", "withdraw", legacy));
  const withdrawn = (await peopleClient(s)).journalRecord;
  const { rename } = fs;
  const mock = t.mock.method(fs, "rename", (from, to) => {
    if (to === consentFile(s)) throw Object.assign(new Error("Synthetic write failure"), { code: "EIO" });
    return rename(from, to);
  });
  try {
    t.mock.timers.setTime(Date.parse(legacy.confirmed_at));
    const bytes = await snapshot(s);
    assert.deepEqual(await body(writeConsent(s, caseId, "journal", "confirm", withdrawn), 409), CLOCK_REFUSAL);
    assert.deepEqual(await snapshot(s), bytes);
    t.mock.timers.setTime(agreed + 1);
    const outcome = await body(writeConsent(s, caseId, "journal", "confirm", withdrawn));
    assert.equal(outcome.wordsNotSavedAt, new Date(agreed + 1).toISOString());
    const renewed = await peopleClient(s);
    assert.equal(renewed.journalConsentWords, 1);
    assert.equal(renewed.journalWordsRecord, null);
    assert.equal(await fs.readFile(consentFile(s), "utf8"), before);
  } finally { mock.mock.restore(); }
});

async function confirmWhileWithdrawing(s, caseId, legacy) {
  const waiting = path.join(s.home, "test-words-waiting");
  const resume = path.join(s.home, "test-words-resume");
  const pending = terminal(s, ["--journal-consent", "confirm"], "1", { setup: `
    const fs = (await import("node:fs/promises")).default;
    const { setTimeout } = await import("node:timers/promises");
    const mkdir = fs.mkdir;
    fs.mkdir = async (dir, ...options) => {
      if (dir === ${JSON.stringify(peopleDir(s))}) {
        await fs.writeFile(${JSON.stringify(waiting)}, "");
        while (!(await fs.access(${JSON.stringify(resume)}).then(() => true, () => false))) await setTimeout(10);
      }
      return mkdir(dir, ...options);
    };
  ` });
  try {
    await until(() => fs.access(waiting).then(() => true, () => false), "the terminal did not reach the words save");
    await body(writeConsent(s, caseId, "journal", "withdraw", legacy));
  } finally { await fs.writeFile(resume, ""); }
  return pending;
}

test("the terminal reports the state on file when a withdrawal crosses asking again", { timeout: 10000 }, async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const legacy = await legacyJournal(s);
  const { caseId } = await peopleClient(s);
  const said = await confirmWhileWithdrawing(s, caseId, legacy);
  assert.doesNotMatch(said, /has journal consent confirmed|may not have been saved/u);
  assert.ok(said.includes("The consent changed while this was being recorded (for example, from the runner's page), so its words weren't recorded."));
  assert.ok(said.includes("Client 1 now has journal consent withdrawn."));
  await assert.rejects(fs.stat(consentFile(s)), { code: "ENOENT" });
});

test("the terminal rereads a concurrent withdrawal when another People request holds the words lock", { timeout: 10000 }, async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const legacy = await legacyJournal(s);
  const { caseId } = await peopleClient(s);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { rename } = fs;
  const mock = t.mock.method(fs, "rename", async (from, to) => {
    if (to === consentFile(s)) {
      entered.resolve();
      await resume.promise;
    }
    return rename(from, to);
  });
  const saving = body(writeConsent(s, caseId, "tab", "confirm"));
  try {
    await Promise.race([entered.promise, saving.then(() => assert.fail("the People lock was never held"))]);
    const said = await confirmWhileWithdrawing(s, caseId, legacy);
    assert.doesNotMatch(said, /has journal consent confirmed/u);
    assert.ok(said.includes("The new words may not have been saved, and this command changed nothing else."));
    assert.ok(said.includes("Client 1 now has journal consent withdrawn."));
  } finally {
    resume.resolve();
    mock.mock.restore();
    await saving;
  }
});

test("the terminal reports a new confirmation and the current state when the words save fails", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  const said = await terminal(s, ["--journal-consent", "confirm"], "1", { setup: `
    const fs = (await import("node:fs/promises")).default;
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === ${JSON.stringify(consentFile(s))}) throw Object.assign(new Error("Synthetic rename failure"), { code: "EIO" });
      return rename(from, to);
    };
  ` });
  assert.match(said, /Recorded: client 1's journal consent\./u);
  assert.match(said, /Saving the version of the words it was given in may not have finished, so the People list on the runner's page may show it in the earlier words or say its words version is unknown\./u);
  assert.match(said, /Client 1 now has journal consent confirmed\./u);
  assert.equal((await peopleClient(s)).journalConsent, "confirmed");
  await assert.rejects(fs.stat(consentFile(s)), { code: "ENOENT" });
});

test("the terminal's new confirmation warning accounts for unreadable People consent records", async (t) => {
  const s = await runnerPeopleServer(t, { labels: ["Client"] });
  await fs.mkdir(peopleDir(s), { mode: 0o700 });
  await fs.writeFile(consentFile(s), "{", { mode: 0o600 });
  const said = await terminal(s, ["--journal-consent", "confirm"], "1");
  assert.match(said, /Recorded: client 1's journal consent\./u);
  assert.match(said, /the People list on the runner's page may show it in the earlier words or say its words version is unknown\./u);
  const current = await peopleClient(s);
  assert.equal(current.journalConsent, "confirmed");
  assert.equal(current.journalConsentWords, null);
  assert.equal(await fs.readFile(consentFile(s), "utf8"), "{");
});

test("People messages describe the request and the list shows the stored state after a words save fails", { timeout: 25000 }, async (t) => {
  const warning = "Consent recorded. Saving the version of the words it was given in may not have finished, so the list may show it in the earlier words.";

  for (const standing of [false, true]) {
    await t.test(standing ? "a withdrawal crosses asking again" : "a withdrawal crosses a first confirmation", async (t) => {
      const s = await runnerPeopleServer(t, { labels: ["Client"] });
      if (standing) await legacyJournal(s);
      const view = await peoplePage(t, s);
      await view.open();
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const { mkdir } = fs;
      const mock = t.mock.method(fs, "mkdir", async (dir, ...options) => {
        if (dir === peopleDir(s)) {
          entered.resolve();
          await resume.promise;
        }
        return mkdir(dir, ...options);
      });
      try {
        view.confirm(standing ? "Ask again in the new words" : "Record");
        await Promise.race([entered.promise, view.saved().then(() => assert.fail("the words save did not wait"))]);
        const { caseId, journalRecord, journalConsent } = await peopleClient(s);
        assert.equal(journalConsent, "confirmed");
        await body(writeConsent(s, caseId, "journal", "withdraw", journalRecord));
      } finally { resume.resolve(); mock.mock.restore(); }
      const lead = standing ? "The consent" : "Consent recorded, then it";
      assert.equal(await view.saved(), `${lead} changed while this was being saved (for example, from another window or the terminal), so the new words weren't recorded.`);
      assert.match(view.text(), /Journal consent: withdrawn/u);
    });
  }

  await t.test("unreadable records leave the words version unknown", async (t) => {
    const s = await runnerPeopleServer(t, { labels: ["Client"] });
    await fs.mkdir(peopleDir(s), { mode: 0o700 });
    await fs.writeFile(consentFile(s), "{", { mode: 0o600 });
    const view = await peoplePage(t, s);
    await view.open();
    view.confirm();
    assert.equal(await view.saved(), warning);
    assert.match(view.text(), /Journal consent: confirmed \(words version unknown\)/u);
    assert.match(view.text(), /Journal-tab consent: unreadable/u);
    view.confirm("Ask again in the new words");
    view.failReload();
    assert.equal(await view.saved(), "The new words may not have been saved; this request changed nothing else. Synthetic People list reload failure.");
    assert.equal(view.text(), "");
  });

  for (const standing of [false, true]) {
    await t.test(`${standing ? "Asking again" : "A first confirmation"} shows version 2 when only folder sync fails`, async (t) => {
      const s = await runnerPeopleServer(t, { labels: ["Client"] });
      if (standing) await legacyJournal(s);
      const view = await peoplePage(t, s);
      await view.open();
      const { open } = fs;
      const mock = t.mock.method(fs, "open", async (file, ...options) => {
        const handle = await open(file, ...options);
        if (file === peopleDir(s)) {
          handle.sync = async () => { throw Object.assign(new Error("Synthetic folder sync failure"), { code: "EIO" }); };
        }
        return handle;
      });
      try {
        view.confirm(standing ? "Ask again in the new words" : "Record");
        assert.equal(await view.saved(), standing ? "The new words may not have been saved; this request changed nothing else." : warning);
        assert.equal((await peopleClient(s)).journalConsentWords, 2);
        assert.match(view.text(), /Journal consent: confirmed .*current words(?:, version 2| \(version 2\))/u);
      } finally { mock.mock.restore(); }
    });
  }
});
