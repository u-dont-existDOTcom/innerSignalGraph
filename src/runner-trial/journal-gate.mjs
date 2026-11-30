import { createJournalAccess } from "./journal-access.mjs";
import { withTrialFolderLock } from "./folder-lock.mjs";
import { coldTestReceiptMatches, coldTestReceiptNames, readRunnerClients } from "./clients.mjs";

// The runner trial's journal gate (docs/superpowers/specs/2026-11-23-runner-client-cases-design.md, point 5; the owner's answer 1a
// to question i73): a client's journal reaches a turn only through pull request 241's session-use reader, and only when all three
// hold for that client at that moment:
//   (a) the owner has confirmed the client's consent and not withdrawn it (clients.json, read at every retrieval and again after the
//       read, because a grant is read only when the server starts);
//   (b) the client's journal copy in their runner case has an active generation published for session_use (the reader's own check,
//       under the client's own grant, which holds the session_use purpose only after a consent);
//   (c) a passing cold-test receipt names exactly the snapshot the reader read (the case, corpus, generation, manifest and visibility
//       epoch: a pass on another generation, the server's included, doesn't carry over), the version of the reader that reads it (a pass
//       of another reader's search doesn't either) and the pass rule as it is (nor does a pass by an earlier rule).
// Short of any of them, the turn's snapshot records a journal part with no quotations and the reason, and the reply is made from
// the conversation alone, as without a journal. Only quotations the reader verified against the stored bytes are ever returned.
// Nothing here copies or tests a journal: the copy step (an export where the journal lives, on the owner's go, and an import into the
// client's runner case) and the cold test are their own commands (src/cli/journal-import.mjs, scripts/runner-trial-journal.mjs).

const closed = (availability, reason) => ({
  availability,
  retrieval_status: availability === "unavailable" ? "failed" : "not_attempted",
  source_items: [], receipts: [], coverage: null, more_available: false,
  omissions: [{ reason, count: 1 }],
  budget: { max_tokens: 8000, max_bytes: 64000, used_tokens: 0, used_bytes: 0 }
});

// How long the controller and the cold test wait for a journal search.
export const JOURNAL_SEARCH_TIMEOUT_MS = 4000;

export function createRunnerJournalGate({ trialDir, caseAccessService, readerFor, clientsFor = () => readRunnerClients(trialDir),
  access = createJournalAccess({ trialDir, readList: clientsFor, underLock: (operation, options) =>
    withTrialFolderLock(trialDir, operation, { waitMs: 5_000, ...options }) }) }) {
  const readerOf = (ticket, corpusId) => readerFor
    ? ticket.read(() => readerFor({ caseAccessService: ticket.protectService(caseAccessService), corpusId }))
    : ticket.openSessionUseReader({ caseAccessService, corpusId });
  async function forQuery(caseId, options) {
    if (Object.hasOwn(options, "ticket")) return options.ticket;
    return access.admit(caseId, { optional: true });
  }

  return Object.freeze({
    admit: access.admit,
    async freezeResponseEvidenceJournal(options = {}) {
      const { caseId, query, questions, addsTo, maximumTokens, maximumBytes, authContext } = options;
      let ticket;
      try { ticket = await forQuery(caseId, options); }
      catch { return closed("unavailable", "client_list_unreadable"); }
      if (!ticket) {
        const client = (await clientsFor().catch(() => ({ clients: [] }))).clients.find((entry) => entry.case_id === caseId);
        return client?.journal.corpus_id ? closed("not_authorized", "journal_consent_missing") : closed("not_configured", "no_journal_copy");
      }
      try {
        return await ticket.read(async ({ entry: client }) => {
          const corpusId = client.journal.corpus_id;
          if (corpusId === null) return closed("not_configured", "no_journal_copy");
          const receipt = await ticket.readColdTestReceipt();
          if (!receipt || receipt.corpus_id !== corpusId) return closed("unavailable", "cold_test_receipt_missing");
          const reader = await readerOf(ticket, corpusId);
          if (!coldTestReceiptNames(receipt, reader.version)) return closed("unavailable", "cold_test_receipt_mismatch");
          const result = await reader.read({ caseId, query, questions, addsTo, maximumTokens, maximumBytes, authContext });
          if (result?.availability !== "available") return result;
          const read = result.receipts?.[0];
          const matches = (named) => coldTestReceiptMatches(named, { caseId, corpusId: read.corpus_id, generation: read.generation,
            manifestObjectId: read.manifest_object_id, visibilityEpoch: read.visibility_epoch, readerVersion: reader.version });
          if (!read || !matches(receipt) || !matches(await ticket.readColdTestReceipt())) return closed("unavailable", "cold_test_receipt_mismatch");
          if ((await ticket.check()).entry.journal.corpus_id !== corpusId) return closed("not_authorized", "journal_consent_missing");
          return result;
        });
      } catch (error) {
        if (error?.code === "RUNNER_JOURNAL_CONSENT" || error?.code === "JOURNAL_GATE_CLOSED") return closed("not_authorized", "journal_consent_missing");
        throw error;
      }
    },
    async openNow(options = {}) {
      const { caseId, authContext } = options;
      try {
        const ticket = await forQuery(caseId, options);
        if (!ticket) return false;
        return await ticket.read(async ({ entry: client }) => {
          const corpusId = client.journal.corpus_id;
          if (corpusId === null) return false;
          const service = ticket.protectService(caseAccessService);
          const { reference } = await service.inspectJournalCorpus(caseId, corpusId, {
            requiredScope: "case:read", requiredPurpose: "session_use"
          }, authContext);
          if (!reference?.active_generation) return false;
          const reader = await readerOf(ticket, corpusId);
          const receipt = await ticket.readColdTestReceipt();
          if (!coldTestReceiptMatches(receipt, { caseId, corpusId, generation: reference.active_generation, manifestObjectId: reference.manifest_object_id,
            visibilityEpoch: reference.visibility_epoch, readerVersion: reader.version })) return false;
          return (await ticket.check()).entry.journal.corpus_id === corpusId;
        });
      } catch { return false; }
    }
  });
}
