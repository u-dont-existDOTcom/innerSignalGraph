import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { withOpenedRegularFile } from "../core/opened-regular-file.mjs";
import { JOURNAL_CONSENT_WORDS_VERSION, syncFolder } from "./clients.mjs";
import { withTrialFolderLock } from "./folder-lock.mjs";
import { RUNNER_TRIAL_CASE_ID_PATTERN } from "./switch.mjs";

const RECORDS_FILE = "consents.json";
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const timestamp = (value) => typeof value === "string" && TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasFields = (value, fields) => object(value) && Object.keys(value).length === fields.length
  && fields.every((field) => Object.hasOwn(value, field));
const invalid = (message) => { throw new ValidationError(message, { code: "RUNNER_CONSENT_RECORDS_INVALID" }); };

export function isConsentRecord(record) {
  return record === null || (hasFields(record, ["confirmed_at", "withdrawn_at"]) && timestamp(record.confirmed_at)
    && (record.withdrawn_at === null || (timestamp(record.withdrawn_at) && Date.parse(record.withdrawn_at) >= Date.parse(record.confirmed_at))));
}

export const sameConsentRecord = (a, b) =>
  a === b || (a !== null && b !== null && a.confirmed_at === b.confirmed_at && a.withdrawn_at === b.withdrawn_at);

function validateRecords(value) {
  if (!hasFields(value, ["schema_version", "records"]) || value.schema_version !== 1 || !object(value.records)) {
    invalid("The consent records file has an unexpected format.");
  }
  for (const [id, entry] of Object.entries(value.records)) {
    if (!RUNNER_TRIAL_CASE_ID_PATTERN.test(id) || !hasFields(entry, ["journal", "tab"]) || !isConsentRecord(entry.tab)) {
      invalid("The consent records file has an invalid entry.");
    }
    const { journal } = entry;
    if (journal !== null && (!hasFields(journal, ["confirmed_at", "words", "agreed_at"]) ||
        !timestamp(journal.confirmed_at) || journal.words !== JOURNAL_CONSENT_WORDS_VERSION ||
        !timestamp(journal.agreed_at) || Date.parse(journal.agreed_at) < Date.parse(journal.confirmed_at))) {
      invalid("The consent records file has an invalid journal words record.");
    }
  }
  return value.records;
}

const recordsUnavailable = "People’s consent records are unreadable. Journal-tab consent cannot be changed.";

async function checkedPeopleDirectory(trialDir, { create = false } = {}) {
  const directory = path.join(trialDir, "people");
  if (create) {
    try { await fsp.mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const info = await fsp.lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    invalid(recordsUnavailable);
  }
  // Even on EEXIST, another writer may have just made the directory without syncing its entry yet.
  if (create) await syncFolder(trialDir);
  return directory;
}

// The People lock is separate from the trial folder lock used by replies, Delete and the terminal.
export async function withPeopleLock(trialDir, operation) {
  const directory = await checkedPeopleDirectory(trialDir, { create: true });
  try {
    return await withTrialFolderLock(directory, async () => {
      const records = await readConsentRecords(trialDir);
      return operation(directory, records);
    });
  } catch (error) {
    if (error.code === "RUNNER_FOLDER_LOCKED") {
      throw new RuntimeError("The People records are busy. Try again in a moment.", { code: "RUNNER_PEOPLE_LOCKED" });
    }
    if (error.code === "RUNNER_FOLDER_LOCK_LEFT") {
      throw new RuntimeError("A People change left its lock behind. Once no People change is running, clear the lock in the people folder and try again.", { code: "RUNNER_PEOPLE_LOCK_LEFT" });
    }
    throw error;
  }
}

// Main's readers continue to use clients.json alone. An absent file has no records, and a bad file is never read through a link.
export async function readConsentRecords(trialDir) {
  try {
    const directory = await checkedPeopleDirectory(trialDir);
    const value = await withOpenedRegularFile(path.join(directory, RECORDS_FILE), async (handle, info) => {
      if (info.nlink !== 1 || (info.mode & 0o777) !== 0o600 ||
          (typeof process.getuid === "function" && info.uid !== process.getuid())) {
        invalid(recordsUnavailable);
      }
      return JSON.parse(await handle.readFile("utf8"));
    });
    return validateRecords(value);
  } catch (error) {
    if (error.code === "ENOENT") return {};
    invalid(recordsUnavailable);
  }
}

// Hold the People lock for the write. Keep tab consents of known clients and only words that still match the main record.
export async function writeConsentRecords(directory, records, clients) {
  const entries = [];
  for (const { case_id: id, journal: { consent } } of clients) {
    const record = records[id];
    if (!record) continue;
    const journal = record.journal?.confirmed_at === consent?.confirmed_at ? record.journal : null;
    if (journal || record.tab) entries.push([id, { journal, tab: record.tab }]);
  }
  const value = { schema_version: 1, records: Object.fromEntries(entries) };
  validateRecords(value);
  await writePrivateFile(path.join(directory, RECORDS_FILE), `${JSON.stringify(value, null, 2)}\n`);
}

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
