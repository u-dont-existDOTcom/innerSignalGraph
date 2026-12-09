import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeError } from "./errors.mjs";
import { readOnOffSetting, readResponseEvidenceSetting } from "./on-off-setting.mjs";
import { RUNNER_RULES_ROOT, RUNNER_TRIAL_DIR, RUNNER_CLAUDE_CONFIG_DIR, RUNNER_FEEDBACK_LINK_SETTING, RUNNER_FIXED_MESSAGE_ON_ANY_FAILURE_SETTING, RUNNER_FIXED_MESSAGE_ON_FAILURE_SETTING, RUNNER_KEPT_PLAN_SETTING, RUNNER_LAUNCHER_SETTING, RUNNER_NUMBER_NOW_SETTING, RUNNER_TRIAL_CASE_ID_SETTING, RUNNER_TRIAL_SETTING, RUNNER_TRIAL_SETTINGS_FILE, readRunnerFeedbackLinkSwitch, readRunnerFixedMessageOnAnyFailureSwitch, readRunnerFixedMessageOnFailureSwitch, readRunnerKeptPlanSwitch, readRunnerLauncherSwitch, readRunnerNumberNowSwitch, readRunnerTrialCaseId, readRunnerTrialSwitch } from "../runner-trial/switch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(here, "../..");

function booleanEnv(environment, name, fallback = false) {
  const value = environment[name];
  if (value == null || value === "") return fallback;
  if (["1", "true", "yes", "on"].includes(value.toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(value.toLowerCase())) return false;
  throw new RuntimeError(`${name} must be true or false.`, { code: "BAD_CONFIG" });
}

// The fixed fallback message for the four risk routes (see src/supervisor/owner-fallback-message.mjs). Off unless this is turned on, and
// read exactly as INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS is: absent or blank is off, and a value that is not true or false stops startup.
export const OWNER_FALLBACK_SETTING = "INNER_SIGNAL_OWNER_FALLBACK";

function ownerFallbackEnabled(environment) {
  const reading = readOnOffSetting(environment[OWNER_FALLBACK_SETTING]);
  if (reading === null) throw new RuntimeError(`${OWNER_FALLBACK_SETTING} must be true or false.`, { code: "BAD_CONFIG" });
  return reading;
}

function integerEnv(environment, name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = environment[name];
  const value = raw == null || raw === "" ? fallback : Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RuntimeError(`${name} must be an integer from ${min} to ${max}.`, { code: "BAD_CONFIG" });
  }
  return value;
}

function listEnv(environment, name, fallback = []) {
  const raw = environment[name];
  if (raw == null || raw.trim() === "") return fallback;
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

function nonBlankEnv(environment, name, fallback) {
  const value = environment[name];
  return value == null || value.trim() === "" ? fallback : value.trim();
}

export function readAnthropicWorkspaceId(value) {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || !/^wrkspc_[A-Za-z0-9]+$/u.test(value)) {
    throw new RuntimeError("ANTHROPIC_WORKSPACE_ID has an invalid format.", { code: "BAD_CONFIG" });
  }
  return value;
}

export function readSupervisorTransport(environment = process.env) {
  const transport = environment.INNER_SIGNAL_SUPERVISOR_TRANSPORT ?? "anthropic";
  if (transport !== "anthropic" && transport !== "venice") {
    throw new RuntimeError("INNER_SIGNAL_SUPERVISOR_TRANSPORT must be anthropic or venice.", { code: "BAD_SUPERVISOR_TRANSPORT" });
  }
  return transport;
}

// `providers` names the model providers the caller will use (both by default): API mode needs only their keys, and the
// Fable gate applies only when Claude is among them, so a run that uses one provider isn't stopped by the other's setup.
export function loadConfig(overrides = {}, { providers = ["openai", "anthropic"], environment = process.env } = {}) {
  const resolvedMode = overrides.mode ?? environment.INNER_SIGNAL_MODE ?? "mock";
  const config = {
    mode: resolvedMode,

    codexCommand: environment.CODEX_COMMAND ?? "codex",
    claudeCommand: environment.CLAUDE_COMMAND ?? "claude",
    openaiModel: nonBlankEnv(environment, "OPENAI_MODEL", resolvedMode === "api" ? "gpt-5.6" : "gpt-5.6-sol"),
    anthropicModel: nonBlankEnv(environment, "ANTHROPIC_MODEL", resolvedMode === "api" ? "claude-fable-5" : "claude-opus-5"),
    anthropicEscalationModel: nonBlankEnv(environment, "ANTHROPIC_ESCALATION_MODEL", "claude-fable-5"),
    responseRendererModel: nonBlankEnv(environment, "RESPONSE_RENDERER_MODEL", resolvedMode === "api" ? nonBlankEnv(environment, "ANTHROPIC_MODEL", "claude-opus-5") : "claude-sonnet-4-6"),
    codexReasoningEffort: environment.CODEX_REASONING_EFFORT ?? "high",
    claudeEffort: environment.CLAUDE_EFFORT ?? "high",
    openaiModelFallbacks: listEnv(environment, "OPENAI_MODEL_FALLBACKS", []),
    anthropicModelFallbacks: listEnv(environment, "ANTHROPIC_MODEL_FALLBACKS", []),
    allowClaudeFableUsage: booleanEnv(environment, "ALLOW_CLAUDE_FABLE_USAGE", false),
    cliIsolateConfig: booleanEnv(environment, "CLI_ISOLATE_CONFIG", true),
    cliWorkingDirectory: path.resolve(projectRoot, environment.CLI_WORKING_DIRECTORY ?? "."),

    openaiApiKey: environment.OPENAI_API_KEY ?? "",
    anthropicApiKey: environment.ANTHROPIC_API_KEY ?? "",
    acknowledgeProviderRetention: booleanEnv(environment, "ACKNOWLEDGE_PROVIDER_RETENTION", false),

    adjudicatorProvider: environment.ADJUDICATOR_PROVIDER ?? "openai",
    hypnosisWriterProvider: environment.HYPNOSIS_WRITER_PROVIDER ?? "anthropic",
    hypnosisReviewerProvider: environment.HYPNOSIS_REVIEWER_PROVIDER ?? "openai",
    hypnosisRepairProvider: environment.HYPNOSIS_REPAIR_PROVIDER ?? "anthropic",
    hypnosisFinalReviewerProvider: environment.HYPNOSIS_FINAL_REVIEWER_PROVIDER ?? "openai",
    allowDegraded: booleanEnv(environment, "ALLOW_DEGRADED", false),
    ledgerMode: environment.LEDGER_MODE ?? "redacted",
    ledgerDir: path.resolve(projectRoot, environment.LEDGER_DIR ?? "./ledgers"),
    requestTimeoutMs: integerEnv(environment, "REQUEST_TIMEOUT_MS", 900000, { min: 1000, max: 3600000 }),
    privateRuntimeInvocationAttempts: integerEnv(environment, "PRIVATE_RUNTIME_INVOCATION_ATTEMPTS", 2, { min: 1, max: 3 }),
    ownerFallbackEnabled: ownerFallbackEnabled(environment),
    // The runner trial (src/runner-trial/settings.mjs): off unless switched on. The two paths are passed on as given and checked
    // only when the trial is built, so they matter only while it is on.
    runnerTrialEnabled: readRunnerTrialSwitch(environment[RUNNER_TRIAL_SETTING]),
    // The plan kept for next time (src/runner-trial/kept-plan.mjs): its own switch, off unless switched on, and meaningful only
    // while the runner trial is on.
    runnerKeptPlanEnabled: readRunnerKeptPlanSwitch(environment[RUNNER_KEPT_PLAN_SETTING]),
    // The emergency number at once for what the crisis section sends there now though the person hasn't said they've acted
    // (src/runner-trial/runtime.mjs, design section 9b): its own switch, off unless switched on, and meaningful only while the
    // runner trial is on.
    runnerNumberNowEnabled: readRunnerNumberNowSwitch(environment[RUNNER_NUMBER_NOW_SETTING]),
    // The owner's fixed message also when the plan's limit, a lapsed sign-in or the time ends a turn in a conversation about wanting
    // to die or getting safe (src/runner-trial/runtime.mjs, design section 7): its own switch, off unless switched on, and meaningful
    // only while the runner trial and INNER_SIGNAL_OWNER_FALLBACK are both on.
    runnerFixedMessageOnFailureEnabled: readRunnerFixedMessageOnFailureSwitch(environment[RUNNER_FIXED_MESSAGE_ON_FAILURE_SETTING]),
    // The owner's fixed message after every failure in such a conversation (a refusal, any other failed call and an interruption
    // too; his question i68, part 2; design, section 7): its own switch, off unless switched on, and meaningful only while the runner
    // trial, INNER_SIGNAL_OWNER_FALLBACK and INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_FAILURE are all on.
    runnerFixedMessageOnAnyFailureEnabled: readRunnerFixedMessageOnAnyFailureSwitch(environment[RUNNER_FIXED_MESSAGE_ON_ANY_FAILURE_SETTING]),
    // The trial page's link to the feedback page: its own switch, off until that page is released.
    runnerFeedbackLinkEnabled: readRunnerFeedbackLinkSwitch(environment[RUNNER_FEEDBACK_LINK_SETTING]),
    // Whether the trial's server was started by the icon's launcher, with its IPC channel (scripts/runner-launcher.mjs): off unless
    // switched on, and meaningful only while the runner trial is on. The server then offers the page Restart and Stop.
    runnerLauncherEnabled: readRunnerLauncherSwitch(environment[RUNNER_LAUNCHER_SETTING]),
    // The case the trial's page uses (the one the trial vault's credentials grant), or null; a value of another form stops startup.
    runnerTrialCaseId: readRunnerTrialCaseId(environment[RUNNER_TRIAL_CASE_ID_SETTING]),
    runnerRulesRoot: nonBlankEnv(environment, RUNNER_RULES_ROOT, null),
    runnerTrialDir: nonBlankEnv(environment, RUNNER_TRIAL_DIR, null),
    runnerTrialSettingsPath: nonBlankEnv(environment, RUNNER_TRIAL_SETTINGS_FILE, null),
    runnerClaudeConfigDir: nonBlankEnv(environment, RUNNER_CLAUDE_CONFIG_DIR, null),
    responseEvidenceEnforced: readResponseEvidenceSetting(environment),
    entitlementTimeoutMs: integerEnv(environment, "ENTITLEMENT_TIMEOUT_MS", 300000, { min: 1000, max: 3600000 }),
    guidePacketHeartbeatMs: integerEnv(environment, "GUIDE_PACKET_HEARTBEAT_MS", 5000, { min: 250, max: 60000 }),
    guidePacketStaleMs: integerEnv(environment, "GUIDE_PACKET_STALE_MS", 30000, { min: 1000, max: 3600000 }),
    maxOutputTokens: integerEnv(environment, "MAX_OUTPUT_TOKENS", 12000, { min: 256, max: 128000 }),
    guideExcerptMaxChars: integerEnv(environment, "GUIDE_EXCERPT_MAX_CHARS", 18000, { min: 2000, max: 100000 }),
    autopilotMaxHypnosisAttempts: integerEnv(environment, "AUTOPILOT_MAX_HYPNOSIS_ATTEMPTS", 3, { min: 1, max: 8 }),
    autopilotPrimaryHypnosisAttempts: integerEnv(environment, "AUTOPILOT_PRIMARY_HYPNOSIS_ATTEMPTS", 1, { min: 1, max: 8 }),
    autopilotEscalateToFable: booleanEnv(environment, "AUTOPILOT_ESCALATE_TO_FABLE", true),
    autopilotUseStructuredRenderer: booleanEnv(environment, "AUTOPILOT_USE_STRUCTURED_RENDERER", true),
    therapyProcessingMode: environment.THERAPY_PROCESSING_MODE ?? "auto",
    autopilotRunA001: booleanEnv(environment, "AUTOPILOT_RUN_A001", true),
    autopilotRunRuntimeSmoke: booleanEnv(environment, "AUTOPILOT_RUN_RUNTIME_SMOKE", true),
    autopilotRunWebSmoke: booleanEnv(environment, "AUTOPILOT_RUN_WEB_SMOKE", true),
    autopilotLaunchApp: booleanEnv(environment, "AUTOPILOT_LAUNCH_APP", true),
    autopilotDiagnoseFailures: booleanEnv(environment, "AUTOPILOT_DIAGNOSE_FAILURES", true),
    autopilotReuseCheckpoints: booleanEnv(environment, "AUTOPILOT_REUSE_CHECKPOINTS", true),
    devAutomationEnabled: booleanEnv(environment, "DEV_AUTOMATION_ENABLED", resolvedMode === "cli"),
    devAutoRepair: booleanEnv(environment, "DEV_AUTO_REPAIR", true),
    devAutoPromoteRestorative: booleanEnv(environment, "DEV_AUTO_PROMOTE_RESTORATIVE", true),
    devRepairModel: environment.DEV_REPAIR_MODEL ?? "claude-opus-5",
    devEscalationModel: environment.DEV_ESCALATION_MODEL ?? "claude-fable-5",
    devReviewModel: nonBlankEnv(environment, "DEV_REVIEW_MODEL", nonBlankEnv(environment, "OPENAI_MODEL", "gpt-5.6-sol")),
    devReviewTimeoutMs: integerEnv(environment, "DEV_REVIEW_TIMEOUT_MS", 180000, { min: 1000, max: 3600000 }),
    devReviewExtendedTimeoutMs: integerEnv(environment, "DEV_REVIEW_EXTENDED_TIMEOUT_MS", 600000, { min: 1000, max: 3600000 }),
    devLiveRegressionAttempts: integerEnv(environment, "DEV_LIVE_REGRESSION_ATTEMPTS", 2, { min: 1, max: 5 }),
    devLiveRegressionTimeoutMs: integerEnv(environment, "DEV_LIVE_REGRESSION_TIMEOUT_MS", 900000, { min: 1000, max: 3600000 }),
    devMaxRepairCycles: integerEnv(environment, "DEV_MAX_REPAIR_CYCLES", 2, { min: 1, max: 4 }),
    devSupervisorMaxRecoveries: integerEnv(environment, "DEV_SUPERVISOR_MAX_RECOVERIES", 2, { min: 0, max: 6 }),
    devWorkerPollMs: integerEnv(environment, "DEV_WORKER_POLL_MS", 3000, { min: 500, max: 60000 }),
    devSlowResponseMs: integerEnv(environment, "DEV_SLOW_RESPONSE_MS", 180000, { min: 10000, max: 3600000 }),
    devCandidateRoot: path.resolve(projectRoot, environment.DEV_CANDIDATE_ROOT ?? "./.inner-signal-autopilot/development-candidates"),
    devJobRoot: path.resolve(projectRoot, environment.DEV_JOB_ROOT ?? "./.inner-signal-autopilot/development-jobs"),
    devPromotionMarker: path.resolve(projectRoot, environment.DEV_PROMOTION_MARKER ?? "./.inner-signal-autopilot/promotion-ready.json"),
    autopilotStateDir: path.resolve(projectRoot, environment.AUTOPILOT_STATE_DIR ?? "./.inner-signal-autopilot"),
    // Null selects the current source from guideManifestPath; explicit paths remain overrides.
    guidePath: null,
    somaticGuidePath: null,
    guideManifestPath: path.join(projectRoot, "guides/manifest.json"),
    guideGraphBundlePath: path.join(projectRoot, "guide-graphs/compiled/bundle.json"),
    guidePacketRoot: path.resolve(projectRoot, environment.GUIDE_PACKET_ROOT ?? "./.inner-signal-autopilot/guide-packets"),
    port: integerEnv(environment, "PORT", 8787, { min: 1, max: 65535 }),
    ...overrides
  };

  config.anthropicWorkspaceId = resolvedMode !== "cli" && providers.includes("anthropic")
    ? readAnthropicWorkspaceId(overrides.anthropicWorkspaceId ?? environment.ANTHROPIC_WORKSPACE_ID)
    : "";

  if (Object.hasOwn(overrides, "autopilotStateDir")
      && !Object.hasOwn(overrides, "guidePacketRoot")
      && !String(environment.GUIDE_PACKET_ROOT ?? "").trim()) {
    config.guidePacketRoot = path.join(config.autopilotStateDir, "guide-packets");
  }

  if (typeof config.responseEvidenceEnforced !== "boolean") throw new RuntimeError("INNER_SIGNAL_RESPONSE_EVIDENCE must be true or false.", { code: "BAD_CONFIG" });
  if (config.therapyProcessingMode === "adversarial") config.therapyProcessingMode = "deep";
  if (config.guidePacketStaleMs <= config.guidePacketHeartbeatMs) {
    throw new RuntimeError("GUIDE_PACKET_STALE_MS must be greater than GUIDE_PACKET_HEARTBEAT_MS.", { code: "BAD_CONFIG" });
  }
  if (!["auto", "fast", "reviewed", "deep", "forensic"].includes(config.therapyProcessingMode)) {
    throw new RuntimeError("THERAPY_PROCESSING_MODE must be auto, fast, reviewed, deep, or forensic.", { code: "BAD_CONFIG" });
  }
  if (!['mock', 'cli', 'api'].includes(config.mode)) {
    throw new RuntimeError("INNER_SIGNAL_MODE must be mock, cli, or api.", { code: "BAD_CONFIG" });
  }
  if (!["openai", "anthropic"].includes(config.adjudicatorProvider)) {
    throw new RuntimeError("ADJUDICATOR_PROVIDER must be openai or anthropic.", { code: "BAD_CONFIG" });
  }
  for (const [key, value] of Object.entries({
    HYPNOSIS_WRITER_PROVIDER: config.hypnosisWriterProvider,
    HYPNOSIS_REVIEWER_PROVIDER: config.hypnosisReviewerProvider,
    HYPNOSIS_REPAIR_PROVIDER: config.hypnosisRepairProvider,
    HYPNOSIS_FINAL_REVIEWER_PROVIDER: config.hypnosisFinalReviewerProvider
  })) {
    if (!["openai", "anthropic"].includes(value)) {
      throw new RuntimeError(`${key} must be openai or anthropic.`, { code: "BAD_CONFIG" });
    }
  }
  if (!["off", "redacted", "full"].includes(config.ledgerMode)) {
    throw new RuntimeError("LEDGER_MODE must be off, redacted, or full.", { code: "BAD_CONFIG" });
  }
  if (config.mode === "cli" && providers.includes("anthropic") && /fable/i.test(config.anthropicModel) && !config.allowClaudeFableUsage) {
    throw new RuntimeError(
      "Fable CLI use is opt-in because it may consume paid Claude usage credits depending on the account plan. Verify the plan, then set ALLOW_CLAUDE_FABLE_USAGE=true.",
      { code: "FABLE_USAGE_ACK_REQUIRED" }
    );
  }
  if (config.mode === "api") {
    if (providers.includes("openai") && !config.openaiApiKey) throw new RuntimeError("OPENAI_API_KEY is required in api mode.", { code: "BAD_CONFIG" });
    if (providers.includes("anthropic") && !config.anthropicApiKey) throw new RuntimeError("ANTHROPIC_API_KEY is required in api mode.", { code: "BAD_CONFIG" });
    if (!config.acknowledgeProviderRetention) {
      throw new RuntimeError(
        "API mode requires ACKNOWLEDGE_PROVIDER_RETENTION=true after reviewing both providers’ current retention terms.",
        { code: "RETENTION_ACK_REQUIRED" }
      );
    }
  }
  return config;
}
