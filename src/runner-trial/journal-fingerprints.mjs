import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { RuntimeError } from "../core/errors.mjs";
import { clientJournalFolder, readPrivateFile } from "./clients.mjs";
import { writePrivateTrialFile } from "./people.mjs";

const keyFile = (trialDir, caseId) => path.join(clientJournalFolder(trialDir, caseId), "reading-key.json");
const invalidKey = () => new RuntimeError("The key for journal fingerprints couldn't be read.", { code: "RUNNER_JOURNAL_KEY_INVALID" });

async function readKey(file, openWithin) {
  const stored = await readPrivateFile(file, "The key for journal fingerprints", { openWithin });
  if (stored === null) return null;
  let value;
  try { value = JSON.parse(stored); } catch { throw invalidKey(); }
  if (value?.schema_version !== 1 || typeof value.key !== "string" || !/^[a-f0-9]{64}$/u.test(value.key)) throw invalidKey();
  return Buffer.from(value.key, "hex");
}

// The caller holds the folder lock and has already verified the recipient key's directory.
export async function ensureJournalFingerprintKey(trialDir, caseId, check, { create = true } = {}) {
  const file = keyFile(trialDir, caseId);
  const existing = await readKey(file);
  if (existing) {
    existing.fill(0);
    return;
  }
  if (!create) throw invalidKey();
  const key = randomBytes(32);
  try { await writePrivateTrialFile(file, JSON.stringify({ schema_version: 1, key: key.toString("hex") }) + "\n", { check }); }
  finally { key.fill(0); }
}

export async function withJournalFingerprintKey(trialDir, caseId, operation, { optional = false, openWithin } = {}) {
  const key = await readKey(keyFile(trialDir, caseId), openWithin);
  if (!key && !optional) throw invalidKey();
  try { return await operation(key); }
  finally { key?.fill(0); }
}

export function journalContentFingerprint(key, purpose, value) {
  return createHmac("sha256", key).update(purpose).update("\0").update(value).digest("hex");
}

export async function assertUniqueUpload(trialDir, list, caseId, digest, { openWithin } = {}) {
  for (const person of list.clients) {
    const uploads = person.journal.uploads ?? [];
    if (person.case_id === caseId || !uploads.length) continue;
    const duplicate = uploads.includes(digest) || await withJournalFingerprintKey(trialDir, person.case_id,
      (key) => key && uploads.includes(journalContentFingerprint(key, "upload", digest)), { optional: true, openWithin });
    if (duplicate) throw new RuntimeError("This file was already copied for another person.", { code: "RUNNER_JOURNAL_FILE_OTHER_CASE" });
  }
}

export const questionsHoldFingerprint = (key, digest) => `hmac:${journalContentFingerprint(key, "questions-held-back", digest)}`;

export const readingHoldCandidates = (key, digest) => key ? [journalContentFingerprint(key, "held-back", digest), digest] : [digest];
