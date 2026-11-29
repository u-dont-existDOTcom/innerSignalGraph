import fs from "node:fs/promises";
import path from "node:path";
import { RuntimeError } from "../core/errors.mjs";
import { withOpenedRegularFile } from "../core/opened-regular-file.mjs";
import { clientJournalFolder } from "./clients.mjs";
import { writePrivateTrialFile } from "./people.mjs";

export const CLIENT_COPY_KEY_FILE = "copy-key.json";
const keyError = () => new RuntimeError("The key for a copy from the server couldn't be read.", { code: "RUNNER_JOURNAL_KEY_INVALID" });

async function assertPrivateDirectory(directory) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (typeof process.getuid === "function" && info.uid !== process.getuid())) throw keyError();
}

export async function readJournalCopyKey(trialDir, caseId) {
  const folder = clientJournalFolder(trialDir, caseId);
  const file = path.join(folder, CLIENT_COPY_KEY_FILE);
  try {
    await assertPrivateDirectory(path.dirname(folder));
    await assertPrivateDirectory(folder);
    return await withOpenedRegularFile(file, async (handle, info) => {
      if ((info.mode & 0o077) !== 0 || info.size > 4096) throw keyError();
      const value = JSON.parse(await handle.readFile("utf8"));
      if (value?.schema_version !== 1 || value.kind !== "runner_journal_copy_key" || value.case_id !== caseId
        || typeof value.private_key !== "string") throw keyError();
      const { validateJournalCopyRecipient } = await import("../journal-import/journal-copy.mjs");
      return { publicKey: validateJournalCopyRecipient(value.public_key), privateKey: value.private_key };
    });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw keyError();
  }
}

export async function ensureJournalCopyKeyLocked(trialDir, caseId, check) {
  check();
  const existing = await readJournalCopyKey(trialDir, caseId);
  if (existing) return existing.publicKey;
  const folder = clientJournalFolder(trialDir, caseId);
  // Do not follow a symlink in either of the directories that will hold the key.
  for (const directory of [path.dirname(folder), folder]) {
    check();
    try { await fs.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error?.code !== "EEXIST") throw error; }
    await assertPrivateDirectory(directory);
  }
  const { createJournalCopyKeyPair } = await import("../journal-import/journal-copy.mjs");
  const pair = createJournalCopyKeyPair();
  check();
  await writePrivateTrialFile(path.join(folder, CLIENT_COPY_KEY_FILE), `${JSON.stringify({
    schema_version: 1, kind: "runner_journal_copy_key", case_id: caseId, public_key: pair.publicKey, private_key: pair.privateKey
  }, null, 2)}\n`);
  return pair.publicKey;
}

// Called under the trial-folder lock. Keep an existing pre-keyed corpus
// addressable so repeating an older import checks the same publication.
export async function runnerJournalCopyCorpusId({ trialDir, caseId, bundle, caseAccessService, authContext }) {
  const { journalCopyCorpusId } = await import("../journal-import/journal-copy.mjs");
  const legacy = journalCopyCorpusId(bundle);
  const existing = await caseAccessService.inspectJournalCorpus(caseId, legacy, {
    requiredScope: "case:read", requiredPurpose: "session_use"
  }, authContext).catch((error) => {
    if (error?.code !== "PRIVATE_CASE_NOT_FOUND") throw error;
    return null;
  });
  if (existing?.reference) return legacy;
  const { ensureReadingKey, withReadingKey, journalContentFingerprint } = await import("./journal-reading.mjs");
  await ensureReadingKey(trialDir, caseId);
  return withReadingKey(trialDir, caseId, (key) => {
    const identity = JSON.stringify([bundle.source, bundle.exported_at, bundle.content_sha256]);
    return `journal-copy-${journalContentFingerprint(key, "server-copy", identity).slice(0, 32)}`;
  });
}
