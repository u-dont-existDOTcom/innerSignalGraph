import { RuntimeError } from "../core/errors.mjs";
import { journalConsentRevision, readRunnerClients, runnerListEntry } from "./clients.mjs";

// The journal record is the epoch. Confirmations advance its timestamp, even
// across a clock rollback. A withdrawal changes the record independently of the tab.
export function captureJournalConsent({ trialDir, entry, revision = journalConsentRevision(entry), underLock, readList = () => readRunnerClients(trialDir),
  changed = () => new RuntimeError("This person's journal consent changed. Start the journal work again.", { code: "RUNNER_JOURNAL_CONSENT" }) }) {
  const caseId = entry.case_id;
  async function check() {
    const current = runnerListEntry(await readList(), caseId);
    if (!current || journalConsentRevision(current.entry) !== revision) throw changed();
    return current.entry;
  }
  async function commitLocked(operation) {
    await check();
    return operation();
  }
  const commit = (operation) => underLock(() => commitLocked(operation));

  function protectStore(store, { signal, beforeCommit = () => {}, locked = false } = {}) {
    const atRename = (rename) => (locked ? commitLocked : commit)(async () => {
      await beforeCommit();
      return rename();
    });
    return { ...store,
      writeObject: (input) => store.writeObject({ ...input, signal, commit: atRename }),
      writeJsonObject: (input) => store.writeJsonObject({ ...input, signal, commit: atRename }),
      writeChunkedOriginal: (input) => store.writeChunkedOriginal({ ...input, signal, commit: atRename }),
      writeChunkedOriginalStream: (input) => store.writeChunkedOriginalStream({ ...input, signal, commit: atRename })
    };
  }
  return { revision, check, commit, commitLocked, protectStore };
}
