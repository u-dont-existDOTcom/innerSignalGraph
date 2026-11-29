import { candidatePrompt } from "../prompts/candidate.mjs";
import { critiquePrompt } from "../prompts/critique.mjs";
import { adjudicationPrompt } from "../prompts/adjudicate.mjs";
import { realizationPrompt } from "../prompts/realize.mjs";
import { parseModelJson } from "../core/json.mjs";
import { validateCandidate, validateCritique, validateAdjudication, validateRealization } from "../schemas/validators.mjs";
import { candidateSchema, critiqueSchema, adjudicationSchema, realizationSchema } from "../schemas/json-schemas.mjs";
import { writeLedger } from "./ledger.mjs";
import { RuntimeError } from "../core/errors.mjs";
import { enforceResponseContract } from "./response-contract.mjs";
import { randomUUID } from "node:crypto";
import { rejectSupervisorRevisionInTherapyPipeline } from "./pending-reply-revision.mjs";

async function structuredCall(provider, prompt, metadata, validator, outputSchema, onProgress, privateOutput) {
  const started = Date.now();
  onProgress?.({ stage: `${metadata.stage}:${provider.id}`, status: "started", detail: provider.model });
  const raw = await provider.generate({ ...prompt, metadata, outputSchema });
  const parsed = parseModelJson(raw.text, `${provider.id} ${metadata.stage}`, { privateOutput });
  const value = validator(parsed);
  const durationMs = Date.now() - started;
  onProgress?.({ stage: `${metadata.stage}:${provider.id}`, status: "completed", detail: `${(durationMs / 1000).toFixed(1)}s` });
  return { value, raw, durationMs };
}

export async function realizeAdjudication({ context, adjudication, provider, onProgress, fixtureKey = "realization" }) {
  rejectSupervisorRevisionInTherapyPipeline(context);
  const attempts = [];
  if (context.interventionContract?.protectiveCompatibilityContract?.forceFallback === true) {
    const enforced = enforceResponseContract({ answer: "", next_question: "", realized_nodes: [] }, {
      plan: context.interventionContract,
      adjudication
    });
    return {
      value: { answer: "", next_question: "", realized_nodes: [], ...enforced },
      raw: { requestId: `deterministic-protective-fallback:${randomUUID()}` },
      durationMs: 0,
      timing: { totalMs: 0, attempts: [{ stage: "protective_fallback", durationMs: 0, provider: "deterministic", model: null }] }
    };
  }
  const modelFamily = provider.id === "anthropic" || provider.id === "venice" ? "Claude" : "OpenAI";
  let rawResult = await structuredCall(
    provider,
    realizationPrompt(context, adjudication, modelFamily),
    { stage: "realization", fixtureKey },
    validateRealization,
    realizationSchema,
    onProgress,
    context.privateModelOutput
  );
  attempts.push({ stage: "realization", durationMs: rawResult.durationMs, provider: provider.id, model: provider.model });
  let enforced = enforceResponseContract(rawResult.value, {
    plan: context.interventionContract,
    adjudication
  });

  // A selected intervention that disappears during prose realization is a
  // model-contract miss, not a reason to silently misrepresent the route.
  // Retry the renderer once with the exact missing node IDs. This adds no
  // latency when the first realization faithfully covers the plan.
  if ((!enforced.responseContract.realizationCoveragePassed || enforced.responseContract.pathPerformanceAdherencePassed === false) && !String(provider.model || "").startsWith("mock-")) {
    const retryContext = {
      ...context,
      autopilotFeedback: {
        type: "realization-coverage-retry",
        missingNodeIds: enforced.responseContract.missingRealizationNodeIds,
        requiredRepresentationPolicyMarker: enforced.responseContract.requiredRepresentationPolicyMarker ?? null,
        missingRepresentationPolicyMarker: enforced.responseContract.missingRepresentationPolicyMarker ?? false,
        unexpectedRepresentationPolicyMarkers: enforced.responseContract.unexpectedRepresentationPolicyMarkers ?? [],
        prohibitedNodeIds: enforced.responseContract.prohibitedRealizationNodeIds ?? [],
        romanceGuideReferenceDecision: enforced.responseContract.romanceGuideReferenceDecision ?? null,
        instruction: "Rewrite the response so every missing selected intervention and required representation marker is materially realized, obvious symbolic overclaims and prohibited interventions are removed, and every marker has a verbatim answer quote. Follow the path-performance switch/stop decision and deterministic romance-guide reference decision; do not paraphrase the old exercise or add an unauthorized link. Preserve the canonical question and all prior epistemic constraints."
      }
    };
    rawResult = await structuredCall(
      provider,
      realizationPrompt(retryContext, adjudication, modelFamily),
      { stage: "realization_retry", fixtureKey },
      validateRealization,
      realizationSchema,
      onProgress,
      context.privateModelOutput
    );
    attempts.push({ stage: "realization_retry", durationMs: rawResult.durationMs, provider: provider.id, model: provider.model });
    enforced = enforceResponseContract(rawResult.value, {
      plan: context.interventionContract,
      adjudication
    });
  }

  if (enforced.responseContract.pathPerformanceAdherencePassed === false) {
    throw new RuntimeError("The response did not satisfy the candidate path, readiness, or romance-reference realization contract.", { code: "PATH_PERFORMANCE_REALIZATION_BLOCKED" });
  }
  const episode = context.caseFormulation?.path_performance?.active;
  const contract = context.interventionContract;
  if (episode) episode.delivery = null;
  if (episode && enforced.responseContract.pathPerformanceAdherencePassed === true
      && ["CONTINUE", "ADJUST_DELIVERY", "SWITCH_REPRESENTATION", "REFINE"].includes(contract.pathPerformanceContract.decision)
      && contract.primaryJob?.id === (contract.pathPerformanceContract.effective_node_id ?? episode.strategy.node_id)) {
    episode.delivery = { node_id: contract.primaryJob.id, review: episode.review_count, representation: contract.pathPerformanceContract.representation?.selected ?? null, evidence: "realization_contract_passed_semantics_unverified" };
  }
  return {
    ...rawResult,
    value: { ...rawResult.value, ...enforced },
    timing: { totalMs: attempts.reduce((sum, item) => sum + item.durationMs, 0), attempts }
  };
}



function uniqueStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items.flat(Infinity)) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function compactAdjudicationPacket(context, candidate, critique) {
  const snapshot = context.caseFormulation ?? {};
  const plan = context.interventionContract ?? {};
  const hypotheses = Array.isArray(snapshot.hypotheses) ? snapshot.hypotheses : [];
  const unknowns = Array.isArray(snapshot.unknowns) ? snapshot.unknowns : [];
  const observations = Array.isArray(snapshot.direct_observations) ? snapshot.direct_observations : [];
  const rejected = uniqueStrings([
    critique.unsupported_assignments,
    critique.generic_therapy_scripts,
    critique.premature_siding,
    critique.age_or_agency_conflations,
    critique.guide_misapplications,
    plan.forbiddenOverclaims,
    plan.avoid
  ]);
  const accepted = uniqueStrings([
    critique.strongest_insights,
    candidate.proposed_intervention,
    plan.requiredNuance,
    (plan.selectedNodes ?? []).flatMap((node) => node.recommendations ?? [])
  ]);
  return {
    answer: candidate.response_draft,
    what_is_clear: uniqueStrings([
      observations.map((item) => item.statement),
      candidate.direct_observations
    ]),
    uncertainties: uniqueStrings([
      hypotheses.filter((item) => item.confidence !== "high").map((item) => item.claim),
      unknowns.map((item) => item.question),
      candidate.unresolved_questions
    ]),
    next_question: plan.nextQuestion || candidate.unresolved_questions?.[0] || "",
    accepted_insights: accepted,
    rejected_claims: rejected,
    safety_flags: uniqueStrings([
      snapshot.audit?.safety_flags ?? [],
      candidate.risk_flags,
      critique.safety_or_memory_risks
    ]),
    decision_summary: `Deep review used one Opus formulation against the deterministic ${plan.primaryJob?.title ?? "case"} plan and one independent GPT adversarial critique. Preserve the candidate's strong insights, apply every required correction, and do not reintroduce rejected claims.`
  };
}

export async function runCompactAdversarialPipeline({ context, providers, config, caseId = null, onProgress }) {
  rejectSupervisorRevisionInTherapyPipeline(context);
  const startedAt = new Date().toISOString();
  const thinker = providers.anthropic;
  const critic = providers.openai;
  const candidate = await structuredCall(
    thinker,
    candidatePrompt(context, "Anthropic"),
    { stage: "deep_analysis", fixtureKey: "candidate" },
    validateCandidate,
    candidateSchema,
    onProgress,
    context.privateModelOutput
  );
  const critique = await structuredCall(
    critic,
    critiquePrompt(context, candidate.value, "OpenAI", "Anthropic"),
    { stage: "deep_critique", fixtureKey: "critique_anthropic" },
    validateCritique,
    critiqueSchema,
    onProgress,
    context.privateModelOutput
  );
  const adjudication = compactAdjudicationPacket(context, candidate.value, critique.value);
  const renderer = providers.renderer ?? providers.anthropic;
  const realization = await realizeAdjudication({ context, adjudication, provider: renderer, onProgress });

  const result = {
    answer: realization.value.answer,
    mode: "deep-compact",
    degraded: false,
    guideVersion: context.guideManifest.version,
    providersCompleted: ["anthropic", "openai"],
    adjudicatorProvider: "deterministic-compact",
    rendererProvider: renderer.id,
    rendererModel: renderer.model,
    producerContextId: realization.raw.responseId ?? realization.raw.requestId,
    realizationContractVersion: "response-realization-v5",
    responseContract: realization.value.responseContract,
    what_is_clear: adjudication.what_is_clear,
    uncertainties: adjudication.uncertainties,
    next_question: realization.value.next_question || adjudication.next_question,
    accepted_insights: adjudication.accepted_insights,
    rejected_claims: adjudication.rejected_claims,
    safety_flags: adjudication.safety_flags,
    decision_summary: adjudication.decision_summary
  };

  const ledger = await writeLedger(config, {
    caseId,
    startedAt,
    completedAt: new Date().toISOString(),
    context,
    evidence: {
      anthropicDeepAnalysis: candidate.value,
      openaiCritique: critique.value,
      adjudication,
      realization: realization.value,
      providerMetadata: {
        thinker: { provider: thinker.id, model: thinker.model, requestId: candidate.raw.requestId },
        critic: { provider: critic.id, model: critic.model, requestId: critique.raw.requestId },
        renderer: { provider: renderer.id, model: renderer.model, requestId: realization.raw.requestId }
      }
    },
    result
  });

  return { ...result, adjudicationPacket: adjudication, decisionLedgerId: ledger.id, decisionLedgerPath: ledger.path };
}

export async function runAdversarialPipeline({ context, providers, config, caseId = null, onProgress }) {
  rejectSupervisorRevisionInTherapyPipeline(context);
  const startedAt = new Date().toISOString();
  const openaiCandidatePrompt = candidatePrompt(context, "OpenAI");
  const anthropicCandidatePrompt = candidatePrompt(context, "Anthropic");

  let candidateResults;
  try {
    candidateResults = await Promise.all([
      structuredCall(providers.openai, openaiCandidatePrompt, { stage: "candidate", fixtureKey: "candidate" }, validateCandidate, candidateSchema, onProgress, context.privateModelOutput),
      structuredCall(providers.anthropic, anthropicCandidatePrompt, { stage: "candidate", fixtureKey: "candidate" }, validateCandidate, candidateSchema, onProgress, context.privateModelOutput)
    ]);
  } catch (error) {
    if (!config.allowDegraded) throw error;
    throw new RuntimeError("Degraded mode is not implemented; adversarial review requires both providers.", {
      code: "DEGRADED_UNAVAILABLE",
      cause: error
    });
  }

  const [openaiCandidate, anthropicCandidate] = candidateResults;
  const [openaiCritique, anthropicCritique] = await Promise.all([
    structuredCall(
      providers.openai,
      critiquePrompt(context, anthropicCandidate.value, "OpenAI", "Anthropic"),
      { stage: "critique", fixtureKey: "critique_anthropic" },
      validateCritique,
      critiqueSchema,
      onProgress,
      context.privateModelOutput
    ),
    structuredCall(
      providers.anthropic,
      critiquePrompt(context, openaiCandidate.value, "Anthropic", "OpenAI"),
      { stage: "critique", fixtureKey: "critique_openai" },
      validateCritique,
      critiqueSchema,
      onProgress,
      context.privateModelOutput
    )
  ]);

  const evidence = {
    openaiCandidate: openaiCandidate.value,
    anthropicCandidate: anthropicCandidate.value,
    openaiCritiqueOfAnthropic: openaiCritique.value,
    anthropicCritiqueOfOpenAI: anthropicCritique.value
  };

  const adjudicator = providers[config.adjudicatorProvider];
  const adjudication = await structuredCall(
    adjudicator,
    adjudicationPrompt(context, evidence, config.adjudicatorProvider),
    { stage: "adjudication", fixtureKey: "adjudication" },
    validateAdjudication,
    adjudicationSchema,
    onProgress,
    context.privateModelOutput
  );

  // The renderer deliberately receives the completed reasoning packet rather than
  // being asked to rediscover the case. By default the active Anthropic model
  // realizes the response; a later benchmark can safely substitute a cheaper
  // renderer without changing formulation or planning.
  const renderer = providers.renderer ?? providers.anthropic;
  const realization = await realizeAdjudication({
    context,
    adjudication: adjudication.value,
    provider: renderer,
    onProgress
  });

  const providerMetadata = {
    openai: {
      model: providers.openai.model,
      candidateRequestId: openaiCandidate.raw.requestId,
      critiqueRequestId: openaiCritique.raw.requestId
    },
    anthropic: {
      model: providers.anthropic.model,
      candidateRequestId: anthropicCandidate.raw.requestId,
      critiqueRequestId: anthropicCritique.raw.requestId
    },
    adjudicator: {
      provider: config.adjudicatorProvider,
      model: adjudicator.model,
      requestId: adjudication.raw.requestId
    },
    renderer: {
      provider: renderer.id,
      model: renderer.model,
      requestId: realization.raw.requestId,
      contractVersion: "response-realization-v5"
    }
  };

  const result = {
    answer: realization.value.answer,
    mode: "adversarial",
    degraded: false,
    guideVersion: context.guideManifest.version,
    providersCompleted: ["openai", "anthropic"],
    adjudicatorProvider: config.adjudicatorProvider,
    rendererProvider: renderer.id,
    rendererModel: renderer.model,
    producerContextId: realization.raw.responseId ?? realization.raw.requestId,
    realizationContractVersion: "response-realization-v5",
    responseContract: realization.value.responseContract,
    what_is_clear: adjudication.value.what_is_clear,
    uncertainties: adjudication.value.uncertainties,
    next_question: realization.value.next_question || adjudication.value.next_question,
    accepted_insights: adjudication.value.accepted_insights,
    rejected_claims: adjudication.value.rejected_claims,
    safety_flags: adjudication.value.safety_flags,
    decision_summary: adjudication.value.decision_summary
  };

  const ledger = await writeLedger(config, {
    caseId,
    startedAt,
    completedAt: new Date().toISOString(),
    context,
    evidence: {
      ...evidence,
      adjudication: adjudication.value,
      realization: realization.value,
      providerMetadata
    },
    result
  });

  return {
    ...result,
    adjudicationPacket: adjudication.value,
    decisionLedgerId: ledger.id,
    decisionLedgerPath: ledger.path
  };
}
