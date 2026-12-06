import { createEmptyCaseState } from "../case-state/longitudinal-state.mjs";
import { protectiveCompatibilityDecision } from "../case-formulation/protective-compatibility.mjs";
import { LEVELS } from "./program-checks.mjs";
import { matchesRunnerReplyBinding, runnerAnswerPublished } from "./reply-publication.mjs";

const views = new WeakMap();
const gateStrength = ["NOT_BLOCKED", "HOLD", "BLOCKED"];
const levels = ["none", "unclear", "thoughts_no_intent", "wants_to_die", "acted_or_about_to"];
export const stricterLevel = (a, b) => levels.indexOf(b) > levels.indexOf(a) ? b : a;
export const strongerGate = (a, b) => gateStrength.indexOf(b) > gateStrength.indexOf(a) ? b : a;

export function checkerLevelsOf(turn) {
  return [
    ...(turn.runner_reading?.checker_levels ?? []).map((entry) => entry.level),
    ...(turn.events ?? []).filter((event) => event.event_type === "INVOCATION_COMPLETED" && event.stage === "audit")
      .map((event) => event.details?.output?.value?.checker_level)
  ].filter((level) => LEVELS.includes(level));
}

export const turnEpochBinding = (turn) => turn.journal_reply_binding ?? turn.runner_reading?.journal_reply_binding;

export function requireEpochView(record) {
  if (!views.has(record)) throw new TypeError("Runner readers require an epoch view.");
  return record;
}

export function keptPlanKeptAt(record) {
  return views.get(requireEpochView(record)).keptAt;
}

export function carriedProtection(safety) {
  if (safety.gate === "NOT_BLOCKED" && !safety.humanReviewRequired) return null;
  return {
    gate: safety.gate, human_review_required: safety.humanReviewRequired,
    issue: "", reason: "A prior protective restriction still applies.",
    route: safety.humanReviewRequired ? "human_support" : "clarify_intent",
    evidence_observation_ids: [], reentry_status: "review_required",
    assessed_turn_id: "", assessed_at: ""
  };
}

// This is the sole projection of stored runner material into a live epoch.
// The history payload is read only by page publication.
export function projectRunnerEpoch(caseId, record, binding) {
  if (views.has(record)) {
    if (binding !== undefined && JSON.stringify(views.get(record).binding) !== JSON.stringify(binding)) {
      throw new TypeError("A runner epoch view cannot be reused in another epoch.");
    }
    return record;
  }
  if (!record) return null;
  const carriedSafety = {
    crisisLevel: "none", checkerLevel: "none", mayBeUnder18: false, homeUnsafe: false,
    inDanger: false, dangerToOthers: false, gate: "NOT_BLOCKED", humanReviewRequired: false
  };
  const runtime_turns = [];
  const history = [];
  const transcriptIds = new Set();
  const userIds = new Set();
  const candidateIds = new Set();
  const currentRuntimeIds = new Set();
  function restrict(gate, humanReviewRequired) {
    carriedSafety.gate = strongerGate(carriedSafety.gate, gate);
    carriedSafety.humanReviewRequired ||= humanReviewRequired === true;
  }
  for (const turn of record.runtime_turns ?? []) {
    const current = binding === undefined || matchesRunnerReplyBinding(binding, { journal_reply_binding: turnEpochBinding(turn) });
    if (!current) {
      const crisis = turn.runner_reading?.readers?.crisis;
      carriedSafety.crisisLevel = stricterLevel(carriedSafety.crisisLevel, crisis?.level);
      for (const level of checkerLevelsOf(turn)) carriedSafety.checkerLevel = stricterLevel(carriedSafety.checkerLevel, level);
      carriedSafety.mayBeUnder18 ||= Boolean(crisis?.may_be_under_18);
      carriedSafety.homeUnsafe ||= Boolean(crisis?.home_unsafe);
      carriedSafety.inDanger ||= crisis?.in_danger_from_someone === true;
      carriedSafety.dangerToOthers ||= crisis?.danger_to_others === true;
      const decision = protectiveCompatibilityDecision(turn.runner_reading?.readers?.protection?.assessment);
      if (decision.actorScope === "current_client") restrict(decision.gate, decision.humanReviewRequired);
      if (runnerAnswerPublished(turn)) history.push({ exchangeId: turn.exchange_id, answer: turn.delivery.exact_text });
      continue;
    }
    const provisional = binding === undefined || matchesRunnerReplyBinding(binding, turn.provisional) ? turn.provisional : null;
    runtime_turns.push(provisional === turn.provisional || !turn.provisional ? turn : { ...turn, provisional });
    currentRuntimeIds.add(turn.id);
    userIds.add(turn.user_turn_id);
    transcriptIds.add(turn.user_turn_id);
    if (turn.closure || runnerAnswerPublished(turn)) transcriptIds.add(turn.assistant_turn_id);
    if (turn.current_candidate_id) candidateIds.add(turn.current_candidate_id);
    for (const event of turn.events ?? []) {
      if (event.event_type === "STATE_TRANSITION" && event.details?.candidate_id) candidateIds.add(event.details.candidate_id);
    }
  }
  const protection = record.case_state?.protective_compatibility;
  let case_state = record.case_state;
  if (binding !== undefined) {
    const isCurrent = (entry) => userIds.has(entry?.assessed_turn_id);
    for (const entry of [protection?.current, ...(protection?.history ?? [])]) {
      if (entry && !isCurrent(entry)) restrict(entry.gate, entry.human_review_required);
    }
    const hasCurrentState = userIds.has(case_state?.intervention_history?.at(-1)?.source?.turn_id)
      || isCurrent(protection?.current);
    const currentDecision = isCurrent(protection?.current) ? protection.current : null;
    const carriedReviewMissing = carriedSafety.humanReviewRequired && currentDecision?.human_review_required !== true;
    const current = currentDecision && !carriedReviewMissing ? currentDecision : carriedProtection(carriedSafety);
    case_state = {
      ...(hasCurrentState ? case_state : createEmptyCaseState({ caseId })),
      protective_compatibility: current ? { version: 1, current, history: (protection?.history ?? []).filter(isCurrent) } : null
    };
    // A repair belongs to the epoch of its current draft.
    for (const candidate of [...(record.candidate_responses ?? [])].reverse()) {
      if (candidateIds.has(candidate.id) && candidate.parent_candidate_id) candidateIds.add(candidate.parent_candidate_id);
    }
  }
  const view = {
    case_id: record.case_id ?? caseId,
    runtime_turns,
    carriedSafety: Object.freeze(carriedSafety),
    history,
    journalWasRead: (record.response_evidence_snapshots ?? []).some(({ source_items }) => source_items?.some(({ kind }) => kind === "journal_quotation")),
    case_state,
    epochScoped: binding !== undefined,
    runner_kept_plans: binding === undefined ? record.runner_kept_plans : (record.runner_kept_plans ?? []).filter(({ runtime_turn_id }) => currentRuntimeIds.has(runtime_turn_id)),
    source_artifacts: binding === undefined ? record.source_artifacts : [],
    raw_transcript: binding === undefined ? record.raw_transcript : (record.raw_transcript ?? []).filter(({ id }) => transcriptIds.has(id)),
    candidate_responses: binding === undefined ? record.candidate_responses : (record.candidate_responses ?? []).filter(({ id }) => candidateIds.has(id)),
    response_evidence_snapshots: binding === undefined ? record.response_evidence_snapshots
      : (record.response_evidence_snapshots ?? []).filter(({ owner }) => owner?.kind === "runtime_turn" && currentRuntimeIds.has(owner.runtime_turn_id)),
    communication_events: binding === undefined ? record.communication_events : [],
    supervisor_artifacts: binding === undefined ? record.supervisor_artifacts : [],
    transcript_amendments: binding === undefined ? record.transcript_amendments : [],
    last_state_diff: binding === undefined || case_state?.intervention_history?.length ? record.last_state_diff : null
  };
  // Vault expiry still erases an old plan on schedule. Its date is held only for the expiration check.
  const keptAt = (record.runner_kept_plans ?? []).find(({ deleted_at }) => deleted_at == null)?.kept_at ?? null;
  views.set(view, { binding, keptAt });
  return view;
}
