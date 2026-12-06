import { createHash } from "node:crypto";
import { ValidationError } from "../core/errors.mjs";
import { MAX_PRIVATE_CANDIDATE_REPAIR_CYCLES, validateCandidateAuditFinding } from "./private-candidate-lifecycle.mjs";
import { deriveEvidenceFindings, normalizeEvidenceReview, normalizeRecordOnlyFinding, sha256Json } from "./response-evidence-contract.mjs";
import { OWNER_FALLBACK_KIND, OWNER_FALLBACK_MESSAGE } from "./owner-fallback-message.mjs";
import { CLOSING_REASONS, OWNER_FALLBACK_CLOSING_REASONS, RUNNER_UNAVAILABLE_NOTICE } from "../runner-trial/notices.mjs";
import { LEVELS } from "../runner-trial/program-checks.mjs";

export const PRIVATE_RUNTIME_TURN_STATES = Object.freeze([
  "RECEIVED",
  "CANDIDATE_PENDING_AUDIT",
  "AUDITING",
  "APPROVED",
  "DELIVERED",
  "REPAIR_REQUIRED",
  "RECONSTRUCTING",
  "DISCRIMINATING_QUESTION_REQUIRED",
  // The runner trial's terminal state for a turn that ends without a reply (docs/superpowers/specs/2026-11-21-runner-trial-design.md,
  // section 7). Only the trial's controller path closes a turn this way; a build without this state can't open such a case.
  "UNANSWERED"
]);

// What a turn closed as UNANSWERED shows the person: the trial's fixed notice, or the owner's fixed message.
export const RUNNER_CLOSURE_KINDS = Object.freeze(["runner_unavailable", OWNER_FALLBACK_KIND]);
export const RUNNER_CLOSURE_REASONS = Object.freeze(Object.keys(CLOSING_REASONS));
const TERMINAL_STATES = new Set(["DELIVERED", "UNANSWERED"]);
export const isFinishedRuntimeTurn = (runtimeTurn) => TERMINAL_STATES.has(runtimeTurn?.state);

export const PRIVATE_RUNTIME_INVOCATION_EVENT_TYPES = Object.freeze([
  "INVOCATION_STARTED",
  "INVOCATION_COMPLETED",
  "INVOCATION_FAILED",
  "INVOCATION_ABANDONED"
]);

const STATE_SET = new Set(PRIVATE_RUNTIME_TURN_STATES);
const INVOCATION_EVENT_SET = new Set(PRIVATE_RUNTIME_INVOCATION_EVENT_TYPES);
const ID = /^[A-Za-z0-9:_-]{1,200}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const TRANSITIONS = Object.freeze({
  RECEIVED: new Set(["CANDIDATE_PENDING_AUDIT", "UNANSWERED"]),
  CANDIDATE_PENDING_AUDIT: new Set(["AUDITING", "UNANSWERED"]),
  AUDITING: new Set(["APPROVED", "REPAIR_REQUIRED", "DISCRIMINATING_QUESTION_REQUIRED", "UNANSWERED"]),
  // The runner trial closes an approved turn whose reply may no longer be sent, as a failed check (its response evidence no longer
  // admits it, or the client withdrew the journal consent it was written with); the store allows it only then
  // (closeRuntimeTurnUnanswered).
  APPROVED: new Set(["DELIVERED", "UNANSWERED"]),
  DELIVERED: new Set(),
  REPAIR_REQUIRED: new Set(["RECONSTRUCTING", "UNANSWERED"]),
  RECONSTRUCTING: new Set(["CANDIDATE_PENDING_AUDIT", "UNANSWERED"]),
  DISCRIMINATING_QUESTION_REQUIRED: new Set(["DELIVERED", "UNANSWERED"]),
  UNANSWERED: new Set()
});

export const sha256ExactText = (value) => createHash("sha256").update(value, "utf8").digest("hex");

function requiredId(value, name, maximum = 200) {
  if (typeof value !== "string" || value.length > maximum || !ID.test(value)) throw new ValidationError(`${name} is invalid.`);
  return value;
}

function requiredTimestamp(value, name) {
  if (typeof value !== "string" || !value.trim() || value.length > 80 || Number.isNaN(Date.parse(value))) throw new ValidationError(`${name} is invalid.`);
  return value;
}

function boundedJson(value, name, maximum = 4_000_000) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError(`${name} must be an object.`);
  let encoded;
  try { encoded = JSON.stringify(value); } catch { throw new ValidationError(`${name} must be JSON serializable.`); }
  if (Buffer.byteLength(encoded, "utf8") > maximum) throw new ValidationError(`${name} exceeds the private runtime limit.`);
  return value;
}

function validateQuestion(value) {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > 1_000 || /[\r\n]/u.test(value)) {
    throw new ValidationError("Discriminating question must be one bounded exact line.");
  }
  if (!value.endsWith("?") || (value.match(/\?/gu) ?? []).length !== 1) {
    throw new ValidationError("Discriminating question must contain exactly one terminal question mark.");
  }
  return value;
}

// Whether a stored question could be saved and sent as the discriminator. The same rule validateQuestion enforces.
export function isDeliverableDiscriminatorQuestion(value) {
  try { validateQuestion(value); return true; } catch { return false; }
}

export function validatePrivateRuntimeDiscriminatorReview(value, { exactText, snapshot = null } = {}) {
  const blocked = () => { throw new ValidationError("Discriminating question evidence review invalid.", { code: "PRIVATE_DISCRIMINATOR_EVIDENCE_BLOCKED" }); };
  if (!value || Object.keys(value).some((key) => !["schema_version", "exact_text_sha256", "snapshot_id", "snapshot_sha256", "auditor_context_id", "auditor_inclusion_sha256", "findings", "review"].includes(key))
      || value.schema_version !== 1 || value.exact_text_sha256 !== sha256ExactText(exactText)
      || !SHA256.test(value.snapshot_sha256) || !SHA256.test(value.auditor_inclusion_sha256)
      || typeof value.snapshot_id !== "string" || !value.snapshot_id || value.snapshot_id.length > 160
      || typeof value.auditor_context_id !== "string" || !value.auditor_context_id || value.auditor_context_id.length > 160
      || !Array.isArray(value.findings) || value.findings.length > 200) blocked();
  if (snapshot && (value.snapshot_id !== snapshot.id || value.snapshot_sha256 !== snapshot.snapshot_sha256)) blocked();
  const normalized = normalizeEvidenceReview(value.review, { candidateText: exactText, snapshot });
  if (sha256Json(normalized) !== sha256Json(value.review) || deriveEvidenceFindings(normalized).length) blocked();
  for (const [index, finding] of value.findings.entries()) {
    validateCandidateAuditFinding(finding, index);
    if (finding.id.startsWith("evidence:") || ["substantive", "high"].includes(normalizeRecordOnlyFinding(finding).severity)) blocked();
  }
  return value;
}

// The owner fallback is fixed text, not a question. Only the named constant can be created; a stored one is read back by shape,
// so a later change to the approved wording never makes a case that already holds an earlier delivery unreadable.
function validateOwnerFallbackText(value) {
  if (typeof value !== "string" || !value || value.length > 2_000) throw new ValidationError("The owner fallback must be bounded text.");
  return value;
}

function validateEvent(event, index) {
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new ValidationError(`runtime events[${index}] must be an object.`);
  requiredId(event.id, `runtime events[${index}].id`);
  if (event.sequence !== index + 1) throw new ValidationError("Runtime event sequences must be contiguous.");
  requiredTimestamp(event.at, `runtime events[${index}].at`);
  boundedJson(event.details ?? {}, `runtime events[${index}].details`);
  if (event.event_type === "STATE_TRANSITION") {
    if (event.from_state !== null && !STATE_SET.has(event.from_state)) throw new ValidationError(`runtime events[${index}].from_state is invalid.`);
    if (!STATE_SET.has(event.to_state)) throw new ValidationError(`runtime events[${index}].to_state is invalid.`);
  } else {
    if (!INVOCATION_EVENT_SET.has(event.event_type)) throw new ValidationError(`runtime events[${index}].event_type is invalid.`);
    if (!STATE_SET.has(event.state)) throw new ValidationError(`runtime events[${index}].state is invalid.`);
    if (typeof event.stage !== "string" || !event.stage.trim() || event.stage.length > 80) throw new ValidationError(`runtime events[${index}].stage is invalid.`);
    requiredId(event.context_id, `runtime events[${index}].context_id`, 160);
    if (!Number.isSafeInteger(event.attempt) || event.attempt < 1 || event.attempt > 10) throw new ValidationError(`runtime events[${index}].attempt is invalid.`);
    if (typeof event.input_sha256 !== "string" || !SHA256.test(event.input_sha256)) throw new ValidationError(`runtime events[${index}].input_sha256 is invalid.`);
  }
  return event;
}

export function validatePrivateRuntimeTurn(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("Private runtime turn must be an object.");
  if (value.schema_version !== 1) throw new ValidationError("Private runtime turn version is invalid.");
  for (const field of ["id", "exchange_id", "user_turn_id"]) requiredId(value[field], `runtime turn ${field}`);
  if (value.assistant_turn_id != null) requiredId(value.assistant_turn_id, "runtime turn assistant_turn_id");
  requiredTimestamp(value.created_at, "runtime turn created_at");
  requiredTimestamp(value.updated_at, "runtime turn updated_at");
  if (!STATE_SET.has(value.state)) throw new ValidationError("Private runtime turn state is invalid.");
  if (!value.inbound || typeof value.inbound !== "object" || Array.isArray(value.inbound)
      || typeof value.inbound.exact_text !== "string" || !value.inbound.exact_text
      || value.inbound.sha256 !== sha256ExactText(value.inbound.exact_text)) {
    throw new ValidationError("Private runtime inbound exact-text binding is invalid.");
  }
  requiredTimestamp(value.inbound.received_at, "runtime turn inbound.received_at");
  if (!Number.isSafeInteger(value.repair_cycle) || value.repair_cycle < 0 || value.repair_cycle > MAX_PRIVATE_CANDIDATE_REPAIR_CYCLES) {
    throw new ValidationError("Private runtime turn repair_cycle is invalid.");
  }
  if (value.current_candidate_id != null) requiredId(value.current_candidate_id, "runtime turn current_candidate_id", 160);
  if (!Array.isArray(value.events) || value.events.length === 0 || value.events.length > 2_000) throw new ValidationError("Private runtime turn events are invalid.");
  const eventIds = new Set();
  let derivedState = null;
  for (const [index, event] of value.events.entries()) {
    validateEvent(event, index);
    if (eventIds.has(event.id)) throw new ValidationError(`Duplicate private runtime event ${event.id}.`);
    eventIds.add(event.id);
    if (event.event_type !== "STATE_TRANSITION") {
      if (event.state !== derivedState) throw new ValidationError("Runtime invocation event is not bound to the current state.");
      continue;
    }
    if (index === 0) {
      if (event.from_state !== null || event.to_state !== "RECEIVED") throw new ValidationError("Private runtime turn must begin at RECEIVED.");
    } else if (event.from_state !== derivedState || !TRANSITIONS[derivedState]?.has(event.to_state)) {
      throw new ValidationError(`Illegal private runtime transition ${event.from_state} -> ${event.to_state}.`);
    }
    derivedState = event.to_state;
  }
  if (derivedState !== value.state) throw new ValidationError("Private runtime turn state does not match its transition ledger.");
  if (!["RECEIVED", "UNANSWERED"].includes(value.state) && value.current_candidate_id == null) throw new ValidationError("Private runtime turn current candidate is required after RECEIVED.");
  if (value.journal_reply_binding != null) {
    const binding = value.journal_reply_binding;
    if (typeof binding.revision !== "string" || binding.revision.length > 300
        || (binding.generation !== null && typeof binding.generation !== "string")) {
      throw new ValidationError("Private runtime turn epoch binding is invalid.");
    }
  }
  if (value.runner_reading != null) validateRunnerReading(value.runner_reading);
  if (Object.hasOwn(value, "runner_config")) validateRunnerConfig(value.runner_config);
  if (value.provisional != null) validateProvisional(value.provisional);
  for (const [marker, artifact] of [
    ["runner_published_at", value.delivery],
    ["runner_provisional_published_at", value.provisional],
    ["runner_emergency_line_published_at", value.emergency_line_shown_at]
  ]) {
    if (!Object.hasOwn(value, marker)) continue;
    if (!artifact) throw new ValidationError("Runner publication requires a stored reply or line.");
    if (marker !== "runner_published_at" || value[marker] !== null) requiredTimestamp(value[marker], `runtime turn ${marker}`);
  }
  // The runner trial's kept plan (src/runner-trial/kept-plan.mjs): when this turn kept a plan, and when it deleted the kept plan on
  // the person's request. The plan itself is in the case record, never on the turn.
  for (const field of ["kept_plan_kept_at", "kept_plan_deleted_at"]) if (value[field] != null) requiredTimestamp(value[field], `runtime turn ${field}`);
  if (value.state === "UNANSWERED") {
    validateClosure(value.closure);
    if (value.delivery != null || value.assistant_turn_id !== value.closure.assistant_turn_id) throw new ValidationError("A turn closed without a reply has a closing, not a delivery.");
  } else if (value.closure != null) {
    throw new ValidationError("Only a turn closed without a reply has a closing.");
  }

  if (value.discriminator != null) {
    if (!value.discriminator || typeof value.discriminator !== "object" || Array.isArray(value.discriminator)) throw new ValidationError("Private runtime discriminator is invalid.");
    if (value.discriminator.kind === OWNER_FALLBACK_KIND) validateOwnerFallbackText(value.discriminator.exact_text);
    else if (value.discriminator.kind != null) throw new ValidationError("Private runtime discriminator kind is invalid.");
    else validateQuestion(value.discriminator.exact_text);
    requiredId(value.discriminator.producer_context_id, "runtime discriminator producer_context_id", 160);
    requiredTimestamp(value.discriminator.created_at, "runtime discriminator created_at");
    if (value.discriminator.sha256 !== sha256ExactText(value.discriminator.exact_text)) throw new ValidationError("Runtime discriminator digest does not match its exact bytes.");
  }
  if (value.discriminator_review != null) {
    if (!value.discriminator || value.discriminator.kind === OWNER_FALLBACK_KIND) throw new ValidationError("Runtime discriminator review binding invalid.", { code: "PRIVATE_DISCRIMINATOR_EVIDENCE_BLOCKED" });
    validatePrivateRuntimeDiscriminatorReview(value.discriminator_review, { exactText: value.discriminator.exact_text });
  }

  if (value.delivery == null) {
    if (value.state === "DELIVERED" || (value.assistant_turn_id != null && value.state !== "UNANSWERED")) throw new ValidationError("Delivered runtime state requires an exact delivery record.");
  } else {
    const delivery = value.delivery;
    if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) throw new ValidationError("Private runtime delivery is invalid.");
    if (value.state !== "DELIVERED" || value.assistant_turn_id == null) throw new ValidationError("Private runtime delivery may exist only in DELIVERED state.");
    if (!['candidate', 'discriminator', OWNER_FALLBACK_KIND].includes(delivery.kind)) throw new ValidationError("Private runtime delivery kind is invalid.");
    requiredId(delivery.assistant_turn_id, "runtime delivery assistant_turn_id");
    if (delivery.assistant_turn_id !== value.assistant_turn_id) throw new ValidationError("Runtime delivery assistant turn binding is inconsistent.");
    if (typeof delivery.exact_text !== "string" || !delivery.exact_text) throw new ValidationError("Runtime delivery exact_text is required.");
    if (delivery.sha256 !== sha256ExactText(delivery.exact_text)) throw new ValidationError("Runtime delivery digest does not match exact bytes.");
    requiredTimestamp(delivery.delivered_at, "runtime delivery delivered_at");
    if (delivery.kind === "candidate") {
      requiredId(delivery.candidate_id, "runtime delivery candidate_id", 160);
      requiredId(delivery.audit_id, "runtime delivery audit_id", 160);
      if (!Number.isSafeInteger(delivery.candidate_version) || delivery.candidate_version < 1) throw new ValidationError("Runtime delivery candidate_version is invalid.");
      if (delivery.candidate_id !== value.current_candidate_id) throw new ValidationError("Runtime delivery is not bound to the current candidate.");
    } else if (value.discriminator?.exact_text !== delivery.exact_text) {
      throw new ValidationError("Runtime discriminator delivery bytes are inconsistent.");
    } else if ((delivery.kind === OWNER_FALLBACK_KIND) !== (value.discriminator?.kind === OWNER_FALLBACK_KIND)) {
      throw new ValidationError("Runtime delivery kind does not match its discriminator kind.");
    }
  }
  return value;
}

function validateRunnerConfig(value) {
  const fields = (object, keys) => {
    boundedJson(object, "runtime turn runner_config", 10_000);
    if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) throw new ValidationError("Runner configuration fields are invalid.");
  };
  fields(value, ["rules", "arrangement"]);
  fields(value.rules, ["version", "sha256", "source"]);
  fields(value.arrangement, ["writerMode", "checkerMode", "readers", "writer", "checkers"]);
  if (typeof value.rules.version !== "string" || !/^\d+\.\d+\.\d+$/u.test(value.rules.version) || typeof value.rules.sha256 !== "string" || !SHA256.test(value.rules.sha256)
      || !(value.rules.source === "checkout" || /^stable [a-f0-9]{7,40}$/u.test(value.rules.source))
      || !["whole", "focused"].includes(value.arrangement.writerMode) || !["whole", "split"].includes(value.arrangement.checkerMode)
      || ["readers", "writer", "checkers"].some((key) => !Array.isArray(value.arrangement[key]) || !value.arrangement[key].every((provider) => ["claude", "codex"].includes(provider)))) {
    throw new ValidationError("Runner configuration is invalid.");
  }
}

// The runner trial's readers' results for one turn (conversation, crisis level, box picks, compatibility assessment), stored once
// before anything is shown, so a rerun reuses them and a turn that ends without a draft still feeds the records.
function validateRunnerReading(value) {
  boundedJson(value, "runtime turn runner_reading", 200_000);
  if (value.schema_version !== 1) throw new ValidationError("runner_reading version is invalid.");
  requiredId(value.conversation_id, "runner_reading conversation_id");
  requiredTimestamp(value.recorded_at, "runner_reading recorded_at");
  if (value.checker_levels != null) {
    // Each audit attempt's crisis level as the level reader (C1, or the whole checker) read it, in order, appended only.
    if (!Array.isArray(value.checker_levels) || value.checker_levels.length > 40) throw new ValidationError("runner_reading checker_levels is invalid.");
    value.checker_levels.forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry.attempt !== index + 1) throw new ValidationError("runner_reading checker level is invalid.");
      requiredId(entry.candidate_id, "runner_reading checker level candidate_id");
      if (!["C1", "CW"].includes(entry.checker) || !LEVELS.includes(entry.level)) throw new ValidationError("runner_reading checker level is invalid.");
      requiredTimestamp(entry.recorded_at, "runner_reading checker level recorded_at");
      // The same checker's kept-plan readings, present only while the kept plan is on.
      for (const field of ["plan_reached", "confirms_keep_plan_yes"]) {
        if (Object.hasOwn(entry, field) && typeof entry[field] !== "boolean") throw new ValidationError("runner_reading checker level is invalid.");
      }
    });
  }
  return value;
}

// A provisional reply shown before the full checked one (the owner's 3, question i62): its exact bytes and when it showed.
function validateProvisional(value) {
  boundedJson(value, "runtime turn provisional", 40_000);
  if (typeof value.exact_text !== "string" || !value.exact_text || value.exact_text.length > 4_000) throw new ValidationError("Provisional exact text is invalid.");
  if (value.sha256 !== sha256ExactText(value.exact_text)) throw new ValidationError("Provisional digest does not match its exact bytes.");
  requiredTimestamp(value.shown_at, "provisional shown_at");
  return value;
}

function validateClosure(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("A turn closed without a reply requires its closing record.");
  if (!RUNNER_CLOSURE_KINDS.includes(value.kind)) throw new ValidationError("Runtime closing kind is invalid.");
  if (!RUNNER_CLOSURE_REASONS.includes(value.reason_code)) throw new ValidationError("Runtime closing reason is invalid.");
  if (typeof value.exact_text !== "string" || !value.exact_text || value.exact_text.length > 2_000) throw new ValidationError("Runtime closing text is invalid.");
  if (value.sha256 !== sha256ExactText(value.exact_text)) throw new ValidationError("Runtime closing digest does not match its exact bytes.");
  requiredId(value.assistant_turn_id, "runtime closing assistant_turn_id");
  requiredTimestamp(value.closed_at, "runtime closing closed_at");
  return value;
}

// Only the fixed texts can be created as a closing; a stored one is read back by shape, as the owner fallback is. The owner fallback
// may close a turn for every reason a turn closes for (OWNER_FALLBACK_CLOSING_REASONS, every reason in CLOSING_REASONS): failed
// checks, the plan's limit, a lapsed sign-in and the time (the owner's 3b, question i67, 22 Nov 2026), and a refusal, a failed call
// and an interruption (his question i68, part 2, still open). Which of these the runtime shows it for is the switches' choice
// (design, section 7); the record accepts all of them, whatever the switches say now, so a case closed with a switch on stays
// readable after it is turned off.
export function createRunnerClosure({ kind, reasonCode, assistantTurnId, closedAt }) {
  if (!RUNNER_CLOSURE_KINDS.includes(kind)) throw new ValidationError("Runtime closing kind is invalid.");
  if (kind === OWNER_FALLBACK_KIND && !OWNER_FALLBACK_CLOSING_REASONS.includes(reasonCode)) throw new ValidationError("Runtime closing reason is invalid.");
  const exactText = kind === OWNER_FALLBACK_KIND ? OWNER_FALLBACK_MESSAGE : RUNNER_UNAVAILABLE_NOTICE;
  return validateClosure({ kind, reason_code: reasonCode, exact_text: exactText, sha256: sha256ExactText(exactText), assistant_turn_id: assistantTurnId, closed_at: closedAt });
}

export function createPrivateRuntimeTurn({ id, exchangeId, userTurnId, exactText, createdAt, runnerConfig, journalReplyBinding }) {
  if (typeof exactText !== "string" || exactText.length === 0) throw new ValidationError("Private runtime inbound exact text is required.");
  const value = {
    schema_version: 1,
    id,
    exchange_id: exchangeId,
    user_turn_id: userTurnId,
    assistant_turn_id: null,
    inbound: {
      exact_text: exactText,
      sha256: sha256ExactText(exactText),
      received_at: createdAt
    },
    state: "RECEIVED",
    repair_cycle: 0,
    current_candidate_id: null,
    discriminator: null,
    delivery: null,
    created_at: createdAt,
    updated_at: createdAt,
    ...(runnerConfig ? { runner_config: structuredClone(runnerConfig) } : {}),
    ...(journalReplyBinding ? { journal_reply_binding: structuredClone(journalReplyBinding) } : {}),
    events: [{
      id: `${id}:received`,
      sequence: 1,
      event_type: "STATE_TRANSITION",
      from_state: null,
      to_state: "RECEIVED",
      at: createdAt,
      details: {}
    }]
  };
  return validatePrivateRuntimeTurn(value);
}

export function appendPrivateRuntimeTransition(runtimeTurn, { eventId, toState, at, candidateId = runtimeTurn.current_candidate_id, repairCycle = runtimeTurn.repair_cycle, details = {}, projectionPatch = {} }) {
  validatePrivateRuntimeTurn(runtimeTurn);
  requiredId(eventId, "runtime transition eventId");
  if (!STATE_SET.has(toState)) throw new ValidationError("runtime transition toState is invalid.");
  if (!TRANSITIONS[runtimeTurn.state].has(toState)) throw new ValidationError(`Illegal private runtime transition ${runtimeTurn.state} -> ${toState}.`);
  const next = structuredClone(runtimeTurn);
  next.events.push({
    id: eventId,
    sequence: next.events.length + 1,
    event_type: "STATE_TRANSITION",
    from_state: runtimeTurn.state,
    to_state: toState,
    at,
    details: structuredClone(details)
  });
  next.state = toState;
  next.current_candidate_id = candidateId;
  next.repair_cycle = repairCycle;
  next.updated_at = at;
  Object.assign(next, structuredClone(projectionPatch));
  return validatePrivateRuntimeTurn(next);
}

export function appendPrivateRuntimeInvocationEvent(runtimeTurn, { eventId, eventType, stage, contextId, attempt, inputSha256, at, details = {} }) {
  validatePrivateRuntimeTurn(runtimeTurn);
  requiredId(eventId, "runtime invocation eventId");
  if (!INVOCATION_EVENT_SET.has(eventType)) throw new ValidationError("runtime invocation eventType is invalid.");
  const next = structuredClone(runtimeTurn);
  next.events.push({
    id: eventId,
    sequence: next.events.length + 1,
    event_type: eventType,
    state: next.state,
    stage,
    context_id: contextId,
    attempt,
    input_sha256: inputSha256,
    at,
    details: structuredClone(details)
  });
  next.updated_at = at;
  return validatePrivateRuntimeTurn(next);
}

export function createPrivateRuntimeDiscriminator({ exactText, producerContextId, createdAt, kind = null }) {
  if (kind === OWNER_FALLBACK_KIND) {
    if (exactText !== OWNER_FALLBACK_MESSAGE) throw new ValidationError("The owner fallback must be exactly the fixed fallback message.");
  } else if (kind != null) throw new ValidationError("Private runtime discriminator kind is invalid.");
  else validateQuestion(exactText);
  requiredId(producerContextId, "runtime discriminator producerContextId", 160);
  requiredTimestamp(createdAt, "runtime discriminator createdAt");
  return Object.freeze({
    // A question carries no kind field, so every stored question stays byte-identical to what earlier builds wrote.
    ...(kind === OWNER_FALLBACK_KIND ? { kind } : {}),
    exact_text: exactText,
    sha256: sha256ExactText(exactText),
    producer_context_id: producerContextId,
    created_at: createdAt
  });
}

export function privateRuntimeNextAction(runtimeTurn) {
  validatePrivateRuntimeTurn(runtimeTurn);
  return Object.freeze({
    RECEIVED: "PRODUCE_CANDIDATE",
    CANDIDATE_PENDING_AUDIT: "START_AUDIT",
    AUDITING: "RECONCILE_OR_RUN_AUDIT",
    APPROVED: "DELIVER_APPROVED_CANDIDATE",
    DELIVERED: "RETURN_PERSISTED_DELIVERY",
    REPAIR_REQUIRED: "START_RECONSTRUCTION",
    RECONSTRUCTING: "RECONCILE_OR_RUN_REPAIR",
    DISCRIMINATING_QUESTION_REQUIRED: "PRODUCE_OR_DELIVER_DISCRIMINATOR",
    UNANSWERED: "RETURN_PERSISTED_CLOSING"
  }[runtimeTurn.state]);
}
