import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { withOpenedRegularFile } from "../core/opened-regular-file.mjs";
import {
  JOURNAL_CONSENT_WORDS, JOURNAL_CONSENT_WORDS_VERSION, MAX_RUNNER_CLIENTS, TAB_CONSENT_WORDS,
  journalConsentState, readRunnerClients, validateClientLabel, writeRunnerClients
} from "./clients.mjs";

import { readConsentRecords, sameConsentRecord, withPeopleLock, writeConsentRecords, writePrivateFile } from "./consent-records.mjs";
import { withTrialFolderLock } from "./folder-lock.mjs";

// The page and the terminal share these writes. The caller holds the trial folder lock before reading or changing the list.
export const RUNNER_TRIAL_PRINCIPAL = "runner-trial-local-owner";
export const CREDENTIALS_FILE = "credentials.json";

const fail = (code, message) => new RuntimeError(message, { code });
// A write of the list that failed: whether it landed can't be told (the rename may have, and its folder's sync not), so the words say to
// look again, with the failure's code and never its message (which can name a path).
const unwritten = (error) => fail("RUNNER_CLIENTS_UNWRITTEN", `The client list may not have been written (${/^[A-Z][A-Z0-9_]{1,40}$/u.test(error?.code ?? "") ? error.code : "failed"}): look at the list again.`);

export const newCaseKeys = () => ({ routine_kek_base64: randomBytes(32).toString("base64"), recovery_secret_base64: randomBytes(32).toString("base64") });
export const validCaseKeys = (keys) => Boolean(keys) && typeof keys === "object" && typeof keys.routine_kek_base64 === "string" && typeof keys.recovery_secret_base64 === "string";

export { writePrivateFile };

// Share the count across listeners. Shutdown stops admission and gives all callers the same bounded wait.
export function createRunnerPeopleWrites() {
  let count = 0;
  let stopping = false;
  let wait = null;
  let drained;
  return {
    get count() { return count; },
    get stopping() { return stopping; },
    start() { count += 1; },
    finish() {
      count -= 1;
      if (count === 0) drained?.();
    },
    stop() { stopping = true; },
    waitForWrites() {
      wait ??= count === 0 ? Promise.resolve(true) : new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 10_000);
        drained = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      return wait;
    }
  };
}

// The trial's credentials as the start script makes them (docs/PRIVATE-CASE-CONTINUITY.md): the owner's own case's grant first, every
// case's keys made once and never changed. Null when the file isn't there; a file the script didn't make is refused and left as it is.
// The file is opened once, without following a link or waiting on a pipe, and checked and read through that one handle.
export async function readTrialCredentials(file, vault) {
  let text;
  try {
    text = await withOpenedRegularFile(file, async (handle, info) => {
      if ((info.mode & 0o077) !== 0) throw fail("RUNNER_CREDENTIALS_INVALID", `${file} can be read by others (it must be mode 0600); it was left as it is.`);
      return handle.readFile("utf8");
    });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (["ELOOP", "ENXIO", "ERR_NOT_REGULAR_FILE"].includes(error?.code)) throw fail("RUNNER_CREDENTIALS_INVALID", `${file} must be a file, not a link or a folder.`);
    throw error;
  }
  let value;
  try { value = JSON.parse(text); } catch { throw fail("RUNNER_CREDENTIALS_INVALID", `${file} isn't valid JSON; it was left as it is.`); }
  const grant = Array.isArray(value?.grants) && value.grants.length >= 1 ? value.grants[0] : null;
  const caseId = Array.isArray(grant?.case_ids) && grant.case_ids.length === 1 ? grant.case_ids[0] : null;
  const keys = typeof caseId === "string" && value?.case_keys && typeof value.case_keys === "object" && !Array.isArray(value.case_keys) ? value.case_keys[caseId] : null;
  if (value?.schema_version !== 1 || grant?.principal_id !== RUNNER_TRIAL_PRINCIPAL || typeof caseId !== "string" || !validCaseKeys(keys)
    || Object.values(value.case_keys).some((entry) => !validCaseKeys(entry))) {
    throw fail("RUNNER_CREDENTIALS_INVALID", `${file} wasn't made by this script; it was left as it is. Use another --dir for the trial.`);
  }
  if (value.root_dir !== vault) throw fail("RUNNER_CREDENTIALS_INVALID", `${file} names another vault folder; it was left as it is. Start with the --dir it was made for.`);
  return value;
}

const notReady = () => fail("RUNNER_TRIAL_NOT_READY", "Start the trial once before adding a client.");

// A client added (design, 4.2): a case with keys of its own, made from random bytes and never changed, and the owner's label for them.
// The keys first, then the list: a list that names a case always has its keys, and keys that no list names open nothing. Labels are
// compared without regard to case. A running server has neither the keys nor a grant for the new case until its next start.
export async function addRunnerClientLocked({ trialDir, label, now = () => new Date() }) {
  const vault = path.join(trialDir, "vault");
  const credentialsPath = path.join(trialDir, CREDENTIALS_FILE);
  const credentials = await readTrialCredentials(credentialsPath, vault);
  if (credentials === null) throw notReady();
  const checked = validateClientLabel(label);
  const list = await readRunnerClients(trialDir);
  if (list.clients.length >= MAX_RUNNER_CLIENTS) throw fail("RUNNER_CLIENTS_FULL", `The client list holds at most ${MAX_RUNNER_CLIENTS} clients.`);
  if (list.clients.some((client) => client.label.toLocaleLowerCase("en") === checked.toLocaleLowerCase("en"))) throw fail("RUNNER_CLIENT_LABEL_TAKEN", "Another client already has that label; choose another.");
  let caseId;
  do { caseId = `case-${randomUUID()}`; } while (Object.hasOwn(credentials.case_keys, caseId));
  credentials.case_keys[caseId] = newCaseKeys();
  await writePrivateFile(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`);
  const added = { case_id: caseId, label: checked, added_at: now().toISOString(), journal: { corpus_id: null, consent: null } };
  try { await writeRunnerClients(trialDir, { ...list, clients: [...list.clients, added] }); }
  catch (error) { throw unwritten(error); }
  return { number: list.clients.length + 1, caseId };
}


// The list and records can be read independently while a reply or a writer holds the folder lock.
export async function runnerPeopleView({ trialDir, grantedCaseIds }) {
  const [{ clients }, records] = await Promise.all([readRunnerClients(trialDir), readConsentRecords(trialDir).catch(() => null)]);
  return {
    words: { version: JOURNAL_CONSENT_WORDS_VERSION, journal: JOURNAL_CONSENT_WORDS, tab: TAB_CONSENT_WORDS },
    people: [
      { kind: "own", label: "You" },
      ...clients.map((client, index) => {
        const extra = records?.[client.case_id];
        const journalRecord = client.journal.consent;
        const journalWordsRecord = matchingJournalWords(journalRecord, extra);
        const tabRecord = extra?.tab ?? null;
        return {
          kind: "client", caseId: client.case_id, number: index + 1, label: client.label,
          ready: grantedCaseIds.has(client.case_id),
          journalConsent: journalConsentState(client),
          journalConsentWords: records === null || !journalRecord ? null : journalWordsRecord?.words ?? 1,
          tabConsent: records === null ? "unreadable" : consentState(tabRecord),
          journalRecord, journalWordsRecord, tabRecord
        };
      })
    ]
  };
}

function matchingJournalWords(record, extra) {
  return record && record.confirmed_at === extra?.journal?.confirmed_at ? extra.journal : null;
}

const consentState = (record) => record === null ? "none" : record.withdrawn_at === null ? "confirmed" : "withdrawn";

function assertCurrentConsent(expected, record) {
  if (expected !== undefined && !sameConsentRecord(expected, record)) {
    throw fail("RUNNER_CONSENT_CHANGED", "The consent changed since this form was opened. Reload People before trying again.");
  }
}

function assertConsentClock(record, at) {
  if (record === null) return;
  const time = Date.parse(at);
  const behind = record.withdrawn_at === null ? time < Date.parse(record.confirmed_at) : time <= Date.parse(record.withdrawn_at);
  if (behind) throw fail("RUNNER_CONSENT_CLOCK_BEHIND", "Nothing changed: this computer's clock isn't past this consent's last recorded change. Check the clock, then try again.");
}

function changedConsent(record, action, at) {
  assertConsentClock(record, at);
  return action === "confirm" ? { confirmed_at: at, withdrawn_at: null } : { ...record, withdrawn_at: at };
}

function consentClient(clients, caseId, number) {
  const client = caseId === undefined ? clients[number - 1] : clients.find((entry) => entry.case_id === caseId);
  if (!client) throw fail("RUNNER_CASE_UNKNOWN", caseId === undefined ? "There's no client with that number." : "This case isn't one of the runner trial's clients.");
  return client;
}

// Only main's client list is used while holding the trial folder lock.
async function recordJournalLocked({ trialDir, caseId, number, action, expected, now }) {
  const list = await readRunnerClients(trialDir);
  const client = consentClient(list.clients, caseId, number);
  const record = client.journal.consent;
  assertCurrentConsent(expected, record);
  const at = now().toISOString();
  const state = journalConsentState(client);
  if ((state === "confirmed") === (action === "confirm")) {
    return { id: client.case_id, record, changed: false, state, at };
  }
  client.journal.consent = changedConsent(record, action, at);
  try { await writeRunnerClients(trialDir, list); }
  catch (error) { throw unwritten(error); }
  return { id: client.case_id, record: client.journal.consent, changed: true, state: journalConsentState(client), at };
}

function recordTabConsent({ trialDir, caseId, action, expected, now }) {
  return withPeopleLock(trialDir, async (directory, records) => {
    const { clients } = await readRunnerClients(trialDir);
    const client = consentClient(clients, caseId);
    const extra = records[caseId] ?? { journal: null, tab: null };
    assertCurrentConsent(expected, extra.tab);
    if (action === "confirm" && journalConsentState(client) !== "confirmed") {
      throw fail("RUNNER_TAB_CONSENT_NEEDS_JOURNAL", "The Journal-tab consent can be recorded only while the journal consent stands.");
    }
    const state = consentState(extra.tab);
    if ((state === "confirmed") === (action === "confirm")) return { changed: false, state };
    extra.tab = changedConsent(extra.tab, action, now().toISOString());
    records[caseId] = extra;
    await writeConsentRecords(directory, records, clients);
    return { changed: true, state: consentState(extra.tab) };
  });
}

function saveJournalWords(trialDir, { id, record, changed, at }) {
  return withPeopleLock(trialDir, async (directory, records) => {
    const { clients } = await readRunnerClients(trialDir);
    const client = clients.find(({ case_id }) => case_id === id);
    if (!client || !sameConsentRecord(record, client.journal.consent)) return { consentChanged: true, caseId: id };
    const extra = records[id] ?? { journal: null, tab: null };
    const standingWords = matchingJournalWords(record, extra);
    if (!changed && standingWords) return { journalWordsRecord: standingWords };
    if (!changed) assertConsentClock(client.journal.consent, at);
    const journalWordsRecord = { confirmed_at: record.confirmed_at, words: JOURNAL_CONSENT_WORDS_VERSION, agreed_at: at };
    extra.journal = journalWordsRecord;
    records[id] = extra;
    await writeConsentRecords(directory, records, clients);
    return { journalWordsRecord, ...(!changed ? { wordsChanged: true } : {}) };
  });
}

export function validateRunnerConsentChange({ part, action, words }) {
  if (part !== "journal" && part !== "tab") throw new ValidationError("Choose the journal or Journal-tab consent.");
  if (action !== "confirm" && action !== "withdraw") throw new ValidationError("Choose whether to confirm or withdraw the consent.");
  if (action === "confirm" && words !== JOURNAL_CONSENT_WORDS_VERSION) {
    throw fail("RUNNER_CONSENT_WORDS_OUTDATED", "Reload People and read the current consent words before recording.");
  }
}

// A standing re-confirmation keeps its original journal consent and records when the new words were agreed to.
export async function recordRunnerConsent({ trialDir, caseId, number, part, action, words, expected, now = () => new Date(), lockOptions }) {
  validateRunnerConsentChange({ part, action, words });
  if (part === "tab") return recordTabConsent({ trialDir, caseId, action, expected, now });
  const journal = await withTrialFolderLock(trialDir,
    () => recordJournalLocked({ trialDir, caseId, number, action, expected, now }), lockOptions);
  const { record, changed, state } = journal;
  if (action === "withdraw") return { changed, state };

  try {
    return { changed, state, ...await saveJournalWords(trialDir, journal) };
  } catch (error) {
    if (error.code === "RUNNER_CONSENT_CLOCK_BEHIND") throw error;
    return { changed, state, wordsNotSavedAt: record.confirmed_at, caseId: journal.id };
  }
}
