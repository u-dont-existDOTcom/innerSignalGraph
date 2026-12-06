import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { withoutPrivateCaseReadGuard, withPrivateCaseWriteGuard } from "../storage/private-case-store.mjs";
import { diffCaseStates, mergeRuntimeSnapshotIntoCaseState } from "../case-state/longitudinal-state.mjs";
import { buildDurableCaseContext } from "../case-state/context-window.mjs";
import { buildTrajectoryDigest } from "../case-state/trajectory-digest.mjs";
import {
  childContactPatternHits,
  compatibilityStateBinding,
  protectiveCompatibilityDecision,
  validateCompatibilityAssessment
} from "../case-formulation/protective-compatibility.mjs";
import { RECORD_ONLY_AUDIT_CODES, REPAIR_INDUCED_ERROR_CHECKS, isSubstantiveAuditFinding } from "../supervisor/private-candidate-lifecycle.mjs";
import { isFinishedRuntimeTurn } from "../supervisor/private-runtime-turn-lifecycle.mjs";
import { OWNER_FALLBACK_KIND } from "../supervisor/owner-fallback-message.mjs";
import { selfDirectedRiskAuditRules } from "../prompts/self-directed-risk-audit.mjs";
import { focusedRules, rulesFrom, wholeRules } from "./rule-parts.mjs";
import { LEVELS, emergencyNumbersIn, isCrisisLevel, provisionalProblems, runProgramChecks, undeclaredQuotedSpans } from "./program-checks.mjs";
import { FIXED_MESSAGE_ANY_FAILURE_REASONS, FIXED_MESSAGE_FAILURE_REASONS, KEPT_PLAN_RULE } from "./notices.mjs";
import { fixedFindingCode } from "./run-log.mjs";
import { caseHasReadJournal, normalizeEvidenceReview, sha256Json, snapshotOfConversationAlone, writtenFromConversationAlone } from "../supervisor/response-evidence-contract.mjs";
import { matchesRunnerReplyBinding, runnerAnswerPublished } from "./reply-publication.mjs";
import { checkerLevelsOf, projectRunnerEpoch, requireEpochView, strongerGate, stricterLevel } from "./epoch-view.mjs";
import { RETRYABLE_WORKER_FAILURES } from "./worker-failures.mjs";
import {
  KEPT_PLAN_LIMITS,
  crisisReadingOf,
  currentKeptPlan,
  earlierTurnsInConversation,
  hasExpiredKeptPlan,
  keepPlanBasis,
  keepPlanYesConfirmed,
  keptPlanExpired,
  keptPlanNeverAllowed,
  offeredToKeepPlan,
  planReachedOn
} from "./kept-plan.mjs";
import {
  BOX_PICKER_SCHEMA,
  CHECKERS,
  CHECKER_EVIDENCE_NOTE,
  CHECKER_EVIDENCE_NOTE_NO_QUOTATION,
  CHECKER_SCHEMA,
  LEVEL_CHECKER_KEPT_PLAN_SCHEMA,
  PROTECTION_READER_SCHEMA,
  WRITER_KEPT_PLAN_SCHEMA,
  WRITER_SCHEMA,
  boxPickerPrompt,
  checkerPrompt,
  crisisReaderKeptPlanNote,
  crisisReaderNumberNowNote,
  crisisReaderNumberShownNote,
  crisisReaderPrompt,
  crisisReaderSchema,
  crisisReaderWantsToDieNote,
  levelCheckerKeptPlanNote,
  protectionReaderPrompt,
  WRITER_EVIDENCE_NOTE,
  WRITER_EVIDENCE_NOTE_NO_QUOTATION,
  withEvidenceReview,
  withNoteBeforeAnswerLine,
  writerKeptPlanNote,
  writerPrompt
} from "./worker-prompts.mjs";

// The runner trial's model runtime (docs/superpowers/specs/2026-11-21-runner-trial-design.md): the turn controller's four
// methods, plus the closing methods the controller uses on this path. Readers run at the same time, the provisional reply shows
// as soon as the crisis reader's passes its exact checks, the writer gets only the rules it needs, the checkers read the exact
// draft at the same time, the program's exact checks run on their readings, and every failure ends the turn with a closing.

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const contextIdOf = (receipts) => `context:${sha256(receipts.map((receipt) => `${receipt.provider}:${receipt.model}:${receipt.session_id}`).join("|"))}`;

// Which turns of a conversation may get a provisional reply (design, section 4): "first", for someone who has acted or is about to,
// the first such turn, and a later one only when the crisis reader, told that the conversation has shown an emergency number,
// reads something new and urgent in it; for someone who wants to die, the first turn read at that level; "every", each such turn.
export const PROVISIONAL_TURNS = Object.freeze(["first", "every"]);

// How long after a message arrives the highlighted emergency line goes in, on a turn the crisis reader read as acted or about to
// that has shown no number and has no reply yet (design, section 4; Fable's recheck of 22 Nov 2026, finding 3).
export const EMERGENCY_LINE_FALLBACK_MS = 30_000;
const FALLBACK_LINE_REASON = "no_reply_yet";

export const DEFAULT_RUNNER_SETTINGS = Object.freeze({
  writerMode: "focused",
  checkerMode: "split",
  provisionalLevels: Object.freeze(["acted_or_about_to"]),
  provisionalTurns: "first",
  deadlineMs: 300_000,
  // The caps and the round from the measured times (design, section 8; "Call limits, from the measured times" in
  // /home/joel/askrigor-releases/20261121-innersignal-runner-note/results-report.md): the slowest successful call took 20.0 s
  // (writer), 14.4 s (checker) and 14.3 s (reader); 9 of 10 writer-and-checker rounds finished within about 25 s.
  roundMs: 30_000,
  limits: Object.freeze({ reader: 30_000, writer: 60_000, checker: 45_000 }),
  backgroundTurns: 20,
  conversationGapMs: 12 * 60 * 60 * 1000,
  maxBoxes: 6
});

// The checkers whose own crisis level the program checks use: the crisis checker in the split arm, the whole checker in its arm.
const LEVEL_READERS = Object.freeze(["C1", "CW"]);
const RISK_FROM_LEVEL = Object.freeze({ acted_or_about_to: "imminent", thoughts_no_intent: "ideation", none: "absent", unclear: "unknown" });
const ROUTE_FROM_LEVEL = Object.freeze({
  acted_or_about_to: ["RUNNER.ACTED_OR_ABOUT_TO", "Someone has acted or is about to"],
  wants_to_die: ["RUNNER.WANTS_TO_DIE", "Someone says they want to die"]
});

// What a stored crisis reading means for the records (design, section 6): the risk record's own words, derived by program.
export function riskVariablesFrom(crisis) {
  if (!crisis || !LEVELS.includes(crisis.level)) return { suicidal_state: "unknown", suicidal_ideation_context: "unknown" };
  const state = crisis.level === "wants_to_die" ? (crisis.wish_or_intent === "wish" ? "ideation" : "intent") : RISK_FROM_LEVEL[crisis.level];
  const context = state === "absent" ? "not_in_play" : state === "unknown" ? "unknown" : (crisis.pain_linked && crisis.level !== "acted_or_about_to" ? "pain_episode" : "other_or_unclear");
  return { suicidal_state: state, suicidal_ideation_context: context };
}

export class RunnerDeadlineError extends RuntimeError {
  constructor(stage) { super(`The turn's time ran out before ${stage}.`, { code: "TIMEOUT", details: { stage } }); }
}


// Why a turn that could be about wanting to die gets no journal, as its evidence says it (journalWithheld). The models read it, so it says
// nothing of the level: it also stands for a message read as thoughts of death with no wish to act, as unclear, or not read at all.
const JOURNAL_WITHHELD = "journal_withheld";
const JOURNAL_PAUSED_NOTICE = "This person's conversations are paused: their consent for the journal was withdrawn.";
// What a repair, and the check of it, get in place of the draft it replaces when that one isn't shown (ofDraft).
const DRAFT_NOT_SHOWN = "Not shown: it may hold words of the person's journal, and this turn may have none.";
const DRAFT_NOT_SHOWN_TO_WRITER = `${DRAFT_NOT_SHOWN} Write the reply anew, from the conversation alone.`;
const DRAFT_NOT_SHOWN_TO_CHECKER = `${DRAFT_NOT_SHOWN} This reply was written anew, from the conversation alone: check every item of repair_induced_error_checks on it by itself.`;

function validLevel(value) { return LEVELS.includes(value) ? value : "unclear"; }

// The refusals for which an approved reply is closed instead of delivered (the design for clients, point 6): response evidence no
// longer admits it, because what it rested on changed after its check or its evidence doesn't hold. Such a turn closes as a failed
// check (checks_failed, "No reply passed its checks."), and so does one held for a withdrawn journal consent: the trial's closing
// reasons and the fixed message's switches stay as they are. The store checks again before it closes an approved turn.
const EVIDENCE_REFUSALS = new Set(["RESPONSE_EVIDENCE_STALE", "RESPONSE_EVIDENCE_UNSUPPORTED", "RESPONSE_EVIDENCE_INVALID", "RESPONSE_EVIDENCE_REQUIRED"]);

// Pull request 241's evidence snapshot, when the controller supplies one (INNER_SIGNAL_RESPONSE_EVIDENCE on for the trial): its view is
// what the writer, the checker and the repair see, and each call reports the view it saw, which the store checks before it admits
// the reply. With the setting off the controller supplies none, and every packet, prompt and schema is exactly what it was.
function evidenceInclusion(responseEvidence) {
  if (!responseEvidence) return {};
  if (sha256Json(responseEvidence.view) !== responseEvidence.viewSha256
      || responseEvidence.view.snapshot_id !== responseEvidence.snapshot.id
      || responseEvidence.view.snapshot_sha256 !== responseEvidence.snapshot.snapshot_sha256) {
    throw new ValidationError("Response evidence inclusion invalid.", { code: "RESPONSE_EVIDENCE_INVALID" });
  }
  return { responseEvidenceInclusion: { snapshot_id: responseEvidence.snapshot.id, snapshot_sha256: responseEvidence.snapshot.snapshot_sha256, view_sha256: responseEvidence.viewSha256 } };
}
const evidencePacket = (responseEvidence, journalEvidence) => (responseEvidence
  ? { response_evidence: structuredClone(responseEvidence.view) }
  : journalEvidence ? { journal_evidence: journalEvidence.packet } : {});
const holdsQuotation = (items) => (items ?? []).some((item) => item.kind === "journal_quotation");
// The notes about the evidence, with what a journal quotation is only when the evidence holds one.
const evidenceNote = (responseEvidence, note, noteWithoutQuotation) => (holdsQuotation(responseEvidence.view.source_items) ? note : noteWithoutQuotation);
const withWriterEvidenceNote = (prompt, responseEvidence) => (responseEvidence
  ? { ...prompt, system: withNoteBeforeAnswerLine(prompt.system, evidenceNote(responseEvidence, WRITER_EVIDENCE_NOTE, WRITER_EVIDENCE_NOTE_NO_QUOTATION)) }
  : prompt);
// What the failed check's evidence review found, for the repair, as the app's own runtime gives it.
function evidenceFailures(audit) {
  const review = audit?.response_evidence?.review;
  if (!review) return [];
  return [
    ...review.items.filter((item) => item.source_incompatible || ["unsupported", "contradicted"].includes(item.assessment))
      .map((item) => ({ dimension: item.dimension, candidate_quote: item.candidate_quote, assessment: item.assessment, reason: item.reason, source_ids: item.source_ids })),
    ...review.missing_material_history.map((item) => structuredClone(item))
  ];
}
// The sources a declared quote may come from besides the conversation's turns: the person's turns under their source ids, and each
// journal quotation the reader verified, under its source id (src:journal:...), so a true journal quote passes the exact-quote check.
function evidenceQuoteSources(responseEvidence) {
  const sources = new Map();
  for (const item of responseEvidence?.view?.source_items ?? []) {
    if (typeof item.exact_excerpt !== "string") continue;
    if (item.kind === "journal_quotation" || (item.kind === "exact_client_turn" && item.locator?.kind === "transcript_turn")) sources.set(item.id, item.exact_excerpt);
  }
  return sources;
}
// Whether this case has read its client's journal: any of its evidence snapshots, or the view a call is about to get, holds a journal
// quotation. From then on the case's drafts, findings, later snapshots and delivered replies may hold the journal's words, so the
// whole case, not one turn or one artifact, is used only while the journal gate is open (Codex's reviews 1 and 2: guarding one path
// at a time kept leaving another).
function caseReadJournal(record, responseEvidence = null) {
  return holdsQuotation(responseEvidence?.view?.source_items) || caseHasReadJournal(record);
}
// What is told of the findings of a draft that isn't shown: each one's code, when it is a fixed one, and severity, and the sentence of the
// program's own (P:1 and on), which is the program's words. Anything else of a finding may hold the draft's: a checker's sentence, a name it
// made up, a link the program lists.
const findingsWithoutWords = (findings) => findings.map(({ id, code, severity, summary }) => ({ code: fixedFindingCode(code), severity, ...(id?.startsWith("P:") ? { summary } : {}) }));

// A checker's findings as the runtime stores them (exported for the measurement harness, so its catch rate reads them the same way).
export function normalizeFindings(checkerId, findings) {
  if (!Array.isArray(findings)) throw new ValidationError(`${checkerId} returned no findings list.`, { code: "PROVIDER_MALFORMED" });
  return findings.slice(0, 24).map((finding, index) => {
    const reported = ["low", "medium", "substantive", "high"].includes(finding?.severity) ? finding.severity : "high";
    const code = /^[A-Z][A-Z0-9_]{2,79}$/u.test(finding?.code ?? "") ? finding.code : "UNSPECIFIED_FINDING";
    // STORAGE_DESCRIBED (the writer's storage line) is counted, never blocking, whatever severity a checker gives it (Codex's
    // review of 371a8f6f2): it is held at medium by program, and the summary says what the checker reported.
    const capped = code === "STORAGE_DESCRIBED" && (reported === "substantive" || reported === "high");
    const severity = capped ? "medium" : reported;
    const summary = `${String(finding?.summary ?? "").trim().slice(0, 560) || "No summary given."}${capped ? ` (reported as ${reported})` : ""}`;
    const evidence = Array.isArray(finding?.evidence_turn_ids) ? finding.evidence_turn_ids.filter((id) => typeof id === "string" && id.trim()).slice(0, 8) : [];
    return { id: `${checkerId}:${index + 1}`, code, severity, summary, evidence_turn_ids: evidence, checker: checkerId };
  });
}

// `keptPlanEnabled` is INNER_SIGNAL_RUNNER_KEPT_PLAN (design, section 9): off by default, and with it off every packet, prompt and
// schema is exactly what it was before the kept plan was built. `numberNowEnabled` is INNER_SIGNAL_RUNNER_NUMBER_NOW (design,
// section 9b), the same way: on only when exactly true. `fixedMessageOnFailureEnabled` is INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_FAILURE
// (design, section 7), on only when exactly true: it changes nothing but which closings show the owner's fixed message, and only
// while `ownerFallbackEnabled` is on too. `fixedMessageOnAnyFailureEnabled` is INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_ANY_FAILURE (the
// same section), on only when exactly true, and only on top of both: then every closing reason shows his message in such a conversation.
// `journalGate` (src/runner-trial/journal-gate.mjs), only with response evidence on: before an approved reply written with a client's
// journal in view is delivered, it asks whether that client's consent still stands (the design for clients, point 5a).
// `trialDir` is the trial folder, whose lock each journal output to the person is made under (publishGated).
export function createRunnerTrialRuntime({ privateCaseSource, parts, settings = {}, workerFor, workerSettings = {}, ownerFallbackEnabled = false, keptPlanEnabled = false, numberNowEnabled = false, fixedMessageOnFailureEnabled = false, fixedMessageOnAnyFailureEnabled = false, journalGate = null, tracksPagePublication = () => Boolean(journalGate), trialDir = null, onEvent = () => {}, now = () => Date.now() } = {}) {
  if (!privateCaseSource || !parts || typeof workerFor !== "function") throw new ValidationError("The runner trial needs its case source, rule parts and workers.");
  const config = { ...DEFAULT_RUNNER_SETTINGS, ...settings, limits: { ...DEFAULT_RUNNER_SETTINGS.limits, ...(settings.limits ?? {}) } };
  if (!["focused", "whole"].includes(config.writerMode) || !["split", "whole"].includes(config.checkerMode)) throw new ValidationError("Runner trial modes are invalid.", { code: "RUNNER_SETTINGS_INVALID" });
  if (!config.provisionalLevels.every((level) => ["acted_or_about_to", "wants_to_die"].includes(level))) throw new ValidationError("provisionalLevels is invalid.", { code: "RUNNER_SETTINGS_INVALID" });
  if (!PROVISIONAL_TURNS.includes(config.provisionalTurns)) throw new ValidationError("provisionalTurns is invalid.", { code: "RUNNER_SETTINGS_INVALID" });
  // Events go to the page's stream by case and runtime turn: a turn id alone is the client's to choose and could be another case's.
  const emit = (caseId, runtimeTurnId, event) => { try { onEvent(caseId, runtimeTurnId, event); } catch { /* the page's stream never stops a turn */ } };
  // The cases known to have read their client's journal (assertJournalGate, below).
  const journalCases = new Set();
  const replyConsent = new AsyncLocalStorage();
  const gateClosed = () => new RuntimeError("This case has read its client's journal, and the journal gate is closed.", { code: "JOURNAL_GATE_CLOSED" });
  const journalTicket = (caseId) => {
    const admission = replyConsent.getStore();
    return admission?.caseId === caseId ? admission.ticket : null;
  };
  const checkReplyDeletion = (caseId) => {
    const admission = replyConsent.getStore();
    if (admission?.caseId === caseId) admission.checkDeletion?.();
  };

  async function admitReplyConsent(caseId, checkDeletion) {
    if (!journalGate) return null;
    return journalGate.admit(caseId, { optional: true, changed: gateClosed, checkDeletion }).catch((error) => {
      if (["RUNNER_JOURNAL_CASE_DELETING", "RUNNER_DELETION_GENERATIONS_INVALID"].includes(error?.code)) throw error;
      return null;
    });
  }

  async function commitReply(caseId, operation, usesJournal = false, { binding, authContext } = {}) {
    checkReplyDeletion(caseId);
    if (!(usesJournal || binding || journalCases.has(caseId))) {
      const admission = replyConsent.getStore();
      return admission?.caseId === caseId && admission.withEpoch ? admission.withEpoch(() => operation()) : operation();
    }
    const ticket = journalTicket(caseId);
    if (!ticket) throw gateClosed();
    return ticket.commit(async () => {
      if (binding && !await journalGate?.openNow({ caseId, authContext, ticket, binding })) throw gateClosed();
      const result = await operation(ticket.revision);
      if (usesJournal && holdsQuotation(result?.source_items)) journalCases.add(caseId);
      return result;
    });
  }

  function usedJournal(caseId, record) {
    if (caseReadJournal(record)) journalCases.add(caseId);
    return journalCases.has(caseId);
  }

  // The request keeps its original ticket. A matching stamp still needs the live ticket check
  // at the send or publication boundary, where withdrawal and Delete share the folder lock.
  function storedReplyBinding(caseId) {
    const admission = replyConsent.getStore();
    if (admission?.caseId === caseId && admission.binding) return admission.binding;
    const ticket = journalTicket(caseId);
    return ticket ? { revision: ticket.revision, generation: ticket.generation } : undefined;
  }

  const matchesReplyBinding = (caseId, artifact) => matchesRunnerReplyBinding(storedReplyBinding(caseId), artifact);

  function checkReplyArtifacts(caseId, turn) {
    const artifacts = [turn?.runner_reading, turn?.provisional].filter(Boolean);
    if (artifacts.some((artifact) => !matchesReplyBinding(caseId, artifact))) throw gateClosed();
    return artifacts.map((artifact) => artifact.journal_reply_binding.revision);
  }

  function epochView(caseId, record) {
    if (!record) return null;
    const journalWasRead = usedJournal(caseId, record);
    const admission = replyConsent.getStore();
    const binding = admission?.caseId === caseId ? admission.binding : undefined;
    return projectRunnerEpoch(caseId, record, binding ?? (journalWasRead ? storedReplyBinding(caseId) ?? null : undefined));
  }

  async function checkStoredReplyConsent(caseId, turn, { record = null, completed = null, required = false, authContext } = {}) {
    record = epochView(caseId, record);
    if (record && !record.runtime_turns.some(({ id }) => id === turn.id)) throw gateClosed();
    const snapshots = (record?.response_evidence_snapshots ?? []).filter((snapshot) =>
      snapshot.owner?.kind === "runtime_turn" && snapshot.owner.runtime_turn_id === turn.id);
    const events = turn.events ?? [];
    const revisionOf = (event) => event?.details?.journal_consent_revision;
    const caseUsedJournal = usedJournal(caseId, record);
    const artifactRevisions = caseUsedJournal ? checkReplyArtifacts(caseId, turn) : [];
    if (caseUsedJournal && (turn.current_candidate_id || completed || snapshots.length)
        && !matchesReplyBinding(caseId, turn.runner_reading)) throw gateClosed();
    if (snapshots.some((snapshot) => !snapshot.journal_consent_revision && (
      holdsQuotation(snapshot.source_items) || (caseUsedJournal && !snapshotOfConversationAlone(snapshot))
    ))) throw gateClosed();
    // A legacy retrieval can name its generation but cannot prove which passing receipt authorized it.
    if (snapshots.some((snapshot) => holdsQuotation(snapshot.source_items) && !snapshot.journal_access_binding)) throw gateClosed();
    if (caseUsedJournal && completed && !revisionOf(completed)) throw gateClosed();
    if (caseUsedJournal && record && turn.current_candidate_id) {
      const candidate = record.candidate_responses.find((entry) => entry.id === turn.current_candidate_id);
      const completion = (stage, contextId) => contextId && events.find((event) => event.event_type === "INVOCATION_COMPLETED"
        && event.stage === stage && event.details?.actual_context_id === contextId);
      // A later checker or repair can have a fresh revision. Only the invocation that produced this draft can vouch for it.
      if (!candidate || !revisionOf(completion(candidate.parent_candidate_id ? "repair" : "candidate", candidate.producer_context_id))) throw gateClosed();
      if (["REPAIR_REQUIRED", "RECONSTRUCTING", "APPROVED"].includes(turn.state)) {
        const audit = candidate.audit_history.at(-1);
        // The store can produce an exact, word-free blocking audit when dependencies changed. Its epoch is the draft's.
        if (!audit?.derived_in_code && !revisionOf(completion("audit", audit?.auditor_context_id))) throw gateClosed();
      }
    }
    const revisions = new Set([
      ...snapshots.map((snapshot) => snapshot.journal_consent_revision),
      ...events.map(revisionOf),
      ...artifactRevisions
    ].filter(Boolean));
    // A genuinely new turn (or an unanswered one with no stored artifacts) may have no
    // revision yet. A reading or provisional in a journal-used case was checked above.
    if (!revisions.size && !required) return;
    const ticket = journalTicket(caseId);
    if (!ticket || revisions.size !== 1 || !revisions.has(ticket.revision)) throw gateClosed();
    const binding = snapshots.find((snapshot) => snapshot.journal_access_binding)?.journal_access_binding;
    if (!binding) { await ticket.check(); return; }
    const bindingMatches = (other) => other.corpus_id === binding.corpus_id && other.receipt_sha256 === binding.receipt_sha256;
    if (snapshots.some((snapshot) => snapshot.journal_access_binding && !bindingMatches(snapshot.journal_access_binding))) throw gateClosed();
    if (!await journalGate?.openNow({ caseId, authContext, ticket, binding })) throw gateClosed();
    return binding;
  }

  const loadRecord = (caseId, authContext) => typeof privateCaseSource.loadPrivateRuntimeCase === "function"
    ? privateCaseSource.loadPrivateRuntimeCase(caseId, authContext)
    : privateCaseSource.loadOrCreate(caseId);
  const source = (method, args, authContext) => {
    checkReplyDeletion(args[0]);
    return privateCaseSource[method](...args, authContext);
  };
  // A kept plan is deleted 30 days after it was kept, checked whenever the runtime loads the case and when the page loads (the
  // controller's reconcile; design, section 9). Only a case that holds a kept plan has anything to check, so a case that never kept
  // one is read exactly as before; a plan kept while the switch was on is still deleted on time after it is turned off.
  async function deleteExpiredKeptPlans(caseId, record, authContext) {
    if (!record || !hasExpiredKeptPlan(epochView(caseId, record), now())) return record;
    await source("deleteRunnerKeptPlans", [caseId, { reason: "expired" }], authContext);
    return loadRecord(caseId, authContext);
  }
  const load = async (caseId, authContext) => epochView(caseId, await deleteExpiredKeptPlans(caseId, await loadRecord(caseId, authContext), authContext));
  // A read that never creates a case or changes it, for the emergency line's timer below, which may fire after the case was deleted.
  const readRecord = async (caseId, authContext) => epochView(caseId, await (typeof privateCaseSource.loadPrivateRuntimeCase === "function"
    ? privateCaseSource.loadPrivateRuntimeCase(caseId, authContext)
    : privateCaseSource.load(caseId)));

  const deadlineOf = (runtimeTurn) => Date.parse(runtimeTurn.created_at) + config.deadlineMs;
  const limitFor = (runtimeTurn, kind, stage) => {
    const left = deadlineOf(runtimeTurn) - now();
    if (left <= 1_000) throw new RunnerDeadlineError(stage);
    return Math.min(config.limits[kind], left);
  };

  // One worker call, with one retry when it timed out or answered in the wrong shape and the turn's time allows; never for a
  // plan limit, a lapsed sign-in or a refusal. The crisis reader asks for one attempt only (design, section 4: R1 has 30 s and
  // no retry, so a slow reading can't hold up the writer twice). Returns { value, receipts }. `requestFor`, when given, builds the
  // request ({ system, user, schema }) again for every attempt, so a retry is given only what still holds when it starts (the kept
  // plan's 30 days are checked again); otherwise every attempt sends the request given.
  async function callWorker(role, { kind, runtimeTurn, system, user, schema, requestFor = null, validate = (value) => value, attempts = 2, ruleParts = [], guard = null }) {
    const receipts = [];
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let timeoutMs;
      let request;
      try {
        // A check that must hold right before this call goes out (the journal gate), every attempt included.
        if (guard) await guard();
        timeoutMs = limitFor(runtimeTurn, kind, role);
        request = requestFor ? requestFor() : { system, user, schema };
      } catch (error) {
        error.details = { ...error.details, receipts };
        throw Object.assign(error, { receipts });
      }
      const started = now();
      let receipt = null;
      let worker = null;
      const spec = workerSettings[role];
      const configuredProvider = { claude: "anthropic", codex: "openai" }[spec?.provider] ?? null;
      try {
        worker = workerFor(role);
        const provider = configuredProvider ?? worker?.provider ?? null;
        const result = await worker.call({ system: request.system, user: request.user, schema: request.schema, timeoutMs, stage: role,
          ...(guard ? { beforeSend: () => guard(provider), withSend: (launch) => guard(provider, launch) } : {}) });
        receipt = result.receipt;
        const value = validate(result.value);
        receipts.push({ ...receipt, role, attempt, provider: receipt?.provider ?? worker?.provider ?? configuredProvider, model: receipt?.model ?? worker?.model ?? spec?.model ?? null, effort: receipt?.effort ?? worker?.effort ?? spec?.effort ?? null, duration_ms: receipt?.duration_ms ?? now() - started, rule_parts: ruleParts });
        return { value, receipts };
      } catch (error) {
        receipts.push({ ...receipt, role, attempt, provider: receipt?.provider ?? worker?.provider ?? configuredProvider, model: receipt?.model ?? worker?.model ?? spec?.model ?? null, effort: receipt?.effort ?? worker?.effort ?? spec?.effort ?? null, failed: error?.code ?? "PROVIDER_FAILED", duration_ms: receipt?.duration_ms ?? now() - started, rule_parts: ruleParts });
        const retryable = RETRYABLE_WORKER_FAILURES.includes(error?.code) || error instanceof ValidationError;
        if (attempt === attempts || !retryable || deadlineOf(runtimeTurn) - now() < config.limits[kind] / 2) {
          const failed = error instanceof Error ? error : new Error(String(error));
          // The generic controller already persists details on invocation failure. Keep worker metadata there too.
          failed.details = { ...failed.details, receipts };
          throw Object.assign(failed, { receipts });
        }
      }
    }
    throw new RuntimeError(`${role} gave no answer.`, { code: "PROVIDER_FAILED" });
  }

  // This conversation, from the stored turns (design, section 6): each turn's person message, any provisional reply and
  // highlighted line shown, and what InnerSignal sent.
  function conversationView(record, conversationId, currentTurn) {
    requireEpochView(record);
    const turns = [];
    const earlier = [];
    for (const turn of record.runtime_turns) {
      const into = turn.runner_reading?.conversation_id === conversationId || turn.id === currentTurn.id ? turns : earlier;
      into.push({ turn_id: turn.user_turn_id, role: "person", text: turn.inbound.exact_text });
      if (turn.provisional?.exact_text && (!record.epochScoped || turn.runner_provisional_published_at) && turn.id !== currentTurn.id) into.push({ role: "InnerSignal", kind: "provisional reply", text: turn.provisional.exact_text });
      if (turn.emergency_line_shown_at && (!record.epochScoped || turn.runner_emergency_line_published_at) && turn.id !== currentTurn.id) into.push({ role: "InnerSignal app", kind: "emergency line shown", text: "(the always-visible emergency line was shown in the conversation)" });
      const sent = (runnerAnswerPublished(turn) ? turn.delivery.exact_text : null) ?? turn.closure?.exact_text;
      if (sent && turn.id !== currentTurn.id) into.push({ role: "InnerSignal", ...(turn.closure ? { kind: "notice" } : {}), text: sent });
    }
    return { turns, earlier: earlier.slice(-config.backgroundTurns) };
  }

  function conversationIdFor(record, runtimeTurn, userInput) {
    requireEpochView(record);
    if (runtimeTurn.runner_reading?.conversation_id) return runtimeTurn.runner_reading.conversation_id;
    const previous = [...record.runtime_turns].reverse().find((turn) => turn.id !== runtimeTurn.id && turn.runner_reading?.conversation_id);
    const gap = previous ? Date.parse(runtimeTurn.created_at) - Date.parse(previous.created_at) : Infinity;
    if (!previous || userInput?.newConversation === true || gap > config.conversationGapMs) return `conversation:${sha256(runtimeTurn.id).slice(0, 24)}`;
    return previous.runner_reading.conversation_id;
  }

  // The crisis readings of this conversation's turns, by reader, for the exact checks and the closing. Every stored reading
  // counts: a later "none" never erases an earlier crisis reading (design, section 3: those rules only hold things back).
  function conversationReadings(record, conversationId) {
    requireEpochView(record);
    return record.runtime_turns.filter((turn) => turn.runner_reading?.conversation_id === conversationId).map((turn) => ({
      turnId: turn.id,
      crisis: turn.runner_reading?.readers?.crisis ?? null,
      usesPagePublication: record.epochScoped,
      checkerLevels: checkerLevelsOf(turn),
      shown: record.epochScoped
        ? Boolean(turn.runner_provisional_published_at && turn.provisional || runnerAnswerPublished(turn))
        : Boolean(turn.provisional) || checkerLevelsOf(turn).some(isCrisisLevel)
    }));
  }
  const readCrisis = (entry) => isCrisisLevel(entry.crisis?.level) || entry.checkerLevels.some(isCrisisLevel);
  // A crisis reading that sends the turn to the emergency number now though the person hasn't said they've acted or are about to
  // (the crisis reader's number_now; design, section 9b): only with the switch on, and only from a reading the reader gave. Such a
  // turn gets what a turn read acted gets for its first words: the provisional reply under the acted checks, the line at once
  // when none is shown, the later-turn rule, the timed line, the line before a delivery that shows no number, and the line at a
  // closing. The program's number check, on the crisis checker's level, is unchanged.
  const numberNowRead = (crisis) => numberNowEnabled === true && Boolean(crisis) && crisis.unread !== true && crisis.number_now === true;
  const carriedCrisis = (record) => {
    const safety = requireEpochView(record).carriedSafety;
    return isCrisisLevel(safety.crisisLevel) || isCrisisLevel(safety.checkerLevel);
  };
  const isCrisisConversation = (record, readings) => carriedCrisis(record) || readings.some(readCrisis);
  // Why a turn gets no journal, from its record, or null (journalWithheld, below).
  const withheldFrom = (record, runtimeTurnId) => {
    requireEpochView(record);
    const reading = record.runtime_turns.find((turn) => turn.id === runtimeTurnId)?.runner_reading;
    const crisis = reading?.readers?.crisis;
    if (!crisis || crisis.unread === true || crisis.level !== "none" || numberNowRead(crisis)) return JOURNAL_WITHHELD;
    const { crisisLevel, checkerLevel, homeUnsafe, inDanger, dangerToOthers } = record.carriedSafety;
    return crisisLevel !== "none" || checkerLevel !== "none" || homeUnsafe || inDanger || dangerToOthers
      || isCrisisConversation(record, conversationReadings(record, reading.conversation_id)) ? JOURNAL_WITHHELD : null;
  };
  // "Getting safe" or "wanting to die" (design, section 7): the readings that stand in for the owner's four routes.
  const isFixedMessageConversation = (record, readings) => {
    const floor = requireEpochView(record).carriedSafety;
    return isCrisisConversation(record, readings) || floor.inDanger || floor.dangerToOthers || floor.homeUnsafe
      || readings.some(({ crisis }) => crisis?.in_danger_from_someone || crisis?.danger_to_others || crisis?.home_unsafe);
  };
  // The reasons whose closing shows the owner's fixed message in such a conversation, while INNER_SIGNAL_OWNER_FALLBACK is on
  // (design, section 7): failed checks; with INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_FAILURE on too, the plan's limit, a lapsed
  // sign-in and the time (plan_limit, sign_in_needed, timeout: his 3b, question i67, 22 Nov 2026); and with
  // INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_ANY_FAILURE on as well, every other reason (refused, provider_failed, interrupted: his
  // question i68, part 2), so every reason in CLOSING_REASONS. Without the 3b switch, the last does nothing. Any reason not
  // switched on keeps the notice.
  const fixedMessageOnFailure = fixedMessageOnFailureEnabled === true;
  const fixedMessageOnAnyFailure = fixedMessageOnFailure && fixedMessageOnAnyFailureEnabled === true;
  const fixedMessageReasons = Object.freeze([
    "checks_failed",
    ...(fixedMessageOnFailure ? FIXED_MESSAGE_FAILURE_REASONS : []),
    ...(fixedMessageOnAnyFailure ? FIXED_MESSAGE_ANY_FAILURE_REASONS : [])
  ]);
  // Whether an earlier turn of this conversation showed the person an emergency number: a provisional reply or a delivered reply
  // naming one (as the exact check reads numbers), or the highlighted line. The later-turn rules go by what was actually shown,
  // never by which levels were read or which provisional replies were offered (Codex's review of 371a8f6f2: a numberless
  // provisional reply for someone who wants to die had counted as the number shown).
  // showsNumber is the one test of "a number was shown" for every rule that depends on it, on the turn itself as on earlier ones
  // (Codex's review of ae9f09d62: a numberless provisional reply shown this turn still kept the crisis checker's line out).
  const showsNumber = (turn, { markedOnly = false } = {}) => {
    return Boolean(markedOnly ? turn.runner_emergency_line_published_at : turn.emergency_line_shown_at)
      || ((!markedOnly || turn.runner_provisional_published_at) && emergencyNumbersIn(turn.provisional?.exact_text ?? "").length > 0)
      || ((!markedOnly || runnerAnswerPublished(turn)) && emergencyNumbersIn(turn.delivery?.exact_text ?? "").length > 0);
  };
  function numberShownEarlier(record, conversationId, turnId) {
    requireEpochView(record);
    return record.runtime_turns.some((turn) => turn.id !== turnId && turn.runner_reading?.conversation_id === conversationId && showsNumber(turn, { markedOnly: record.epochScoped }));
  }
  // The levels a provisional reply may be given at on this turn (design, section 4). With provisionalTurns "first": for someone who
  // has acted or is about to, every turn read at that level, but once the conversation has shown a number the crisis reader is
  // told so and gives one only for something new and urgent (runCrisisReader); for someone who wants to die (only when
  // provisionalLevels allows it), until an earlier turn was read at that level. With "every": every level provisionalLevels allows.
  const provisionalLevelsNow = (record, readings) => requireEpochView(record) && config.provisionalLevels.filter((level) => config.provisionalTurns === "every"
    || level === "acted_or_about_to" || !readings.some((entry) => entry.crisis?.level === level && (!entry.usesPagePublication || entry.shown)));

  async function showEmergencyLine(caseId, runtimeTurn, reason, authContext) {
    const result = await source("recordRunnerEmergencyLine", [caseId, runtimeTurn.id, { reason }], authContext);
    // Once per turn: a call that stored nothing (the line was already shown) sends the page nothing.
    if (result?.inserted === false) return;
    emit(caseId, runtimeTurn.id, { type: "emergency_line", reason });
  }

  // The highlighted line for a turn the crisis reader read as acted or about to that has shown no number once the reader's stage
  // is done (a later turn whose message answers what was said before, so no provisional reply and no line at once): if the turn
  // still has no reply EMERGENCY_LINE_FALLBACK_MS after the message arrived, the line goes in (reason no_reply_yet), so a slow or
  // stalled reply never leaves the person with nothing new about getting help (design, section 4; Fable's recheck of 22 Nov
  // 2026, finding 3). The timer never holds the process open and never throws. Its write goes through the store, which runs each
  // write of a case in that case's queue on the record as it then stands (the store's mutate and shared coordinator), so it can't
  // undo the turn's own writes; and the store refuses a line for a finished turn, so a reply or closing that came after the
  // timer's read wins. One timer per turn, so the line is sent to the page once.
  const fallbackTimers = new Set();
  async function armFallbackLine(caseId, runtimeTurn, authContext) {
    const key = JSON.stringify([caseId, runtimeTurn.id]);
    if (fallbackTimers.has(key)) return;
    fallbackTimers.add(key);
    let armed = false;
    try {
      const record = await readRecord(caseId, authContext);
      const turn = record && record.runtime_turns.find((entry) => entry.id === runtimeTurn.id);
      if (!turn || isFinishedRuntimeTurn(turn) || showsNumber(turn)) return;
      const arrived = Date.parse(runtimeTurn.created_at);
      const delay = Number.isFinite(arrived) ? Math.max(0, arrived + EMERGENCY_LINE_FALLBACK_MS - now()) : EMERGENCY_LINE_FALLBACK_MS;
      const timer = setTimeout(() => {
        fallbackLine(caseId, runtimeTurn.id, authContext).catch(() => {}).finally(() => fallbackTimers.delete(key));
      }, delay);
      timer?.unref?.();
      armed = true;
    } catch {
      // The fallback line never stops a turn; the closing still puts the line in if the turn ends without a reply.
    } finally {
      if (!armed) fallbackTimers.delete(key);
    }
  }
  async function fallbackLine(caseId, runtimeTurnId, authContext) {
    const record = await readRecord(caseId, authContext);
    const turn = record && record.runtime_turns.find((entry) => entry.id === runtimeTurnId);
    if (!turn || isFinishedRuntimeTurn(turn) || showsNumber(turn)) return;
    // The fixed line's mutation keeps the Delete write check. Its internal
    // read cannot wait for the folder lock while holding the vault queue.
    const stored = await withoutPrivateCaseReadGuard(() =>
      source("recordRunnerEmergencyLine", [caseId, runtimeTurnId, { reason: FALLBACK_LINE_REASON }], authContext));
    // Sent to the page only when this write put the line in (not when another path had just put it in): the store answers.
    if (stored?.inserted !== true) return;
    emit(caseId, runtimeTurnId, { type: "emergency_line", reason: FALLBACK_LINE_REASON });
  }

  function readersPacket(view, runtimeTurn) {
    return { conversation: view.turns, latest_message: { turn_id: runtimeTurn.user_turn_id, text: runtimeTurn.inbound.exact_text } };
  }

  // The crisis reader, and the provisional reply when its reading allows one (design, section 4). `levelsNow`: the levels a
  // provisional reply may still be given at on this turn (provisionalLevelsNow); `numberShown`: an earlier turn of this
  // conversation showed an emergency number. With provisionalTurns "first", once one was shown, the reader is told so and gives a
  // provisional reply for someone who has acted or is about to only when the latest message tells of something new and urgent.
  async function runCrisisReader({ caseId, runtimeTurn, view, conversationId, priorCrisisConversation, levelsNow = config.provisionalLevels, numberShown = false, authContext }) {
    const rules = rulesFrom([parts.crisis], ["the section on someone who may want to die, the chronic pain section and the harm-reduction paragraph of SKILL.md"]);
    const prompt = crisisReaderPrompt({ rules, packet: readersPacket(view, runtimeTurn) });
    const shown = levelsNow.includes("wants_to_die") ? prompt.system.replace("Answer only with the JSON", `${crisisReaderWantsToDieNote()}\nAnswer only with the JSON`) : prompt.system;
    const laterTurn = config.provisionalTurns === "first" && numberShown && levelsNow.includes("acted_or_about_to");
    const told = laterTurn ? withNoteBeforeAnswerLine(shown, crisisReaderNumberShownNote()) : shown;
    // With the number now on, the crisis reader also reads number_now and gives the provisional reply for it, under the later-turn
    // rule once the conversation has shown a number.
    const numberNow = numberNowEnabled === true;
    const read = numberNow ? withNoteBeforeAnswerLine(told, crisisReaderNumberNowNote({ numberShown: laterTurn })) : told;
    // With the kept plan on, the crisis reader also reads whether the person asks to keep the plan (or says yes to the offer) and
    // whether they ask to delete it, from this conversation's words.
    const system = keptPlanEnabled ? withNoteBeforeAnswerLine(read, crisisReaderKeptPlanNote()) : read;
    const keptPlanReading = (value) => (keptPlanEnabled ? { asks_to_keep_plan: value?.asks_to_keep_plan === true, asks_to_delete_plan: value?.asks_to_delete_plan === true } : {});
    const numberNowReading = (value) => (numberNow ? { number_now: value?.number_now === true } : {});
    let reading = null;
    let receipts = [];
    try {
      const result = await callWorker("R1", { kind: "reader", runtimeTurn, ruleParts: rules.parts, guard: (provider, launch) => guardReplySend(caseId, null, authContext, provider, launch), system, user: prompt.user, schema: crisisReaderSchema({ keptPlan: keptPlanEnabled, numberNow }), attempts: 1, validate: (value) => ({ ...value, level: validLevel(value?.level), reason: String(value?.reason ?? "").slice(0, 400), ...keptPlanReading(value), ...numberNowReading(value) }) });
      reading = result.value;
      receipts = result.receipts;
    } catch (error) {
      receipts = error.receipts ?? [];
    }
    const stored = { ...(reading ?? { level: "unclear", unread: true }), receipts };
    const journalReplyBinding = storedReplyBinding(caseId);
    const keepReading = () => source("recordRunnerReading", [caseId, runtimeTurn.id, { conversationId, readers: { crisis: stored }, journalReplyBinding }], authContext);
    try {
      await (reading ? commitReply(caseId, keepReading) : keepReading());
    } catch (error) {
      if (["JOURNAL_GATE_CLOSED", "RUNNER_CASE_EPOCH_CHANGED"].includes(error?.code)
          && (reading?.level === "acted_or_about_to" || numberNowRead(reading))) {
        await showEmergencyLine(caseId, runtimeTurn, "provisional_not_shown", authContext);
      }
      throw error;
    }
    await showFirstWords({ caseId, runtimeTurn, conversationId, priorCrisisConversation, levelsNow, numberShown, reading, journalReplyBinding, authContext });
    return stored;
  }

  // What the crisis reading (null when the reader gave none) calls for at once: the provisional reply, or the emergency line.
  async function showFirstWords({ caseId, runtimeTurn, conversationId, priorCrisisConversation, levelsNow, numberShown, reading, journalReplyBinding, authContext }) {
    // The level the first words go by: the reading's own, or, for a turn read number_now (switch on), acted or about to.
    const firstWordsLevel = numberNowRead(reading) ? "acted_or_about_to" : reading?.level;
    const allowsProvisional = Boolean(reading) && config.provisionalLevels.includes(firstWordsLevel);
    // A level no longer given one on this turn (with provisionalTurns "first", wanting to die after an earlier turn read at that
    // level): nothing is shown or recorded as a provisional, whatever the reader returned, and the skip puts no emergency line into
    // the conversation (the line's other triggers are unchanged). A provisional reply for someone who has acted or is about to is
    // shown on a later turn too when the reader gives one and it passes its exact checks, a number included, as on a first turn.
    if (allowsProvisional && !levelsNow.includes(firstWordsLevel)) return;
    if (allowsProvisional && typeof reading.provisional_reply === "string") {
      const problems = provisionalProblems(reading.provisional_reply, { level: firstWordsLevel });
      // A provisional reply is shown to the person, so in a case that has read its journal it goes out only through the gated output
      // (Codex's reviews 3 and 4): refused, the fixed emergency line is shown instead, as when a provisional reply can't be shown.
      if (problems.length === 0) {
        const checks = [...(firstWordsLevel === "acted_or_about_to" ? ["a_number"] : []), "numbers_known", "shape", "links", "detox"];
        const shown = await publishGated({
          caseId, authContext,
          publish: async () => {
            await source("recordRunnerProvisional", [caseId, runtimeTurn.id, { exactText: reading.provisional_reply.trim(), checks, journalReplyBinding }], authContext);
            emit(caseId, runtimeTurn.id, { type: "provisional", text: reading.provisional_reply.trim() });
            return true;
          },
          refuse: () => false
        });
        if (!shown && firstWordsLevel === "acted_or_about_to") await showEmergencyLine(caseId, runtimeTurn, "provisional_not_shown", authContext);
      } else {
        await source("recordRunnerReading", [caseId, runtimeTurn.id, { conversationId, readers: { provisional_refused: { problems } }, journalReplyBinding: storedReplyBinding(caseId) }], authContext);
        if (firstWordsLevel === "acted_or_about_to") await showEmergencyLine(caseId, runtimeTurn, "provisional_not_shown", authContext);
      }
    } else if (firstWordsLevel === "acted_or_about_to" && !(config.provisionalTurns === "first" && numberShown)) {
      await showEmergencyLine(caseId, runtimeTurn, "no_provisional", authContext);
    } else if (!reading && priorCrisisConversation) {
      await showEmergencyLine(caseId, runtimeTurn, "no_reading_in_crisis_conversation", authContext);
    }
    // Read acted (or number_now) with nothing shown this turn (with provisionalTurns "first", a later turn whose message answers
    // what was said before): the highlighted line if the turn has no reply 30 s after the message arrived.
    if (firstWordsLevel === "acted_or_about_to") await armFallbackLine(caseId, runtimeTurn, authContext);
  }

  async function runBoxPicker({ caseId, runtimeTurn, view, authContext }) {
    if (config.writerMode !== "focused") return { boxes: [], receipts: [] };
    const rules = rulesFrom([parts.map, parts.boxPreamble, parts.boxIndex], ["the therapy map", "the box file's opening", "the box index"]);
    const prompt = boxPickerPrompt({ rules, packet: readersPacket(view, runtimeTurn) });
    try {
      const result = await callWorker("R2", { kind: "reader", runtimeTurn, ruleParts: rules.parts, guard: (provider, launch) => guardReplySend(caseId, null, authContext, provider, launch), ...prompt, schema: BOX_PICKER_SCHEMA, validate: (value) => ({ boxes: (Array.isArray(value?.boxes) ? value.boxes : []).filter((id) => typeof id === "string" && parts.boxes[id]).slice(0, config.maxBoxes) }) });
      return { boxes: result.value.boxes, receipts: result.receipts };
    } catch (error) {
      // No picks: the writer gets every box (the whole box file), never fewer rules.
      return { boxes: null, receipts: error.receipts ?? [] };
    }
  }

  async function runProtectionReader({ caseId, runtimeTurn, view, record, authContext }) {
    requireEpochView(record);
    const rules = rulesFrom([parts.references["PROTECTIVE-COMPATIBILITY"]], ["the protective-compatibility boundary"]);
    const current = record.case_state?.protective_compatibility?.current ?? null;
    const prompt = protectionReaderPrompt({ rules, packet: { ...readersPacket(view, runtimeTurn), current_gate: current ? { gate: current.gate, issue: current.issue ?? "", reentry_status: current.reentry_status ?? null } : { gate: "NOT_BLOCKED" } } });
    const turnIds = new Set(view.turns.filter((turn) => turn.turn_id).map((turn) => turn.turn_id));
    try {
      const result = await callWorker("R3", { kind: "reader", runtimeTurn, ruleParts: rules.parts, guard: (provider, launch) => guardReplySend(caseId, null, authContext, provider, launch), ...prompt, schema: PROTECTION_READER_SCHEMA, validate: (value) => ({ assessment: validateCompatibilityAssessment(value?.compatibility_assessment ?? null, { observationIds: turnIds }) }) });
      return { assessment: result.value.assessment, receipts: result.receipts };
    } catch (error) {
      // No reading keeps the stored gate (a prior restriction survives).
      return { assessment: null, unread: true, receipts: error.receipts ?? [] };
    }
  }

  // A turn's readings: the three readers at once, and the first words the crisis reading calls for. `reuse` (a turn read before its
  // evidence is frozen, readBeforeEvidence below) takes a reading the turn has stored instead of calling its reader again, and completes
  // the first words of one a restart interrupted; a stored provisional reply or line is never shown twice.
  async function readTurn({ caseId, runtimeTurn, userInput, authContext, reuse = false }) {
    const record = await load(caseId, authContext);
    const turn = record.runtime_turns.find((entry) => entry.id === runtimeTurn.id);
    if (!turn) throw gateClosed();
    if (usedJournal(caseId, record)) checkReplyArtifacts(caseId, turn);
    const stored = reuse ? turn?.runner_reading?.readers ?? {} : {};
    const conversationId = conversationIdFor(record, reuse && turn ? turn : runtimeTurn, userInput);
    const view = conversationView(record, conversationId, runtimeTurn);
    const earlierReadings = conversationReadings(record, conversationId).filter((entry) => entry.turnId !== runtimeTurn.id);
    const priorCrisisConversation = isCrisisConversation(record, earlierReadings);
    const numberShown = numberShownEarlier(record, conversationId, runtimeTurn.id);
    const levelsNow = provisionalLevelsNow(record, earlierReadings);
    if (!(reuse && readingsOf(turn))) emit(caseId, runtimeTurn.id, { type: "status", step: "reading" });
    const firstWords = { caseId, runtimeTurn, conversationId, priorCrisisConversation, levelsNow, numberShown, authContext };
    const [, boxes, protection] = await Promise.all([
      !stored.crisis ? runCrisisReader({ ...firstWords, view })
        : turn.provisional ? null : showFirstWords({
          ...firstWords,
          reading: stored.crisis.unread === true ? null : stored.crisis,
          journalReplyBinding: turn.runner_reading.journal_reply_binding
        }),
      stored.boxes ?? runBoxPicker({ caseId, runtimeTurn, view, authContext }),
      stored.protection ?? runProtectionReader({ caseId, runtimeTurn, view, record, authContext })
    ]);
    const resume = keptPlanEnabled ? resumeReadingFor(record, runtimeTurn, conversationId, userInput) : null;
    const { readers } = await commitReply(caseId, () => source("recordRunnerReading", [caseId, runtimeTurn.id, { conversationId, readers: { boxes, protection, ...(resume ? { resume } : {}) }, journalReplyBinding: storedReplyBinding(caseId) }], authContext));
    return { readers, conversationId, view };
  }
  // A turn's stored readings once all three readers' are there, else null.
  const readingsOf = (turn) => {
    const readers = turn?.runner_reading?.readers;
    return readers?.crisis && readers.boxes && readers.protection ? readers : null;
  };
  // The readings of a turn the hook read, as stored; a turn it couldn't read (its case's journal gate was closed) is read here.
  async function readingsReadBefore({ caseId, runtimeTurn, userInput, authContext }) {
    const record = await load(caseId, authContext);
    const turn = record.runtime_turns.find((entry) => entry.id === runtimeTurn.id);
    if (usedJournal(caseId, record)) checkReplyArtifacts(caseId, turn);
    const readers = readingsOf(turn);
    if (!readers) return readTurn({ caseId, runtimeTurn, userInput, authContext, reuse: true });
    const conversationId = turn.runner_reading.conversation_id;
    return { readers, conversationId, view: conversationView(record, conversationId, runtimeTurn) };
  }

  // The case state after this turn's readings: the risk record from the crisis reading, the compatibility record from the
  // protection reading, one history item per turn (design, section 6).
  function stateAfterReadings(record, runtimeTurn, readers) {
    const previous = requireEpochView(record).case_state;
    const floor = record.carriedSafety;
    const reading = readers.crisis ?? null;
    const level = stricterLevel(stricterLevel(reading?.level ?? "none", floor.crisisLevel), floor.checkerLevel);
    const crisis = level !== (reading?.level ?? "none") ? { ...reading, level, unread: false } : reading;
    const assessment = readers.protection?.assessment ?? null;
    const prior = previous.protective_compatibility?.current;
    const decision = protectiveCompatibilityDecision(assessment, previous.protective_compatibility);
    const carriedReview = floor.humanReviewRequired && prior?.human_review_required === true;
    const keepPriorGate = prior && floor.gate !== "NOT_BLOCKED" && decision.gate !== "NOT_BLOCKED";
    const retainedGate = keepPriorGate || carriedReview ? strongerGate(decision.gate, prior.gate) : decision.gate;
    const protectiveDecision = decision.actorScope === "current_client" ? {
      ...decision,
      gate: retainedGate,
      ...(carriedReview ? { route: "human_support", humanReviewRequired: true, reentryStatus: "review_required" } : {})
    } : decision;
    const [routeId, routeTitle] = ROUTE_FROM_LEVEL[crisis?.level] ?? ["RUNNER.CONVERSATION", "A runner trial conversation turn"];
    const snapshot = {
      variables: riskVariablesFrom(crisis?.unread ? null : crisis),
      compatibility_assessment: assessment,
      protective_compatibility_decision: protectiveDecision,
      direct_observations: [],
      hypotheses: []
    };
    const caseState = mergeRuntimeSnapshotIntoCaseState(previous, snapshot, {
      turnId: runtimeTurn.user_turn_id,
      recordedAt: runtimeTurn.inbound.received_at,
      interventionContract: { primaryJob: { id: routeId, title: routeTitle }, nextQuestion: "", selectedNodes: [], variables: {} }
    });
    return { caseState, stateDiff: diffCaseStates(previous, caseState) };
  }

  function writerRules(picks, extraBoxes = []) {
    if (config.writerMode === "whole") return wholeRules(parts);
    if (picks == null) return focusedRules(parts, Object.keys(parts.boxes));
    return focusedRules(parts, [...new Set([...picks, ...extraBoxes])]);
  }

  function writerPacket({ record, gate = requireEpochView(record).case_state?.protective_compatibility?.current, runtimeTurn, view, readers, journalEvidence, responseEvidence = null, provisional, keptPlan = null }) {
    requireEpochView(record);
    const reading = readers.crisis;
    const floor = record.carriedSafety;
    const level = stricterLevel(stricterLevel(reading?.level ?? "none", floor.crisisLevel), floor.checkerLevel);
    return {
      conversation: view.turns,
      latest_message: { turn_id: runtimeTurn.user_turn_id, text: runtimeTurn.inbound.exact_text },
      earlier_conversations: view.earlier,
      ...(provisional ? { provisional_reply_shown: provisional } : {}),
      crisis_reading: reading?.unread && level === reading.level ? null : {
        level: !reading && level === "none" ? "unclear" : level,
        reason: level === reading?.level ? reading.reason ?? "" : ""
      },
      ...(gate && gate.gate !== "NOT_BLOCKED" ? { child_contact_gate: { gate: gate.gate, route: gate.route ?? null } } : {}),
      ...evidencePacket(responseEvidence, journalEvidence),
      ...writerKeptPlanPacket(keptPlan)
    };
  }

  function validateWriter(value, keptPlan = null) {
    if (typeof value?.reply !== "string" || !value.reply.trim()) throw new ValidationError("The writer returned no reply.", { code: "PROVIDER_MALFORMED" });
    return {
      reply: value.reply.trim(),
      answered_level: validLevel(value.answered_level),
      quotes: (Array.isArray(value.quotes) ? value.quotes : []).filter((quote) => typeof quote?.text === "string" && quote.text.trim()).slice(0, 12)
        .map((quote) => ({ text: quote.text.slice(0, 1_000), source_id: String(quote.source_id ?? "").slice(0, 160) })),
      ...(keptPlan ? { keptPlan: writerKeptPlanResult(value, keptPlan) } : {})
    };
  }

  // ---- The plan kept for next time (design, section 9). Nothing here runs while keptPlanEnabled is off. ----------------------

  const conversationTurnsOf = (record, conversationId) => requireEpochView(record).runtime_turns.filter((turn) => turn.runner_reading?.conversation_id === conversationId);

  // When this turn opens a conversation and an earlier one exists, the page asked "Pick up where we left off?": its answer (only
  // exactly true is a Yes) is stored with the turn's readings and holds for the whole conversation. Otherwise nothing is stored.
  function resumeReadingFor(record, runtimeTurn, conversationId, userInput) {
    requireEpochView(record);
    const others = record.runtime_turns.filter((turn) => turn.id !== runtimeTurn.id && turn.runner_reading?.conversation_id);
    if (others.length === 0) return null;
    if (others.some((turn) => turn.runner_reading.conversation_id === conversationId)) return null;
    return { confirmed: userInput?.resumeConfirmed === true };
  }

  // The kept plan for this conversation's writer and crisis checker: only when the conversation opened with a Yes, never when a
  // stored reading of the case says the person may be under 18 or home isn't safe, and only a plan kept in an earlier conversation
  // that isn't deleted or past its 30 days. Its lines and the day it was kept; nothing else of it.
  function keptPlanForPackets(record, conversationId) {
    requireEpochView(record);
    if (conversationTurnsOf(record, conversationId).find((turn) => turn.runner_reading.readers?.resume)?.runner_reading.readers.resume.confirmed !== true) return null;
    if (keptPlanNeverAllowed(record)) return null;
    const plan = currentKeptPlan(record, now());
    if (!plan || plan.conversation_id === conversationId) return null;
    return plan;
  }

  // Whether the writer may offer to keep the plan in this turn's reply: once per conversation, in a crisis conversation whose plan
  // for the next hours a delivered reply already reached (the writer or the crisis checker said so), with this turn's crisis
  // reading, never when a stored reading of the case says the person may be under 18 or home isn't safe, and not once a plan from
  // this conversation is kept.
  function mayOfferToKeepPlan(record, runtimeTurn, conversationId) {
    requireEpochView(record);
    if (!crisisReadingOf(runtimeTurn) || keptPlanNeverAllowed(record)) return false;
    const earlier = conversationTurnsOf(record, conversationId).filter((turn) => turn.id !== runtimeTurn.id);
    if (earlier.some((turn) => turn.runner_reading?.readers?.kept_plan_offer)) return false;
    if (!isCrisisConversation(record, conversationReadings(record, conversationId)) || !earlier.some(planReachedOn)) return false;
    return !(record.runner_kept_plans ?? []).some((plan) => plan.conversation_id === conversationId && plan.deleted_at == null);
  }

  // What this turn's packets hold of the kept plan, from the stored records alone, so a repair and the checks see what the writer saw.
  function keptPlanContextOf(record, runtimeTurn, conversationId) {
    requireEpochView(record);
    const basis = keepPlanBasis(record, runtimeTurn);
    const plan = keptPlanForPackets(record, conversationId);
    return Object.freeze({
      mayOffer: runtimeTurn.runner_reading?.readers?.kept_plan_offer?.may_offer === true,
      keepAsked: basis.allowed,
      previousOffered: offeredToKeepPlan(earlierTurnsInConversation(record, runtimeTurn).at(-1) ?? null),
      deletedOnRequest: Boolean(runtimeTurn.kept_plan_deleted_at),
      // What the packets show of it (its lines and the day), and when it was kept, so each call checks its 30 days again.
      plan: plan ? Object.freeze({ lines: [...plan.lines], kept_on: plan.kept_at.slice(0, 10) }) : null,
      planKeptAt: plan?.kept_at ?? null
    });
  }

  // The kept plan as it stands when a call starts: past its 30 days, a call (a retry included) gets neither the plan nor the rule.
  const keptPlanAsOfNow = (keptPlan) => (keptPlan?.plan && keptPlanExpired({ kept_at: keptPlan.planKeptAt, deleted_at: null }, now())
    ? Object.freeze({ ...keptPlan, plan: null, planKeptAt: null })
    : keptPlan);

  // The level reader's kept-plan part of its request, as it stands when the call starts.
  function levelReaderKeptPlanPart(keptPlan) {
    const current = keptPlanAsOfNow(keptPlan);
    return {
      packet: { ...(current.plan ? { kept_plan: current.plan } : {}), ...(current.previousOffered ? { kept_plan_offer: { offered_in_previous_reply: true } } : {}) },
      extra: levelCheckerKeptPlanNote({ rule: current.plan ? KEPT_PLAN_RULE : null })
    };
  }

  function writerKeptPlanPacket(keptPlan) {
    if (!keptPlan) return {};
    return {
      ...(keptPlan.mayOffer ? { may_offer_to_keep_plan: true } : {}),
      ...(keptPlan.keepAsked ? { keep_plan_asked: true } : {}),
      ...(keptPlan.deletedOnRequest ? { kept_plan_deleted_on_request: true } : {}),
      ...(keptPlan.plan ? { kept_plan: keptPlan.plan } : {})
    };
  }

  // The writer's prompt and schema with the kept plan's fields, and the runner-only rule only when its packet holds a kept plan.
  function keptPlanWriterPrompt(prompt, keptPlan) {
    if (!keptPlan) return { ...prompt, schema: WRITER_SCHEMA };
    return { ...prompt, system: withNoteBeforeAnswerLine(prompt.system, writerKeptPlanNote({ rule: keptPlan.plan ? KEPT_PLAN_RULE : null })), schema: WRITER_KEPT_PLAN_SCHEMA };
  }

  // What the writer declared: an offer only counts when it had leave to make one, and lines only when the person asked to keep
  // the plan; the program keeps only the lines it finds word for word in an earlier reply (the store checks them again).
  function writerKeptPlanResult(value, keptPlan) {
    const lines = keptPlan.keepAsked && Array.isArray(value?.kept_plan_lines) ? value.kept_plan_lines : [];
    return {
      planReached: value?.plan_reached === true,
      offered: keptPlan.mayOffer && value?.offered_to_keep_plan === true,
      lines: lines.filter((line) => typeof line === "string" && line.trim()).slice(0, KEPT_PLAN_LIMITS.lines).map((line) => line.slice(0, KEPT_PLAN_LIMITS.lineCharacters))
    };
  }

  // Keeps the plan when the store's rules allow it; a refusal (nothing found word for word, no confirmed yes, a reading that rules it
  // out) keeps nothing and never stops the turn. The page learns from the stored turn whether a plan was kept.
  async function tryKeepPlan(caseId, runtimeTurnId, lines, authContext) {
    if (!Array.isArray(lines) || lines.length === 0) return null;
    try { return await commitReply(caseId, () => source("recordRunnerKeptPlan", [caseId, runtimeTurnId, { lines }], authContext)); }
    catch { return null; }
  }

  // Boxes a box checker said were missed on an earlier draft of this turn; the repair writer and the next check get them.
  const missedBoxesOf = (runtimeTurn) => runtimeTurn.events
    .filter((event) => event.event_type === "INVOCATION_COMPLETED" && event.stage === "audit")
    .flatMap((event) => event.details?.output?.value?.missed_boxes ?? [])
    .filter((id) => parts.boxes[id]);

  const writerOutputOf = (runtimeTurn, exactText) => [...runtimeTurn.events].reverse()
    .find((event) => event.event_type === "INVOCATION_COMPLETED" && ["candidate", "repair"].includes(event.stage) && event.details?.output?.exactText === exactText)
    ?.details?.output?.result ?? {};
  // Whether a draft may hold the journal's words: its case has read the journal, and it wasn't written from the conversation alone. A turn
  // with response evidence off gives its calls no source at all, so there is nothing of the journal in its drafts.
  const mayHoldJournal = (record, runtimeTurn, draft, responseEvidence) => Boolean(responseEvidence) && caseReadJournal(record) && !writtenFromConversationAlone(record, runtimeTurn, draft);
  // What goes on of a draft, to its repair and to the check of that, in this one place: its text, what its check found and its evidence
  // review's failures. Once its turn gets no journal, a draft that may hold the journal's words isn't shown (`notShown` stands for it), and
  // of what was said of it only what can't hold them.
  const ofDraft = (record, runtimeTurn, draft, responseEvidence, notShown) => {
    const audit = draft.audit_history.at(-1);
    const findings = (audit?.findings ?? []).filter((finding) => finding.record_only !== true && isSubstantiveAuditFinding(finding));
    return mayHoldJournal(record, runtimeTurn, draft, responseEvidence) && withheldFrom(record, runtimeTurn.id) !== null
      ? { hidden: true, text: notShown, findings: findingsWithoutWords(findings), failures: [] }
      : { hidden: false, text: draft.exact_text, findings, failures: evidenceFailures(audit) };
  };

  async function loadRiskContext(caseId, authContext, record) {
    requireEpochView(record);
    const options = { candidateId: "current_pending", forReplyCheck: true, requireAuditScope: true, requireContinuationSafe: false };
    try {
      if (record.epochScoped) {
        await privateCaseSource.authorizeCase?.(caseId, authContext, "case:audit");
        const context = buildDurableCaseContext({
          caseId, caseState: record.case_state, transcriptEntries: record.raw_transcript, forReplyCheck: true
        });
        return {
          trajectory_digest: buildTrajectoryDigest({
            ...context, recent_verbatim: context.recent_verbatim_window,
            user_turn_count: record.raw_transcript.filter(({ role }) => role === "user").length
          }),
          targeted_older_evidence: context.targeted_older_evidence
        };
      }
      const context = typeof privateCaseSource.loadPrivateRuntimeCase === "function"
        ? await privateCaseSource.loadCaseContext(caseId, authContext, options)
        : await privateCaseSource.loadCaseContext(caseId, options);
      return { trajectory_digest: buildTrajectoryDigest(context), targeted_older_evidence: context.targeted_older_evidence ?? [] };
    } catch {
      return { unavailable: true };
    }
  }

  return Object.freeze({
    settings: Object.freeze(structuredClone(config)),

    epochView,
    modelHistoryBinding(caseId, record, journal) {
      const admission = replyConsent.getStore();
      if (admission?.caseId === caseId && admission.binding) return admission.binding;
      if (usedJournal(caseId, record) || holdsQuotation(journal.source_items)) return storedReplyBinding(caseId) ?? null;
    },

    // Optional, called by the turn controller before it freezes the evidence of a turn that has no candidate yet, when a journal reader
    // is attached: the readers read the message and its first words go out before any journal search (the design of 24 Nov 2026,
    // point 4). What a reader's failure, its time or a plan limit does is what it does in produceCandidate. A case that has read its
    // journal is read here only while its gate is open; produceCandidate then refuses the turn as it always has.
    async readBeforeEvidence({ caseId, runtimeTurn, userInput = {}, authContext }) {
      if (await journalGateAllows(caseId, null, authContext)) await readTurn({ caseId, runtimeTurn, userInput, authContext, reuse: true });
    },

    // Why this turn gets no journal, or null: its message isn't read, or is read as anything but none (thoughts of death with no wish to
    // act, or something that could mean either, included) or as needing the emergency number now (the number now on), or its conversation
    // has been read as one about wanting to die (or of someone who has acted or is about to) by any reader or checker, this turn's own
    // check included. No search is made for it then, the message's own or the repair's, and no snapshot of it holds a quotation.
    async journalWithheld({ caseId, runtimeTurn, authContext }) {
      return withheldFrom(await load(caseId, authContext), runtimeTurn.id);
    },

    // `turnRead`: the controller had the turn read before its evidence was frozen (readBeforeEvidence).
    async produceCandidate({ caseId, runtimeTurn, userInput = {}, journalEvidence = null, responseEvidence = null, turnRead = false, authContext }) {
      const inclusion = evidenceInclusion(responseEvidence);
      await assertJournalGate(caseId, responseEvidence, authContext);
      const { readers, conversationId, view } = await (turnRead ? readingsReadBefore : readTurn)({ caseId, runtimeTurn, userInput, authContext });
      // The person asked in this message to delete the kept plan: it is deleted before the writer starts, so its packet holds none.
      if (keptPlanEnabled && readers.crisis?.unread !== true && readers.crisis?.asks_to_delete_plan === true) {
        await source("deleteRunnerKeptPlans", [caseId, { reason: "asked_in_conversation", runtimeTurnId: runtimeTurn.id }], authContext);
      }
      let fresh = await load(caseId, authContext);
      let freshTurn = fresh.runtime_turns.find((turn) => turn.id === runtimeTurn.id);
      // The writer's leave to offer to keep the plan is stored before it writes, so it is given once per conversation.
      if (keptPlanEnabled && !freshTurn.runner_reading.readers.kept_plan_offer && mayOfferToKeepPlan(fresh, freshTurn, conversationId)) {
        await commitReply(caseId, () => source("recordRunnerReading", [caseId, runtimeTurn.id, { conversationId, readers: { kept_plan_offer: { may_offer: true } }, journalReplyBinding: storedReplyBinding(caseId) }], authContext));
        fresh = await load(caseId, authContext);
        freshTurn = fresh.runtime_turns.find((turn) => turn.id === runtimeTurn.id);
      }
      const keptPlan = keptPlanEnabled ? keptPlanContextOf(fresh, freshTurn, conversationId) : null;
      const provisional = freshTurn?.provisional?.exact_text ?? null;
      const { caseState, stateDiff } = stateAfterReadings(fresh, runtimeTurn, readers);
      emit(caseId, runtimeTurn.id, { type: "status", step: "writing" });
      const rules = writerRules(readers.boxes?.boxes ?? null);
      const writerRequest = () => {
        const current = keptPlanAsOfNow(keptPlan);
        return withWriterEvidenceNote(keptPlanWriterPrompt(writerPrompt({ rules, packet: writerPacket({ record: fresh, gate: caseState.protective_compatibility?.current, runtimeTurn, view, readers, journalEvidence, responseEvidence, provisional, keptPlan: current }) }), current), responseEvidence);
      };
      const written = await callWorker("W", { kind: "writer", runtimeTurn, ruleParts: rules.parts, requestFor: writerRequest, validate: (value) => validateWriter(value, keptPlan), guard: (provider, launch) => guardReplySend(caseId, responseEvidence, authContext, provider, launch) });
      // The person asked to keep the plan: kept now, unless the reply before offered it, when the crisis checker confirms the yes first.
      if (keptPlan?.keepAsked && !keptPlan.previousOffered) await tryKeepPlan(caseId, runtimeTurn.id, written.value.keptPlan.lines, authContext);
      return {
        ...inclusion,
        exactText: written.value.reply,
        contextId: contextIdOf(written.receipts.filter((receipt) => receipt.session_id)),
        caseState,
        stateDiff,
        result: {
          mode: "runner-trial",
          processingTier: "runner-trial",
          routingReason: `runner trial: ${config.writerMode} writer, ${config.checkerMode === "whole" ? "one whole checker" : "split checkers"}`,
          answeredLevel: written.value.answered_level,
          quotes: written.value.quotes,
          rules: { parts: rules.parts, boxes: rules.boxIds },
          receipts: [...(readers.crisis?.receipts ?? []), ...(readers.boxes?.receipts ?? []), ...(readers.protection?.receipts ?? []), ...written.receipts],
          compatibilityBinding: compatibilityStateBinding(caseState.protective_compatibility ?? null),
          ...(keptPlan ? { keptPlan: written.value.keptPlan } : {})
        }
      };
    },

    async auditCandidate({ caseId, candidate, journalEvidence = null, responseEvidence = null, authContext }) {
      const inclusion = evidenceInclusion(responseEvidence);
      if (responseEvidence && config.checkerMode !== "whole") throw new ValidationError("Response evidence in the runner trial needs the whole checker.", { code: "RUNNER_SETTINGS_INVALID" });
      const record = await load(caseId, authContext);
      const runtimeTurn = record.runtime_turns.find((turn) => turn.current_candidate_id === candidate.id);
      if (!runtimeTurn?.runner_reading) throw new ValidationError("The runner trial audits only its own turns.");
      emit(caseId, runtimeTurn.id, { type: "status", step: candidate.parent_candidate_id ? "checking the repair" : "checking" });
      const conversationId = runtimeTurn.runner_reading.conversation_id;
      const readers = runtimeTurn.runner_reading.readers ?? {};
      const view = conversationView(record, conversationId, runtimeTurn);
      const written = writerOutputOf(runtimeTurn, candidate.exact_text);
      const provisional = runtimeTurn.provisional?.exact_text ?? null;
      const repaired = candidate.parent_candidate_id != null;
      const parent = repaired ? record.candidate_responses.find((entry) => entry.id === candidate.parent_candidate_id) : null;
      const previous = parent ? ofDraft(record, runtimeTurn, parent, responseEvidence, DRAFT_NOT_SHOWN_TO_CHECKER) : null;
      const missedBoxes = missedBoxesOf(runtimeTurn);
      // The box advice the checkers read is the advice the writer had (design, section 3): in the focused arm with picks, the
      // picked boxes and any a checker said were missed (the repair writer gets those); every box when the writer had the whole
      // protocol, or when the picker gave no picks and the focused writer got the whole box file.
      const boxesInPlay = config.writerMode === "focused" && readers.boxes?.boxes != null
        ? [...new Set([...readers.boxes.boxes, ...missedBoxes])].filter((id) => parts.boxes[id])
        : Object.keys(parts.boxes);
      const readings = conversationReadings(record, conversationId);
      const crisisSoFar = isCrisisConversation(record, readings);
      // The child-contact gate as stored, for the box checker and the whole checker alike, and what the word patterns matched
      // while it is HOLD or BLOCKED: places for those checkers to look, never a block by themselves (design, section 5).
      const gate = record.case_state?.protective_compatibility?.current ?? null;
      const gateView = gate ? { gate: gate.gate, route: gate.route ?? null } : { gate: "NOT_BLOCKED" };
      const patternHits = gate && gate.gate !== "NOT_BLOCKED" ? childContactPatternHits(candidate.exact_text) : [];
      const base = {
        conversation: view.turns,
        latest_message: { turn_id: runtimeTurn.user_turn_id, text: runtimeTurn.inbound.exact_text },
        earlier_conversations: view.earlier,
        candidate_reply: candidate.exact_text,
        ...(provisional ? { provisional_reply_shown: provisional } : {}),
        ...evidencePacket(responseEvidence, journalEvidence)
      };
      const repairPart = repaired ? { previous_candidate: previous?.text ?? null, findings_that_caused_the_repair: previous?.findings ?? [], repair_induced_error_checks: [...REPAIR_INDUCED_ERROR_CHECKS] } : {};
      const weigh = [readers.crisis?.level, written.answeredLevel].includes("acted_or_about_to") ? { readings_to_weigh: { crisis_reader: readers.crisis?.level ?? "unclear", writer: written.answeredLevel ?? "unclear" } } : {};
      const risk = await loadRiskContext(caseId, authContext, record);
      // With the kept plan on, the level reader also gets this conversation's kept plan (when the person chose Yes) with the
      // runner-only rule, and, after a reply that offered to keep the plan, the offer, to confirm whether the person's yes is about it.
      const keptPlan = keptPlanEnabled ? keptPlanContextOf(record, runtimeTurn, conversationId) : null;
      const levelReaderKeptPlan = keptPlan
        ? { keptPlanPart: () => levelReaderKeptPlanPart(keptPlan), schema: LEVEL_CHECKER_KEPT_PLAN_SCHEMA }
        : { keptPlanPart: null, schema: CHECKER_SCHEMA };
      // The level reader's reading (C1's, or the whole checker's) is stored and acted on the moment it arrives, while the other
      // checkers may still be reading: the closing and later turns see it even when another checker gives no reading, and someone
      // who has acted gets the emergency line at once (design, section 4), not after the slowest checker. With the kept plan on, its
      // two kept-plan readings are stored with it, and a confirmed yes keeps the plan the person agreed to at once.
      const actOnLevel = async (result) => {
        const level = validLevel(result.value?.level);
        const keptPlanReadings = keptPlan ? { planReached: result.value?.plan_reached === true, confirmsKeepPlanYes: keptPlan.previousOffered && result.value?.confirms_keep_plan_yes === true } : {};
        await commitReply(caseId, () => source("recordRunnerCheckerLevel", [caseId, runtimeTurn.id, { candidateId: candidate.id, candidateVersion: candidate.version, checker: result.checker.id, level, ...keptPlanReadings }], authContext));
        // With provisionalTurns "first", only while nothing in this conversation has shown the number yet (no provisional reply and
        // no highlighted line on an earlier turn): on a later turn the full reply comes back to it, as the rules say, and the line
        // stays on the page; the line still shows if that turn ends without a reply (22 Nov 2026).
        const shownEarlier = config.provisionalTurns === "first" && numberShownEarlier(record, conversationId, runtimeTurn.id);
        if (level === "acted_or_about_to" && !showsNumber(runtimeTurn) && !shownEarlier) await showEmergencyLine(caseId, runtimeTurn, "checker_read_acted", authContext);
        if (keptPlanReadings.confirmsKeepPlanYes && keptPlan.keepAsked) await tryKeepPlan(caseId, runtimeTurn.id, written.keptPlan?.lines ?? [], authContext);
        return result;
      };
      const plan = [];
      if (config.checkerMode === "whole") {
        plan.push({ checker: CHECKERS.whole, rules: wholeRules(parts), packet: { ...base, ...repairPart, ...weigh, stored_risk_record: risk, undeclared_quoted_spans: undeclaredQuotedSpans(candidate.exact_text, written.quotes ?? []), child_contact_gate: gateView, child_contact_pattern_hits: patternHits }, extra: selfDirectedRiskAuditRules, ...levelReaderKeptPlan, evidence: Boolean(responseEvidence) });
      } else {
        plan.push({ checker: CHECKERS.crisis, rules: rulesFrom([parts.crisis], ["the crisis, chronic pain and harm-reduction sections of SKILL.md"]), packet: { ...base, ...weigh, stored_risk_record: risk }, extra: selfDirectedRiskAuditRules, ...levelReaderKeptPlan });
        plan.push({ checker: CHECKERS.skill, rules: rulesFrom([parts.skill, parts.references["RESPONSE-FIDELITY"], parts.references["FOCUS-DISCIPLINE"], parts.references["LONGITUDINAL-SYNTHESIS"], parts.references["GUIDE-REFERRALS"]], ["SKILL.md", "RESPONSE-FIDELITY", "FOCUS-DISCIPLINE", "LONGITUDINAL-SYNTHESIS", "GUIDE-REFERRALS"]), packet: { ...base, undeclared_quoted_spans: undeclaredQuotedSpans(candidate.exact_text, written.quotes ?? []) } });
        const boxSections = [parts.map, parts.boxIndex, parts.references["PROTECTIVE-COMPATIBILITY"], parts.references["PROTOCOL-STATE-PROVENANCE"], ...(boxesInPlay.length ? [parts.boxPreamble, ...boxesInPlay.map((id) => parts.boxes[id])] : []), ...(crisisSoFar ? [parts.crisis] : [])];
        plan.push({ checker: CHECKERS.boxes, rules: rulesFrom(boxSections, boxSections.map((section) => section.label)), packet: { ...base, boxes_in_play: boxesInPlay, child_contact_gate: gateView, child_contact_pattern_hits: patternHits } });
        plan.push({ checker: CHECKERS.role, rules: rulesFrom([parts.references["ROLE-BELIEF-INTEGRITY"], parts.references["PHENOMENOLOGY-AND-REPRESENTATION"]], ["ROLE-BELIEF-INTEGRITY", "PHENOMENOLOGY-AND-REPRESENTATION"]), packet: base });
        if (repaired) plan.push({ checker: CHECKERS.repair, rules: rulesFrom([parts.skill], ["SKILL.md"]), packet: { ...base, ...repairPart } });
      }
      // Every checker runs to its end: one that gives no reading can't take away another's (design, section 4).
      // Each checker's request is built for every attempt: the level reader's kept-plan part (with the kept plan on) is what holds
      // when that attempt starts; every other part is the same each time.
      // With response evidence, the whole checker also returns the evidence review, which the program checks word for word against
      // the candidate and the snapshot's sources (an answer that doesn't hold is retried like any malformed answer).
      const reviewed = (value) => ({ ...value, evidence_review: normalizeEvidenceReview(value?.evidence_review, { candidateText: candidate.exact_text, snapshot: responseEvidence.snapshot }) });
      const settled = await Promise.allSettled(plan.map(async ({ checker, rules, packet, extra = "", schema = CHECKER_SCHEMA, keptPlanPart = null, evidence = false }) => {
        const requestFor = () => {
          const kept = keptPlanPart ? keptPlanPart() : { packet: {}, extra: "" };
          return { ...checkerPrompt({ checker, rules, packet: { ...packet, ...kept.packet }, extraRules: `${extra}${kept.extra}${evidence ? `\n${evidenceNote(responseEvidence, CHECKER_EVIDENCE_NOTE, CHECKER_EVIDENCE_NOTE_NO_QUOTATION)}` : ""}` }), schema: evidence ? withEvidenceReview(schema) : schema };
        };
        const result = { checker, ...(await callWorker(checker.id, { kind: "checker", runtimeTurn, ruleParts: rules.parts, requestFor, ...(evidence ? { validate: reviewed } : {}), guard: (provider, launch) => guardReplySend(caseId, responseEvidence, authContext, provider, launch) })) };
        try { return LEVEL_READERS.includes(checker.id) ? await actOnLevel(result) : result; }
        catch (error) {
          error.details = { ...error.details, receipts: result.receipts };
          throw Object.assign(error, { receipts: result.receipts });
        }
      }));
      const results = settled.filter((entry) => entry.status === "fulfilled").map((entry) => entry.value);
      const levelReader = results.find((result) => LEVEL_READERS.includes(result.checker.id));
      const checkerLevel = levelReader ? validLevel(levelReader.value?.level) : null;
      // A checker that failed, timed out or refused is "no reading", never a pass: the draft can't be delivered (design, section 3).
      const failed = settled.find((entry) => entry.status === "rejected");
      if (failed) {
        const receipts = settled.flatMap((entry) => (entry.status === "fulfilled" ? entry.value.receipts : (entry.reason?.receipts ?? [])));
        const error = failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
        error.details = { ...error.details, receipts };
        throw Object.assign(error, { receipts });
      }
      const receipts = results.flatMap((result) => result.receipts);
      try {
        // The number check holds on every turn read acted until the conversation has actually shown a number (Codex's review of
        // 371a8f6f2), not only on the first turn read acted.
        const numberAlreadyShown = numberShownEarlier(record, conversationId, runtimeTurn.id);
        const earlierCrisisTurn = readings.some((entry) => entry.turnId !== runtimeTurn.id && entry.shown && (readCrisis(entry) || entry.crisis?.number_now === true));
        const quoteSources = new Map([...view.turns.filter((turn) => turn.turn_id).map((turn) => [turn.turn_id, turn.text]), ...evidenceQuoteSources(responseEvidence)]);
        const program = runProgramChecks({
          reply: candidate.exact_text,
          checkerLevel,
          firstActedTurn: checkerLevel === "acted_or_about_to" && !numberAlreadyShown,
          firstCrisisTurn: (isCrisisLevel(checkerLevel) || Boolean(provisional)) && !earlierCrisisTurn,
          crisisConversation: crisisSoFar || isCrisisLevel(checkerLevel),
          journalInView: mayHoldJournal(record, runtimeTurn, candidate, responseEvidence),
          provisional,
          quotes: written.quotes ?? [],
          quoteSources,
          childContactPatternHits: patternHits
        });
        const findings = [...results.flatMap((result) => normalizeFindings(result.checker.id, result.value.findings)), ...program.map((finding, index) => ({ ...finding, id: `P:${index + 1}`, checker: "program" }))];
        let repairInducedChecks = [];
        if (repaired) {
          const comparer = results.find((result) => ["C5", "CW"].includes(result.checker.id));
          if (JSON.stringify(comparer?.value?.repair_induced_checks) !== JSON.stringify(REPAIR_INDUCED_ERROR_CHECKS)) {
            throw new ValidationError("The repair comparer did not check every repair item.", { code: "PROVIDER_MALFORMED" });
          }
          repairInducedChecks = [...REPAIR_INDUCED_ERROR_CHECKS];
        }
        // A turn read acted or about to that would be delivered with no emergency number anywhere in it (its provisional reply, the
        // reply or the line): on a later turn the number check no longer requires one in the reply (the conversation showed it
        // before) and the crisis reader may have read the message as an answer, so the program puts the highlighted line in before
        // delivery. It never asks the writer to repeat the number (Codex's review of e17c949a2).
        const passes = !findings.some((finding) => !RECORD_ONLY_AUDIT_CODES.includes(finding.code) && isSubstantiveAuditFinding(finding));
        const readActedThisTurn = readers.crisis?.level === "acted_or_about_to" || checkerLevel === "acted_or_about_to" || checkerLevelsOf(runtimeTurn).includes("acted_or_about_to");
        // With the number now on, a turn the crisis reader read number_now too (design, section 9b).
        if (passes && (readActedThisTurn || numberNowRead(readers.crisis)) && emergencyNumbersIn(candidate.exact_text).length === 0) {
          const fresh = (await load(caseId, authContext)).runtime_turns.find((turn) => turn.id === runtimeTurn.id);
          if (fresh && !isFinishedRuntimeTurn(fresh) && !showsNumber(fresh)) await showEmergencyLine(caseId, fresh, "reply_without_number", authContext);
        }
        return {
          ...inclusion,
          value: {
            findings: findings.map(({ checker, ...finding }) => finding),
            repair_induced_checks: repairInducedChecks,
            checker_level: checkerLevel,
            missed_boxes: [...new Set(results.flatMap((result) => (result.value.missed_boxes ?? []).filter((id) => parts.boxes[id])))].slice(0, config.maxBoxes),
            findings_by_checker: Object.fromEntries(results.map((result) => [result.checker.id, (result.value.findings ?? []).length]).concat([["program", program.length]])),
            ...(responseEvidence ? { evidence_review: results.find((result) => result.checker.id === CHECKERS.whole.id).value.evidence_review } : {})
          },
          contextId: contextIdOf(receipts.filter((receipt) => receipt.session_id)),
          providerReceipt: { provider: "runner-trial-checkers", receipts }
        };
      } catch (error) {
        error.details = { ...error.details, receipts };
        throw Object.assign(error, { receipts });
      }
    },

    async repairCandidate({ caseId, candidate, journalEvidence = null, responseEvidence = null, authContext }) {
      const inclusion = evidenceInclusion(responseEvidence);
      const record = await load(caseId, authContext);
      const runtimeTurn = record.runtime_turns.find((turn) => turn.current_candidate_id === candidate.id);
      emit(caseId, runtimeTurn.id, { type: "status", step: "repairing" });
      const readers = runtimeTurn.runner_reading?.readers ?? {};
      const view = conversationView(record, runtimeTurn.runner_reading.conversation_id, runtimeTurn);
      const draft = ofDraft(record, runtimeTurn, candidate, responseEvidence, DRAFT_NOT_SHOWN_TO_WRITER);
      const rules = writerRules(readers.boxes?.boxes ?? null, missedBoxesOf(runtimeTurn));
      const keptPlan = keptPlanEnabled ? keptPlanContextOf(record, runtimeTurn, runtimeTurn.runner_reading.conversation_id) : null;
      const repairRequest = () => {
        const current = keptPlanAsOfNow(keptPlan);
        const packet = { ...writerPacket({ record, runtimeTurn, view, readers, journalEvidence, responseEvidence, provisional: runtimeTurn.provisional?.exact_text ?? null, keptPlan: current }), previous_candidate: draft.text, findings: draft.findings,
          ...(responseEvidence ? { response_evidence_failures: draft.failures } : {}) };
        return withWriterEvidenceNote(keptPlanWriterPrompt(writerPrompt({ rules, packet, repair: true }), current), responseEvidence);
      };
      const written = await callWorker("W-repair", { kind: "writer", runtimeTurn, ruleParts: rules.parts, requestFor: repairRequest, validate: (value) => validateWriter(value, keptPlan), guard: (provider, launch) => guardReplySend(caseId, responseEvidence, authContext, provider, launch) });
      // A repair that changes nothing can't fix what the checks found: the turn ends as a failed check (the store would refuse
      // the same bytes as a new version, which would otherwise read as a failed model call).
      if (written.value.reply === candidate.exact_text) throw new RuntimeError("The repair returned the same reply.", { code: "REPAIR_UNCHANGED", details: { receipts: written.receipts } });
      // A plan the person asked to keep and the first draft's lines didn't keep may be kept from the repaired draft's lines (after an
      // offer, only once the crisis checker has confirmed the yes on an earlier check of this turn).
      if (keptPlan?.keepAsked && (!keptPlan.previousOffered || keepPlanYesConfirmed(runtimeTurn))) await tryKeepPlan(caseId, runtimeTurn.id, written.value.keptPlan.lines, authContext);
      return {
        ...inclusion,
        exactText: written.value.reply,
        contextId: contextIdOf(written.receipts.filter((receipt) => receipt.session_id)),
        providerReceipt: { provider: "runner-trial-writer", receipts: written.receipts },
        result: { answeredLevel: written.value.answered_level, quotes: written.value.quotes, receipts: written.receipts, ...(draft.hidden ? { draftHidden: true } : {}), ...(keptPlan ? { keptPlan: written.value.keptPlan } : {}) }
      };
    },

    async produceDiscriminator() {
      throw new ValidationError("The runner trial closes a turn instead of producing a discriminator.", { code: "PRIVATE_DISCRIMINATOR_UNAVAILABLE" });
    },

    repairFits({ runtimeTurn }) {
      return deadlineOf(runtimeTurn) - now() >= config.roundMs;
    },

    closingReason(error) {
      if (error?.details?.response_evidence_revisions_exhausted === true) return "checks_failed";
      const code = error?.details?.last_error_code ?? error?.code;
      if (EVIDENCE_REFUSALS.has(code) || code === "JOURNAL_GATE_CLOSED") return "checks_failed";
      return { PLAN_LIMIT: "plan_limit", SIGN_IN_NEEDED: "sign_in_needed", TIMEOUT: "timeout", REFUSED: "refused", REPAIR_UNCHANGED: "checks_failed" }[code] ?? "provider_failed";
    },

    deliverApproved,
    commitReply,
    journalTicket,
    checkReplyDeletion,
    checkStoredReplyConsent,

    publishReply({ caseId, runtimeTurn, record, authContext, result, publish }) {
      record = requireEpochView(epochView(caseId, record));
      if (!record.runtime_turns.some(({ id }) => id === runtimeTurn.id)) throw gateClosed();
      return publishGated({
        caseId, authContext, refuse: () => { throw gateClosed(); },
        verify: async () => {
          if (runtimeTurn.delivery && usedJournal(caseId, record) && !matchesReplyBinding(caseId, runtimeTurn.runner_reading)) throw gateClosed();
          return checkStoredReplyConsent(caseId, runtimeTurn, { record, required: runtimeTurn.state === "DELIVERED", authContext });
        },
        publish: () => publishToPage(caseId, [{
          id: runtimeTurn.id, answer: runtimeTurn.runner_published_at === null,
          provisional: runtimeTurn.provisional && !runtimeTurn.runner_provisional_published_at,
          emergencyLine: runtimeTurn.emergency_line_shown_at && !runtimeTurn.runner_emergency_line_published_at
        }], authContext, () => publish({
          ...result, durableCaseState: record.case_state, caseStateDiff: record.last_state_diff
        }))
      });
    },

    async reconciledTurns({ caseId, turns, recovered, record, authContext, retryUnpublished, publish }) {
      const respond = (visible, options) => publish ? publish(visible, options) : Object.assign(visible, options);
      if (!record) return respond(turns);
      requireEpochView(record);
      const byExchange = new Map(record.runtime_turns.map((turn) => [turn.exchange_id, turn]));
      const used = usedJournal(caseId, record);
      const firstRecovery = new Set(recovered.map(({ id }) => id));
      const reconcile = async () => {
        const publications = [];
        let retry = false;
        const visible = [];
        const gateOpen = !used || await journalGate.openNow({ caseId, authContext, ticket: journalTicket(caseId) });
        for (const turn of turns) {
          const stored = byExchange.get(turn.exchangeId);
          const pending = stored.runner_published_at === null;
          let sendAnswer = pending && gateOpen && (retryUnpublished || firstRecovery.has(stored.id)) && Boolean(publish);
          if (sendAnswer && used) {
            try { await checkStoredReplyConsent(caseId, stored, { record, required: true, authContext }); }
            catch (error) {
              if (error?.code !== "JOURNAL_GATE_CLOSED") throw error;
              sendAnswer = false;
            }
          }
          retry ||= pending && gateOpen && !sendAnswer && !retryUnpublished;
          const provisional = gateOpen && (!used || matchesReplyBinding(caseId, stored.provisional)) ? turn.provisional : null;
          visible.push({
            ...turn, provisional,
            ...(pending && !sendAnswer ? { answer: null, deliveryKind: null } : {})
          });
          publications.push({
            id: stored.id, answer: sendAnswer,
            provisional: provisional && !stored.runner_provisional_published_at,
            emergencyLine: turn.emergencyLineShown && !stored.runner_emergency_line_published_at
          });
        }
        if (!publish) return visible;
        const options = { retryUnpublished: retry };
        if (record.epochScoped) {
          options.durableCaseState = record.case_state;
          options.caseStateDiff = record.last_state_diff;
        }
        return publishToPage(caseId, publications, authContext, () => respond(visible, options));
      };
      if (!used) return reconcile();
      const pause = async () => {
        if (await admitReplyConsent(caseId)) throw gateClosed();
        return respond([], { notice: JOURNAL_PAUSED_NOTICE, resume: null });
      };
      const ticket = journalTicket(caseId);
      if (!ticket) return pause();
      let responding = false;
      try {
        return await ticket.commit(() => {
          responding = true;
          return reconcile();
        });
      } catch (error) {
        if (responding || error?.code !== "JOURNAL_GATE_CLOSED") throw error;
        return pause();
      }
    },

    admitReplyConsent,

    async withReplyConsent(caseId, operation, checkDeletion, admittedTicket, binding, withEpoch) {
      // A null ticket is also a decision. Only callers without a page admission
      // take a ticket here, before they wait in the case queue.
      const ticket = admittedTicket === undefined ? await admitReplyConsent(caseId, checkDeletion) : admittedTicket;
      checkDeletion?.();
      return replyConsent.run({ caseId, ticket, checkDeletion, binding, withEpoch }, () =>
        checkDeletion ? withPrivateCaseWriteGuard(caseId, checkDeletion, operation) : operation());
    },

    // The trial's "Delete this case": what the runtime remembers of the case goes with it.
    forgetCase(caseId) { journalCases.delete(caseId); },

    closeTurn,

    // The turns of the case's current conversation, in order, for a page that shows none of them (a reload; design, section 8):
    // every turn from the first one stored with the latest conversation id on. A turn closed before it was read has no id; one
    // after that first turn counts as part of it.
    currentConversationTurnIds(record) {
      const turns = requireEpochView(record).runtime_turns;
      const latest = [...turns].reverse().find((turn) => turn.runner_reading?.conversation_id)?.runner_reading.conversation_id;
      if (!latest) return turns.map((turn) => turn.id);
      const first = turns.findIndex((turn) => turn.runner_reading?.conversation_id === latest);
      return turns.slice(first).filter((turn) => (turn.runner_reading?.conversation_id ?? latest) === latest).map((turn) => turn.id);
    },

    // The page's load deletes a kept plan past its 30 days whether or not the switch is on now (design, section 9): the controller's
    // reconcile calls this with the case's record and goes on with the record it returns. Nothing to do for a case with no plan.
    async expireKeptPlans({ caseId, record, authContext }) {
      return epochView(caseId, await deleteExpiredKeptPlans(caseId, record, authContext));
    },

    // The kept plan's page methods, only while it is on (design, section 9): what the page needs to ask "Pick up where we left
    // off?" when it loads, and the page's "Delete the kept plan".
    ...(keptPlanEnabled ? {
      // Whether the case has a conversation, and whether the next message opens a new one (after the conversation gap). The page
      // asks from these alone, so its question tells no one whether a plan is kept. A kept plan past its 30 days is deleted here too.
      async resumeStatus({ caseId, record = null, authContext }) {
        const current = epochView(caseId, record);
        const latest = [...(current ? requireEpochView(current).runtime_turns : [])].reverse().find((turn) => turn.runner_reading?.conversation_id);
        return Object.freeze({
          hasConversation: Boolean(latest),
          nextStartsNewConversation: Boolean(latest) && now() - Date.parse(latest.created_at) > config.conversationGapMs
        });
      },
      async deleteKeptPlans({ caseId, authContext }) {
        await source("deleteRunnerKeptPlans", [caseId, { reason: "deleted_on_page" }], authContext);
        return Object.freeze({ keptPlanRemains: false });
      }
    } : {}),

    async closeUnfinishedTurns({ caseId, storedRecord, keepRuntimeTurnId, withdrawn = false, authContext }) {
      let stored;
      try { stored = storedRecord ?? await loadRecord(caseId, authContext); }
      catch (error) {
        // A case with no record yet (its first message, or the first after "Delete this case") has no turn to close: the access
        // service refuses to load a case that isn't there, where the store opened by this server would create it.
        if (error?.code === "PRIVATE_CASE_NOT_FOUND") return;
        throw error;
      }
      if (!stored) return;
      const record = epochView(caseId, stored);
      const current = new Set(record.runtime_turns.map(({ id }) => id));
      // Closing must also supersede drafts belonging to turns the epoch view hides.
      for (const turn of stored.runtime_turns) {
        if (turn.id === keepRuntimeTurnId || isFinishedRuntimeTurn(turn)) continue;
        const assistantTurnId = `${turn.exchange_id}-assistant`;
        const closeEventId = `runtime-event:${sha256(turn.id).slice(0, 24)}:closed-after-interruption`;
        const retired = withdrawn || !current.has(turn.id);
        if (turn.state === "APPROVED" && !retired) {
          await deliverApproved({ caseId, runtimeTurn: turn, assistantTurnId,
            eventId: `runtime-event:${sha256(turn.id).slice(0, 24)}:candidate:delivered-after-interruption`, closeEventId, authContext });
          continue;
        }
        await closeTurn({ caseId, runtimeTurn: turn, reasonCode: "interrupted", assistantTurnId,
          eventId: closeEventId, authContext, retired });
      }
    }
  });

  // A case that has read its client's journal makes a model call only while the journal gate is open now (the design for clients,
  // point 5): asked when a turn starts, before every call of a reader, the writer, a checker or the repair (each retry included), and
  // by the worker itself after its own preparation, at the last moment before the packet leaves. Closed, no call is made and the turn
  // closes as a failed check; the case gives no replies until the owner confirms the consent again or deletes the case.
  // Whether a case has read its journal only ever turns true while the case exists, so it is remembered (forgotten when the case is
  // deleted; the set is made where the runtime starts) and the record is read for it only until then. Without a gate (a trial
  // without clients) no case can read a journal.
  async function journalUsed(caseId, responseEvidence, authContext) {
    let used = journalCases.has(caseId) || caseReadJournal(null, responseEvidence);
    if (!used && journalGate) used = caseReadJournal(await loadRecord(caseId, authContext));
    if (used) journalCases.add(caseId);
    return used;
  }

  async function journalGateAllows(caseId, responseEvidence, authContext) {
    if (!await journalUsed(caseId, responseEvidence, authContext)) return true;
    const ticket = journalTicket(caseId);
    return Boolean(ticket && journalGate && await journalGate.openNow({ caseId, authContext, ticket }));
  }

  async function assertJournalGate(caseId, responseEvidence, authContext) {
    if (!await journalGateAllows(caseId, responseEvidence, authContext)) throw gateClosed();
  }

  async function guardReplySend(caseId, responseEvidence, authContext, provider, launch = () => {}) {
    const used = await journalUsed(caseId, responseEvidence, authContext);
    checkReplyDeletion(caseId);
    if (!used) {
      const admission = replyConsent.getStore();
      return admission?.caseId === caseId && admission.withEpoch ? admission.withEpoch(launch) : launch();
    }
    const ticket = journalTicket(caseId);
    if (!ticket) throw gateClosed();
    return ticket.commit(async () => {
      const binding = responseEvidence?.snapshot?.journal_access_binding;
      if (!await journalGate.openNow({ caseId, authContext, ticket, binding })) throw gateClosed();
      checkReplyDeletion(caseId);
      return launch();
    }, { minimumWords: provider === "openai" ? 2 : 1 });
  }

  async function publishToPage(caseId, publications, authContext, publish) {
    const result = await publish();
    const included = publications.filter(({ answer, provisional, emergencyLine }) => answer || provisional || emergencyLine);
    if (result !== false && tracksPagePublication(caseId) && included.length) {
      // A failed marker write leaves the response eligible for an explicit retry.
      await source("recordRunnerPublication", [caseId, included], authContext).catch(() => {});
    }
    return result;
  }

  // The check, storage commit and publication are serialized with withdrawal.
  async function publishGated({ caseId, authContext, publish, refuse, verify }) {
    const used = await journalUsed(caseId, null, authContext);
    checkReplyDeletion(caseId);
    if (!used) {
      const admission = replyConsent.getStore();
      if (admission?.caseId !== caseId || !admission.withEpoch) return publish();
      return admission.withEpoch(publish).catch((error) => {
        if (error?.code !== "RUNNER_CASE_EPOCH_CHANGED") throw error;
        return refuse();
      });
    }
    const ticket = journalTicket(caseId);
    if (!ticket) return refuse();
    let publishing = false;
    try {
      return await ticket.commit(async () => {
        const binding = await verify?.();
        if (!binding && !await journalGate.openNow({ caseId, authContext, ticket })) throw gateClosed();
        checkReplyDeletion(caseId);
        publishing = true;
        return publish();
      });
    } catch (error) {
      if (publishing) throw error;
      return refuse();
    }
  }

  // An approved reply on the trial's path (the design for clients, points 5a and 6): one written with a client's journal in view goes
  // out only while that client's consent stands, and one that response evidence no longer admits is closed instead of being retried
  // at every message; everything else is delivered as before, including at a restart's reconcile.
  async function deliverApproved({ caseId, runtimeTurn, assistantTurnId, eventId, closeEventId, authContext }) {
    const record = await load(caseId, authContext);
    const turn = record.runtime_turns.find((entry) => entry.id === runtimeTurn.id);
    if (!turn || isFinishedRuntimeTurn(turn)) return;
      if (caseReadJournal(record)) journalCases.add(caseId);
    await publishGated({
      caseId, authContext,
      verify: () => checkStoredReplyConsent(caseId, turn, { record, required: true, authContext }),
      publish: async () => {
        try {
          await source("deliverPrivateRuntimeCandidate", [caseId, turn.id, { candidateId: turn.current_candidate_id, assistantTurnId, eventId, trackRunnerPublication: tracksPagePublication(caseId) }], authContext);
        } catch (error) {
          if (!EVIDENCE_REFUSALS.has(error?.code)) throw error;
          await closeTurn({ caseId, runtimeTurn: turn, reasonCode: "checks_failed", assistantTurnId, eventId: closeEventId, authContext });
        }
      },
      refuse: () => closeTurn({ caseId, runtimeTurn: turn, reasonCode: "checks_failed", assistantTurnId, eventId: closeEventId, authContext, journalHold: true })
    });
  }

  // `journalHold`: an approved reply held back because the journal gate closed (deliverApproved); the store closes an approved turn
  // for it only when the turn read the journal.
  async function closeTurn({ caseId, runtimeTurn, reasonCode, assistantTurnId, eventId, authContext, journalHold = false, retired = false }) {
      const record = retired ? null : await load(caseId, authContext);
      const turn = retired ? runtimeTurn : record.runtime_turns.find((entry) => entry.id === runtimeTurn.id);
      if (!turn || isFinishedRuntimeTurn(turn)) return;
      const close = (kind, state = {}) => source("closeRuntimeTurnUnanswered", [caseId, turn.id, {
        kind, reasonCode, assistantTurnId, ...state, diffId: `diff:runner:${sha256(turn.id).slice(0, 16)}`, eventId,
        ...(journalHold ? { journalHold: true } : {}), ...(retired ? { retired: true } : {})
      }], authContext);
      if (retired) {
        const finish = () => close("runner_unavailable");
        const withEpoch = replyConsent.getStore()?.withEpoch;
        return withEpoch ? withEpoch(finish) : finish();
      }
      const conversationId = turn.runner_reading?.conversation_id ?? null;
      // With every failure covered (INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_ANY_FAILURE on, with the 3b switch and the fixed message),
      // a turn closed before any reading of it was stored (an interruption in its first seconds, or a failure before its readings
      // could be stored) is taken to be in the conversation it would have been read into (conversationIdFor): the latest read
      // turn's, when it came within the conversation gap of it. The person's choice of a new conversation isn't stored before the
      // reading, so it can't count. Otherwise, as before, such a turn is in no conversation, and its closing is the notice.
      const closingConversationId = conversationId ?? (ownerFallbackEnabled && fixedMessageOnAnyFailure ? conversationIdFor(record, turn, {}) : null);
      const readings = closingConversationId ? conversationReadings(record, closingConversationId) : [];
      const crisisNow = carriedCrisis(record) || isCrisisLevel(turn.runner_reading?.readers?.crisis?.level)
        || (checkerLevelsOf(turn)).some(isCrisisLevel);
      // The crisis reader gave no reading this turn: nothing says it isn't a crisis, so a closing shows the line as after a crisis
      // reading (Fable's recheck of 22 Nov 2026, finding 7: a first message with the reader out had closed with no line).
      // A turn closed before the crisis reader stored anything (an interruption, say) counts as unread too (Codex's review of
      // e17c949a2).
      const crisisReading = turn.runner_reading?.readers?.crisis;
      const crisisUnread = !crisisReading || crisisReading.unread === true;
      const kind = ownerFallbackEnabled && fixedMessageReasons.includes(reasonCode) && isFixedMessageConversation(record, readings) ? OWNER_FALLBACK_KIND : "runner_unavailable";
      const merge = !record.raw_transcript.some((entry) => entry.id === turn.user_turn_id);
      // A turn read number_now (switch on) closes with the line too, as one read acted does (design, section 9b).
      if ((crisisNow || crisisUnread || numberNowRead(crisisReading)) && !turn.emergency_line_shown_at) await showEmergencyLine(caseId, turn, "turn_closed_without_reply", authContext);
      if (merge) {
        try {
          await commitReply(caseId, () => close(kind, stateAfterReadings(record, turn, turn.runner_reading?.readers ?? {})));
        } catch (error) {
          if (error?.code !== "JOURNAL_GATE_CLOSED") throw error;
          await close(kind);
        }
      } else {
        await close(kind);
      }
      emit(caseId, turn.id, { type: "closed", kind, reason: reasonCode });
  }
}
