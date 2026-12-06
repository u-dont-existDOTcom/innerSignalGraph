import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ValidationError } from "../core/errors.mjs";
import { withOpenedRegularFile } from "../core/opened-regular-file.mjs";
import { JOURNAL_CONSENT_WORDS_VERSION, syncFolder } from "./clients.mjs";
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
    if (journal !== null && (!hasFields(journal, ["confirmed_at", "words"]) ||
        !timestamp(journal.confirmed_at) || journal.words !== JOURNAL_CONSENT_WORDS_VERSION)) {
      invalid("The consent records file has an invalid journal words record.");
    }
  }
  return value.records;
}

// The file holds only People metadata. Main's readers continue to use clients.json alone.
export async function readConsentRecords(trialDir) {
  let text;
  try {
    text = await withOpenedRegularFile(path.join(trialDir, RECORDS_FILE), (handle, info) => {
      if ((info.mode & 0o077) !== 0) invalid("consents.json must be private to its owner (mode 0600).");
      if (typeof process.getuid === "function" && info.uid !== process.getuid()) invalid("consents.json belongs to another user.");
      return handle.readFile("utf8");
    });
  } catch (error) {
    if (error.code === "ENOENT") return {};
    if (["ELOOP", "ENXIO", "ERR_NOT_REGULAR_FILE"].includes(error.code)) invalid("consents.json must be a regular file, without following links.");
    throw error;
  }
  let value;
  try { value = JSON.parse(text); } catch { invalid("consents.json must contain valid JSON."); }
  return validateRecords(value);
}

// Only callers holding the trial folder's lock write these records.
export async function writeConsentRecords(trialDir, records, clients) {
  const ids = new Set(clients.map((client) => client.case_id));
  const value = { schema_version: 1, records: Object.fromEntries(Object.entries(records).filter(([id]) => ids.has(id))) };
  validateRecords(value);
  await writePrivateFile(path.join(trialDir, RECORDS_FILE), `${JSON.stringify(value, null, 2)}\n`);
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
