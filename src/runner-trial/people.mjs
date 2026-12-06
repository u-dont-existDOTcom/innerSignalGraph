import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { withOpenedRegularFile } from "../core/opened-regular-file.mjs";
import {
  JOURNAL_CONSENT_WORDS, JOURNAL_CONSENT_WORDS_VERSION, MAX_RUNNER_CLIENTS, TAB_CONSENT_WORDS,
  journalConsentState, readRunnerClients, syncFolder, tabConsentState, validateClientLabel, writeRunnerClients
} from "./clients.mjs";

// The page and the terminal share these writes. The caller holds the trial folder lock before reading or changing the list.
export const RUNNER_TRIAL_PRINCIPAL = "runner-trial-local-owner";
export const CREDENTIALS_FILE = "credentials.json";

const fail = (code, message) => new RuntimeError(message, { code });
// A write of the list that failed: whether it landed can't be told (the rename may have, and its folder's sync not), so the words say to
// look again, with the failure's code and never its message (which can name a path).
const unwritten = (error) => fail("RUNNER_CLIENTS_UNWRITTEN", `The client list may not have been written (${/^[A-Z][A-Z0-9_]{1,40}$/u.test(error?.code ?? "") ? error.code : "failed"}): look at the list again.`);

export const newCaseKeys = () => ({ routine_kek_base64: randomBytes(32).toString("base64"), recovery_secret_base64: randomBytes(32).toString("base64") });
export const validCaseKeys = (keys) => Boolean(keys) && typeof keys === "object" && typeof keys.routine_kek_base64 === "string" && typeof keys.recovery_secret_base64 === "string";

// Writes a file only you can read (mode 0600) whole or not at all: a new file beside it, then renamed over it.
export async function writePrivateFile(file, text) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fsp.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fsp.rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try { await fsp.rename(temporary, file); } catch (error) {
    await fsp.rm(temporary, { force: true });
    throw error;
  }
  // Durable only once the folder is synced, so a power cut can't keep a newer client list beside older credentials.
  await syncFolder(path.dirname(file));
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
  const added = { case_id: caseId, label: checked, added_at: now().toISOString(), journal: { corpus_id: null, consent: null, tab_consent: null } };
  try { await writeRunnerClients(trialDir, { ...list, clients: [...list.clients, added] }); }
  catch (error) { throw unwritten(error); }
  return { number: list.clients.length + 1, caseId };
}


// The People listing is independent of the conversations list. A client without a grant is visible only here until the next start.
export function runnerPeopleView({ clients, grantedCaseIds }) {
  return {
    words: { version: JOURNAL_CONSENT_WORDS_VERSION, journal: JOURNAL_CONSENT_WORDS, tab: TAB_CONSENT_WORDS },
    people: [
      { kind: "own", label: "You" },
      ...clients.map((client, index) => ({
        kind: "client", caseId: client.case_id, number: index + 1, label: client.label,
        ready: grantedCaseIds.has(client.case_id),
        journalConsent: journalConsentState(client),
        journalConsentWords: client.journal.consent?.words ?? null,
        tabConsent: tabConsentState(client)
      }))
    ]
  };
}

// A Journal-tab consent can be recorded while the journal consent stands. Withdrawing one part preserves the other's record.
export async function recordRunnerConsentLocked({ trialDir, caseId, number, part, action, words, now = () => new Date() }) {
  if (part !== "journal" && part !== "tab") throw new ValidationError("Choose the journal or Journal-tab consent.");
  if (action !== "confirm" && action !== "withdraw") throw new ValidationError("Choose whether to confirm or withdraw the consent.");
  if (action === "confirm" && words !== JOURNAL_CONSENT_WORDS_VERSION) {
    throw fail("RUNNER_CONSENT_WORDS_OUTDATED", "Reload People and read the current consent words before recording.");
  }
  const list = await readRunnerClients(trialDir);
  const client = caseId === undefined ? list.clients[number - 1] : list.clients.find((entry) => entry.case_id === caseId);
  if (!client) throw fail("RUNNER_CASE_UNKNOWN", caseId === undefined ? "There's no client with that number." : "This case isn't one of the runner trial's clients.");
  const isJournal = part === "journal";
  const field = isJournal ? "consent" : "tab_consent";
  const stateOf = isJournal ? journalConsentState : tabConsentState;
  const record = client.journal[field];
  const state = stateOf(client);
  if (action === "withdraw" && state !== "confirmed") return { changed: false, state };
  if (action === "confirm") {
    if (!isJournal && journalConsentState(client) !== "confirmed") {
      throw fail("RUNNER_TAB_CONSENT_NEEDS_JOURNAL", "The Journal-tab consent can be recorded only while the journal consent stands.");
    }
    if (state === "confirmed" && (!isJournal || record.words === words)) return { changed: false, state };
  }
  const latest = Math.max(Date.parse(record?.confirmed_at) || 0, Date.parse(record?.withdrawn_at) || 0);
  const time = now().getTime();
  client.journal[field] = action === "confirm"
    ? { confirmed_at: new Date(record && time <= latest ? latest + 1 : time).toISOString(), withdrawn_at: null, ...(isJournal ? { words } : {}) }
    : { ...record, withdrawn_at: new Date(Math.max(time, latest)).toISOString() };
  try { await writeRunnerClients(trialDir, list); }
  catch (error) { throw unwritten(error); }
  return { changed: true, state: stateOf(client) };
}
