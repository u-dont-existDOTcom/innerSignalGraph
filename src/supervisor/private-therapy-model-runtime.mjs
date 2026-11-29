import { ROLE_BELIEF_BLOCKING_CODES } from "../prompts/role-belief-integrity.mjs";
import { createHash } from "node:crypto";
import { RuntimeError, ValidationError } from "../core/errors.mjs";
import { parseModelJson } from "../core/json.mjs";
import { buildContext } from "../orchestrator/context-builder.mjs";
import { runTieredTherapyPipeline } from "../orchestrator/run-tiered-pipeline.mjs";
import { diffCaseStates, mergeRuntimeSnapshotIntoCaseState } from "../case-state/longitudinal-state.mjs";
import { assessContinuationSafety } from "../storage/private-case-continuity.mjs";
import { buildPrivateCandidateAuditInput } from "./private-candidate-audit.mjs";
import { REPAIR_INDUCED_ERROR_CHECKS } from "./private-candidate-lifecycle.mjs";
import { isDeliverableDiscriminatorQuestion } from "./private-runtime-turn-lifecycle.mjs";
import {
  OWNER_FALLBACK_KIND,
  OWNER_FALLBACK_MESSAGE,
  OWNER_FALLBACK_ROUTE_IDS,
  OWNER_FALLBACK_SAFETY_ROUTE_ID
} from "./owner-fallback-message.mjs";
import {
  privateRuntimeAuditResultSchema,
  privateRuntimeEvidenceAuditResultSchema,
  privateRuntimeRepairResultSchema,
  validatePrivateRuntimeAuditResult,
  validatePrivateRuntimeEvidenceAuditResult,
  validatePrivateRuntimeRepairResult
} from "../schemas/private-runtime.mjs";
import { privateRuntimeAuditPrompt } from "../prompts/private-runtime-audit.mjs";
import { privateRuntimeRepairPrompt } from "../prompts/private-runtime-repair.mjs";
import { assembleCanonicalCandidateText } from "./canonical-candidate-text.mjs";
import { sha256Json } from "./response-evidence-contract.mjs";
import {
  childContactViolations,
  compatibilityStateBinding,
  protectiveCompatibilityDecision,
  restrictedCompatibilityFallback
} from "../case-formulation/protective-compatibility.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");

function providerContextId(provider, raw) {
  const providerResponseId = raw?.responseId ?? raw?.requestId;
  if (typeof providerResponseId !== "string" || !providerResponseId.trim()) throw new ValidationError("Private inference provider did not return an actual response/session identifier.");
  return `context:${hash(`${provider.id}:${provider.model}:${providerResponseId}`)}`;
}

function assertPacketOnlyProvider(provider, role) {
  const isolation = provider?.privateInferenceIsolation;
  if (typeof provider?.generate !== "function" || isolation?.packetOnly !== true || isolation.freshContextPerGenerate !== true
      || isolation.tools !== false || isolation.filesystem !== false || isolation.sessionPersistence !== false) {
    throw new ValidationError(`${role} provider cannot guarantee a fresh packet-only inference context.`, { code: "PRIVATE_INFERENCE_ISOLATION_UNAVAILABLE" });
  }
}

async function generatePacketOnly(provider, { prompt, outputSchema, metadata, validate }) {
  assertPacketOnlyProvider(provider, metadata.stage);
  const raw = await provider.generate({ ...prompt, outputSchema, metadata: { ...metadata, freshContext: true }, sealed: true });
  const parsed = parseModelJson(raw.text, undefined, { privateOutput: true });
  const value = validate(parsed);
  return {
    value,
    contextId: providerContextId(provider, raw),
    providerReceipt: {
      provider: provider.id,
      model: provider.model,
      response_id: raw.responseId ?? raw.requestId,
      isolation: structuredClone(provider.privateInferenceIsolation)
    }
  };
}

function evidenceInclusion(responseEvidence) {
  if (!responseEvidence) return {};
  if (sha256Json(responseEvidence.view) !== responseEvidence.viewSha256
      || responseEvidence.view.snapshot_id !== responseEvidence.snapshot.id
      || responseEvidence.view.snapshot_sha256 !== responseEvidence.snapshot.snapshot_sha256) {
    throw new ValidationError("Response evidence inclusion invalid.", { code: "RESPONSE_EVIDENCE_INVALID" });
  }
  return { responseEvidenceInclusion: { snapshot_id: responseEvidence.snapshot.id, snapshot_sha256: responseEvidence.snapshot.snapshot_sha256, view_sha256: responseEvidence.viewSha256 } };
}

export function responseEvidenceFailures(audit) {
  const review = audit?.response_evidence?.review;
  if (!review) return [];
  return [
    ...review.items.filter((item) => item.source_incompatible || ["unsupported", "contradicted"].includes(item.assessment))
      .map((item) => ({ dimension: item.dimension, candidate_quote: item.candidate_quote, assessment: item.assessment, reason: item.reason, source_ids: item.source_ids })),
    ...review.missing_material_history.map((item) => structuredClone(item))
  ];
}

function sealAuditPacket(input, journalEvidence = null, responseEvidence = null) {
  return Object.freeze({
    schema_version: 1,
    role: "AUTHORIZED_PRIVATE_CANDIDATE_AUDIT",
    candidate_binding: Object.freeze({
      id: input.candidate_id,
      version: input.candidate_version,
      status: input.candidate_status,
      parent_candidate_id: input.candidate_parent_candidate_id
    }),
    candidate_response: input.candidate_response,
    constitution_ref: input.constitution_ref,
    case_state: input.case_state,
    last_state_diff: input.last_state_diff,
    recent_verbatim: input.recent_verbatim,
    targeted_older_evidence: input.targeted_older_evidence,
    current_episode: input.current_episode,
    trajectory_digest: input.trajectory_digest ?? null,
    binding_rule: input.binding_rule,
    reconstruction_audit_required: input.reconstruction_audit_required,
    repair_induced_error_checks: input.repair_induced_error_checks,
    instructions: input.instructions,
    ...(responseEvidence ? { response_evidence: structuredClone(responseEvidence.view) }
      : journalEvidence ? { journal_evidence: structuredClone(journalEvidence.packet), journal_evidence_sha256: journalEvidence.sha256 } : {}),
    disclosure_manifest: Object.freeze({
      exact_candidate_included: true,
      authorized_case_context_included: true,
      producer_hidden_reasoning_included: false,
      producer_trace_included: false,
      repair_rationale_history_included: false,
      prior_verdicts_included: false,
      tools_available: false,
      filesystem_available: false,
      // The digest and the risk record come from the stored case, computed in code. They are inside the case's existing audit
      // packet and go to no recipient that did not already receive it.
      trajectory_digest_included: input.trajectory_digest != null,
      trajectory_digest_computed_in_code_without_model: true,
      self_directed_risk_record_included: input.trajectory_digest?.self_directed_risk != null,
      ...(responseEvidence ? { response_evidence_included: true, response_evidence_view_included: true } : {})
    })
  });
}

// The fixed fallback as a discriminator result: its own kind, the fixed text, and a receipt that says no model wrote it.
function ownerFallbackDiscriminator({ attemptContextId, runtimeTurn }) {
  return {
    kind: OWNER_FALLBACK_KIND,
    exactText: OWNER_FALLBACK_MESSAGE,
    contextId: `context:${hash(`deterministic-owner-fallback:${attemptContextId}:${runtimeTurn.id}`)}`,
    providerReceipt: { provider: "deterministic-owner-fallback", model: null, response_id: attemptContextId, isolation: { packetOnly: true, freshContextPerGenerate: true, tools: false, filesystem: false, sessionPersistence: false } }
  };
}

function directAuditAccess(privateCaseSource) {
  if (typeof privateCaseSource.loadPrivateRuntimeCase === "function") return privateCaseSource;
  return {
    async loadCaseContext(caseId, _authContext, options) {
      const context = await privateCaseSource.loadCaseContext(caseId, options);
      return { ...context, continuation_safety: assessContinuationSafety(context) };
    }
  };
}

async function loadRuntimeCase(privateCaseSource, caseId, authContext) {
  if (typeof privateCaseSource.loadPrivateRuntimeCase === "function") return privateCaseSource.loadPrivateRuntimeCase(caseId, authContext);
  return privateCaseSource.loadOrCreate(caseId);
}

export function createPrivateTherapyModelRuntime({ privateCaseSource, providers, config } = {}) {
  if (!privateCaseSource || !providers || !config) throw new ValidationError("Private therapy model runtime requires case source, providers, and config.");
  const auditProvider = providers.privateAuditor ?? providers.anthropic;
  const repairProvider = providers.privateRepairer ?? providers.renderer ?? providers.anthropic;
  // The fixed fallback message is written only when INNER_SIGNAL_OWNER_FALLBACK is on (loadConfig reads it into config; off by default,
  // and off for any config that does not carry it). Reading a saved fallback never depends on this: the validators and the store accept
  // owner_fallback whatever the setting. Fixed at construction, so one runtime behaves the same way for its whole life.
  const ownerFallbackEnabled = config.ownerFallbackEnabled === true;

  return Object.freeze({
    // `inboundAlreadyRecorded` is for a caller whose inbound client message is already the newest stored user turn, as it is when a
    // supervisor asks for a draft; the runtime's own turns commit their inbound later, so they leave it off.
    async produceCandidate({ caseId, runtimeTurn, userInput, journalEvidence = null, responseEvidence = null, authContext, attemptContextId, inboundAlreadyRecorded = false }) {
      const inclusion = evidenceInclusion(responseEvidence);
      const record = await loadRuntimeCase(privateCaseSource, caseId, authContext);
      const previousCaseState = record.case_state;
      const context = await buildContext({
        caseId,
        userMessage: runtimeTurn.inbound.exact_text,
        recentTranscriptEntries: inboundAlreadyRecorded ? record.raw_transcript.filter((turn) => turn.id !== runtimeTurn.user_turn_id) : record.raw_transcript,
        durableCaseState: previousCaseState,
        trackerEntries: record.tracker_entries
      }, { ...config, ledgerMode: "off", devAutomationEnabled: false }, { currentTurnAt: runtimeTurn.inbound.received_at });
      const result = await runTieredTherapyPipeline({
        context: {
          ...context,
          privateModelOutput: true,
          ...(responseEvidence ? { response_evidence: structuredClone(responseEvidence.view) } : journalEvidence ? {
            journal_evidence: structuredClone(journalEvidence.packet),
            journal_evidence_sha256: journalEvidence.sha256
          } : {})
        },
        providers,
        config: { ...config, ledgerMode: "off", devAutomationEnabled: false },
        processingMode: userInput.processingMode ?? config.therapyProcessingMode ?? "auto"
      });
      if (typeof result.producerContextId !== "string" || !result.producerContextId.trim()) throw new ValidationError("Therapy candidate lacks final renderer session provenance.");
      const producerContextId = `context:${hash(`${result.rendererProvider}:${result.rendererModel}:${result.producerContextId}`)}`;
      const caseState = mergeRuntimeSnapshotIntoCaseState(previousCaseState, result.caseFormulation, {
        turnId: runtimeTurn.user_turn_id,
        recordedAt: runtimeTurn.inbound.received_at,
        interventionContract: result.interventionContract
      });
      return {
        ...inclusion,
        exactText: assembleCanonicalCandidateText(result),
        contextId: producerContextId,
        ...(responseEvidence ? { providerReceipt: { provider: result.rendererProvider, model: result.rendererModel, response_id: result.producerContextId } } : {}),
        caseState,
        stateDiff: diffCaseStates(previousCaseState, caseState),
        result: {
          mode: result.mode,
          processingTier: result.processingTier,
          routingReason: result.routingReason,
          graphBundleVersion: result.graphBundleVersion,
          caseFormulation: result.caseFormulation,
          interventionContract: result.interventionContract,
          responseContract: result.responseContract,
          processingMs: result.processingMs,
          producerAttemptContextId: attemptContextId,
          compatibilityBinding: compatibilityStateBinding(caseState.protective_compatibility ?? null)
        }
      };
    },

    async auditCandidate({ caseId, candidateId, journalEvidence = null, responseEvidence = null, authContext, attemptContextId }) {
      const inclusion = evidenceInclusion(responseEvidence);
      const auditInput = await buildPrivateCandidateAuditInput({
        caseAccessService: directAuditAccess(privateCaseSource),
        caseId,
        candidateId,
        authContext
      });
      const packet = sealAuditPacket(auditInput, journalEvidence, responseEvidence);
      const generated = await generatePacketOnly(auditProvider, {
        prompt: privateRuntimeAuditPrompt(packet),
        outputSchema: responseEvidence ? privateRuntimeEvidenceAuditResultSchema : privateRuntimeAuditResultSchema,
        metadata: { stage: "private_candidate_audit", fixtureKey: "private_candidate_audit", attemptContextId },
        validate: (value) => responseEvidence
          ? validatePrivateRuntimeEvidenceAuditResult(value, { reconstructed: auditInput.reconstruction_audit_required, candidateText: auditInput.candidate_response, snapshot: responseEvidence.snapshot })
          : validatePrivateRuntimeAuditResult(value, { reconstructed: auditInput.reconstruction_audit_required })
      });
      return {
        ...inclusion,
        value: generated.value,
        contextId: generated.contextId,
        providerReceipt: generated.providerReceipt,
        disclosureManifest: packet.disclosure_manifest
      };
    },

    async repairCandidate({ caseId, candidate, journalEvidence = null, responseEvidence = null, authContext, attemptContextId }) {
      const inclusion = evidenceInclusion(responseEvidence);
      const context = await directAuditAccess(privateCaseSource).loadCaseContext(caseId, authContext, {
        candidateId: candidate.id,
        requireContinuationSafe: true,
        requireAuditScope: true,
        forReplyCheck: true,
        episodePolicy: { requireCompleteEpisode: true }
      });
      const failedAudit = candidate.audit_history.at(-1);
      if (!failedAudit || failedAudit.verdict !== "fail") throw new ValidationError("Private runtime repair requires the exact failed audit.");
      const packet = Object.freeze({
        schema_version: 1,
        role: "AUTHORIZED_PRIVATE_CANDIDATE_REPAIR",
        candidate_binding: { id: candidate.id, version: candidate.version, parent_candidate_id: candidate.parent_candidate_id, repair_cycle: candidate.repair_cycle },
        failed_candidate_response: candidate.exact_text,
        // Record-only findings are kept in the audit history for review and do not reach the repair writer.
        binding_audit: { id: failedAudit.id, candidate_id: failedAudit.candidate_id, candidate_version: failedAudit.candidate_version, findings: Array.isArray(failedAudit.findings) ? failedAudit.findings.filter((finding) => finding.record_only !== true) : failedAudit.findings },
        constitution_ref: context.constitution_ref,
        case_state: context.case_state,
        last_state_diff: context.last_state_diff,
        recent_verbatim: context.recent_verbatim,
        targeted_older_evidence: context.targeted_older_evidence,
        current_episode: context.current_episode,
        repair_induced_error_checks: REPAIR_INDUCED_ERROR_CHECKS,
        ...(responseEvidence ? { response_evidence: structuredClone(responseEvidence.view), response_evidence_failures: responseEvidenceFailures(failedAudit) }
          : journalEvidence ? { journal_evidence: structuredClone(journalEvidence.packet), journal_evidence_sha256: journalEvidence.sha256 } : {}),
        disclosure_manifest: { producer_hidden_reasoning_included: false, provider_trace_included: false, tools_available: false, filesystem_available: false }
      });
      const generated = await generatePacketOnly(repairProvider, {
        prompt: privateRuntimeRepairPrompt(packet),
        outputSchema: privateRuntimeRepairResultSchema,
        metadata: { stage: "private_candidate_repair", fixtureKey: "private_candidate_repair", attemptContextId },
        validate: validatePrivateRuntimeRepairResult
      });
      const compatibility = protectiveCompatibilityDecision(null, context.case_state?.protective_compatibility ?? null);
      if (compatibility.gate !== "NOT_BLOCKED" && childContactViolations(generated.value.exact_text).length) {
        throw new ValidationError("Private repair attempted to reintroduce child contact while the compatibility gate is restricted.", { code: "PROTECTIVE_COMPATIBILITY_REPAIR_BLOCKED" });
      }
      return { exactText: generated.value.exact_text, contextId: generated.contextId, providerReceipt: generated.providerReceipt, ...inclusion };
    },

    async reviewFallbackQuestion({ caseId, runtimeTurn, exactText, responseEvidence, authContext, attemptContextId }) {
      const inclusion = evidenceInclusion(responseEvidence);
      if (!responseEvidence) throw new ValidationError("Response evidence required.", { code: "RESPONSE_EVIDENCE_REQUIRED" });
      // Reuse the same authorized packet builder, substituting only the exact question and its binding.
      const access = directAuditAccess(privateCaseSource);
      const input = await buildPrivateCandidateAuditInput({ caseAccessService: {
        async loadCaseContext(...args) {
          const context = await access.loadCaseContext(...args);
          return { ...context, candidate_response: { id: runtimeTurn.id, version: 1, status: "pending_audit", parent_candidate_id: null, exact_text: exactText } };
        }
      }, caseId, candidateId: runtimeTurn.current_candidate_id, authContext });
      const packet = { ...sealAuditPacket(input, null, responseEvidence), candidate_binding: { kind: "fallback_question", runtime_turn_id: runtimeTurn.id, sha256: hash(exactText) } };
      const generated = await generatePacketOnly(auditProvider, {
        prompt: privateRuntimeAuditPrompt(packet), outputSchema: privateRuntimeEvidenceAuditResultSchema,
        metadata: { stage: "private_discriminator_review", fixtureKey: "private_candidate_audit", attemptContextId },
        validate: (value) => validatePrivateRuntimeEvidenceAuditResult(value, { candidateText: exactText, snapshot: responseEvidence.snapshot })
      });
      return { ...generated, ...inclusion };
    },

    async produceDiscriminator({ caseId, runtimeTurn, authContext, attemptContextId, evidenceReviewFailed = false }) {
      const record = await loadRuntimeCase(privateCaseSource, caseId, authContext);
      const currentCandidate = record.candidate_responses?.find((candidate) => candidate.id === runtimeTurn.current_candidate_id);
      const unresolved = currentCandidate?.audit_history?.at(-1)?.findings ?? [];
      const roleBeliefHold = unresolved.some((finding) => finding.unresolved !== false
        && ["substantive", "high"].includes(finding.severity)
        && ROLE_BELIEF_BLOCKING_CODES.includes(finding.code));
      // The fixed fallback is considered only while the setting is on, and only for a route in OWNER_FALLBACK_ROUTE_IDS. The route is the
      // turn's own (the episode's active step, then its route), never suicidal_state or any other variable, so a calm turn, an
      // approved candidate and every other route are unaffected. With the setting off `route` stays null, `ownerFallbackRoute` is false,
      // and every line below is what it was before the fallback existed.
      const route = ownerFallbackEnabled ? (record.case_state?.current_episode?.active_step ?? record.case_state?.current_episode?.route ?? null) : null;
      const ownerFallbackRoute = ownerFallbackEnabled && OWNER_FALLBACK_ROUTE_IDS.includes(route);
      if (evidenceReviewFailed) {
        if (ownerFallbackRoute) return ownerFallbackDiscriminator({ attemptContextId, runtimeTurn });
        throw new RuntimeError("The discriminating question could not pass response evidence review. Nothing was delivered.", { code: "PRIVATE_DISCRIMINATOR_EVIDENCE_BLOCKED" });
      }
      if (roleBeliefHold) {
        // On the four risk routes the fixed text is delivered instead of leaving the turn unfinished: it carries no claim about a role or
        // a belief, so the finding cannot reach the person through it. On every other route, and with the setting off, the block is as it was.
        if (ownerFallbackRoute) return ownerFallbackDiscriminator({ attemptContextId, runtimeTurn });
        throw new ValidationError("A role or belief integrity finding remains unresolved; unaudited fallback delivery is blocked.", {
          code: "PRIVATE_DISCRIMINATOR_ROLE_BELIEF_BLOCKED"
        });
      }
      const compatibility = protectiveCompatibilityDecision(null, record.case_state.protective_compatibility ?? null);
      const currentQuestion = record.case_state.current_episode?.next_question;
      const question = compatibility.gate !== "NOT_BLOCKED" && childContactViolations(currentQuestion).length
        ? restrictedCompatibilityFallback(compatibility).next_question
        : currentQuestion;
      // Here the audit loop has ended, after the second failed repair, without a reply that can be sent. On three of the four routes the
      // unaudited stored question is never sent. The safety-orientation route keeps it when it can be sent, and has the fallback only
      // when no sendable question exists (where nothing was delivered before).
      if (ownerFallbackRoute) {
        const questionCanBeSent = typeof question === "string" && question.trim() && isDeliverableDiscriminatorQuestion(question.trim());
        if (route !== OWNER_FALLBACK_SAFETY_ROUTE_ID || !questionCanBeSent) return ownerFallbackDiscriminator({ attemptContextId, runtimeTurn });
      }
      if (typeof question !== "string" || !question.trim()) {
        throw new ValidationError("The current episode has no authorized discriminating question; delivery remains blocked.", { code: "PRIVATE_DISCRIMINATOR_UNAVAILABLE" });
      }
      return {
        exactText: question.trim(),
        contextId: `context:${hash(`deterministic-discriminator:${attemptContextId}:${runtimeTurn.id}`)}`,
        providerReceipt: { provider: "deterministic-current-episode", model: null, response_id: attemptContextId, isolation: { packetOnly: true, freshContextPerGenerate: true, tools: false, filesystem: false, sessionPersistence: false } }
      };
    }
  });
}
