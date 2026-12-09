import path from "node:path";
import { readAnthropicWorkspaceId, readSupervisorTransport } from "../core/config.mjs";
import { readOnOffSetting } from "../core/on-off-setting.mjs";
import { acquireFileWriterLock } from "../storage/shared-case-coordinator.mjs";
import { hasAnthropicPrice } from "../providers/anthropic-prices.mjs";
import { hasVenicePrice } from "../providers/venice-prices.mjs";
import { createPrivateSupervisorDraftService } from "../supervisor/private-supervisor-draft.mjs";
import { createSupervisorReviewRunner } from "../supervisor/private-supervisor-review-runner.mjs";
import { assertRegularSpendFile, createSupervisorSpendLedger, readSupervisorDailyCap, readSupervisorMonthlyCap, SUPERVISOR_SPEND_FILENAME } from "../supervisor/supervisor-spend.mjs";
import { createSupervisorReplyTools } from "./supervisor-reply-tools.mjs";

// Turns the reply-draft connector tools on, from configuration. They are off unless INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS is set to
// true, and even then a caller needs the case:supervisor_draft scope, a case ACL grant for it, and the review needs model access.
// With the setting on and no model access, the tools are offered but say plainly that review is unavailable, and nothing is ever
// approved.
//
// Model access is the same configuration the rest of InnerSignal uses (INNER_SIGNAL_MODE and its provider settings), built with
// the existing provider factory. Only `api` and `cli` count: `mock` answers from a fixture whatever it is shown, so a review
// by it would mean nothing, and an unset mode reads as `mock`. The review runtime is a seam: a host-side worker that reviews a
// draft elsewhere could take its place without a change to the tools.
//
// Which keys a review needs. The independent reviewer, and the repair of a draft that fails its review, are Anthropic's models, so
// a draft someone else wrote needs only the key for the chosen Claude transport. A draft that InnerSignal writes itself
// (`backend_produced`) also runs the therapy pipeline, whose reviewed and deeper tiers call OpenAI. It requires the OpenAI key
// up front, and the factory only builds an OpenAI provider when that key is present.
//
// The model runtime, provider factory and model configuration load only when the tools are on and a real mode is set.

export const SUPERVISOR_REPLY_SETTING = "INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS";
const REAL_MODES = Object.freeze(["api", "cli"]);
const ANTHROPIC_ONLY = Object.freeze(["anthropic"]);
const DEFAULT_INVOCATION_ATTEMPTS = 2;
const hasKey = (value) => typeof value === "string" && value.trim() !== "";
const hasClaudeTransportKey = (value) => hasKey(value) && value === value.trim() && !/\p{Cc}/u.test(value);

export function supervisorRepliesEnabled(environment = process.env) {
  const reading = readOnOffSetting(environment[SUPERVISOR_REPLY_SETTING]);
  if (reading === null) throw new Error(`${SUPERVISOR_REPLY_SETTING} must be true or false.`);
  return reading;
}

// The review runtime built from configuration, or null with a fixed-word reason (never a setting's value or a key). `backendDrafts`
// says whether InnerSignal can also write a draft itself, which needs the OpenAI providers as well.
export async function buildSupervisorReviewRuntime({ environment = process.env, source, privateRoot, dailyCapUsd = readSupervisorDailyCap(environment), monthlyCapUsd = readSupervisorMonthlyCap(environment), loadConfigFn = null, createProvidersFn = null } = {}) {
  const unavailable = (reason) => ({ runtime: null, reason, backendDrafts: false, maximumInvocationAttempts: DEFAULT_INVOCATION_ATTEMPTS });
  const transport = readSupervisorTransport(environment);
  if (!REAL_MODES.includes(environment.INNER_SIGNAL_MODE)) return unavailable("NO_PROVIDER_MODE");
  const api = environment.INNER_SIGNAL_MODE === "api";
  const venice = api && transport === "venice";
  if (api && !hasClaudeTransportKey(venice ? environment.VENICE_API_KEY : environment.ANTHROPIC_API_KEY)) return unavailable("BAD_CONFIG");
  const anthropicOnly = api && !hasKey(environment.OPENAI_API_KEY);
  try {
    const loadConfig = loadConfigFn ?? (await import("../core/config.mjs")).loadConfig;
    const createProviders = createProvidersFn ?? (await import("../providers/factory.mjs")).createProviders;
    const { createPrivateTherapyModelRuntime } = await import("../supervisor/private-therapy-model-runtime.mjs");
    const configProviders = venice ? (anthropicOnly ? [] : ["openai"]) : (anthropicOnly ? ANTHROPIC_ONLY : undefined);
    const config = loadConfig({}, { environment, providers: configProviders });
    let file;
    let spendLedger;
    let providerOptions;
    if (api) {
      const hasPrice = venice ? hasVenicePrice : hasAnthropicPrice;
      if (![config.anthropicModel, config.responseRendererModel || config.anthropicModel].every(hasPrice)) return unavailable("NO_PRICE_FOR_MODEL");
      file = path.resolve(environment.INNER_SIGNAL_SUPERVISOR_SPEND_FILE ?? path.join(privateRoot, SUPERVISOR_SPEND_FILENAME));
      spendLedger = createSupervisorSpendLedger({ file, dailyCapUsd, monthlyCapUsd, transport });
      const routeOptions = { cacheSystemPrompt: true, requestBudget: spendLedger.requestBudget };
      providerOptions = {
        ...(anthropicOnly ? { providers: ANTHROPIC_ONLY } : {}),
        ...(venice ? { veniceOptions: { ...routeOptions, apiKey: environment.VENICE_API_KEY } } : { anthropicOptions: routeOptions })
      };
    } else {
      const cliEnvironment = { ...environment };
      delete cliEnvironment.ANTHROPIC_API_KEY;
      delete cliEnvironment.ANTHROPIC_AUTH_TOKEN;
      delete cliEnvironment.VENICE_API_KEY;
      providerOptions = { cliEnvironment };
    }
    const providers = createProviders(config, providerOptions);
    const complete = createPrivateTherapyModelRuntime({ privateCaseSource: source, providers, config });
    let spendLock;
    if (spendLedger) {
      const lockPath = `${file}.lock`;
      await assertRegularSpendFile(lockPath);
      try {
        spendLock = await acquireFileWriterLock({ lockPath });
      } catch (error) {
        return unavailable(error?.code === "PRIVATE_ROOT_WRITER_ACTIVE" ? "SUPERVISOR_SPEND_LEDGER_BUSY" : "SUPERVISOR_SPEND_LEDGER_UNREADABLE");
      }
      try {
        await spendLedger.initialize();
      } catch (error) {
        await spendLock.release();
        throw error;
      }
    }
    return {
      // Without the OpenAI providers the runtime is handed over without the step that writes a draft, so nothing that reaches it can
      // call a provider that was not built.
      runtime: anthropicOnly ? Object.freeze({ auditCandidate: complete.auditCandidate, repairCandidate: complete.repairCandidate }) : complete,
      reason: null,
      spendLock,
      spendLedger,
      backendDrafts: !anthropicOnly,
      maximumInvocationAttempts: config.privateRuntimeInvocationAttempts ?? DEFAULT_INVOCATION_ATTEMPTS
    };
  } catch (error) {
    return unavailable(typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code) ? error.code : "PROVIDER_SETUP_FAILED");
  }
}

// `modelRuntime` is for a host or a test that supplies the review runtime itself; leave it undefined to build one from
// configuration, or pass null for none. Resolves to null while the setting is off.
export async function createSupervisorReplyConnector({
  access,
  environment = process.env,
  modelRuntime = undefined,
  runnerOptions = {},
  loadConfigFn = null,
  createProvidersFn = null,
  log = () => {}
} = {}) {
  const transport = readSupervisorTransport(environment);
  // Reject a malformed direct-route setting at startup, before model setup can turn it into an unavailable review.
  if (environment.INNER_SIGNAL_MODE === "api" && transport === "anthropic") readAnthropicWorkspaceId(environment.ANTHROPIC_WORKSPACE_ID);
  if (!supervisorRepliesEnabled(environment)) return null;
  const venice = modelRuntime === undefined && environment.INNER_SIGNAL_MODE === "api" && transport === "venice";
  const dailyCapUsd = readSupervisorDailyCap(environment);
  const monthlyCapUsd = readSupervisorMonthlyCap(environment);
  const draftAccess = access?.supervisorDraftAccess;
  if (!draftAccess || typeof draftAccess.authorize !== "function" || !draftAccess.source) throw new TypeError("An access service with supervisorDraftAccess is required.");
  const runner = createSupervisorReviewRunner(runnerOptions);
  const built = modelRuntime === undefined
    ? await buildSupervisorReviewRuntime({ environment, source: draftAccess.source, privateRoot: access.rootDir, dailyCapUsd, monthlyCapUsd, loadConfigFn, createProvidersFn })
    : { runtime: modelRuntime, reason: modelRuntime ? null : "NO_PROVIDER_MODE", backendDrafts: modelRuntime !== null, maximumInvocationAttempts: DEFAULT_INVOCATION_ATTEMPTS };
  const reviewAvailable = built.runtime !== null;
  const backendDraftsAvailable = reviewAvailable && built.backendDrafts === true;
  try { log({ event: "supervisor_review", available: reviewAvailable, reason: built.reason, backend_drafts: backendDraftsAvailable, ...(venice ? { transport } : {}) }); } catch { /* a log sink never breaks startup */ }
  const drafts = createPrivateSupervisorDraftService({
    privateCaseSource: draftAccess.source,
    modelRuntime: built.runtime,
    maximumInvocationAttempts: built.maximumInvocationAttempts
  });
  let closing = false;
  const tools = createSupervisorReplyTools({
    draftAccess,
    drafts,
    runner,
    isClosing: () => closing,
    reviewAvailable,
    backendDraftsAvailable,
    reviewUnavailableReason: built.reason,
    ...(venice ? { reviewTransport: transport } : {})
  });
  return Object.freeze({
    ...tools,
    ...(venice ? { transport } : {}),
    dailyCapUsd,
    monthlyCapUsd,
    async close() {
      closing = true;
      // A failed parallel drafting stage can leave its sibling's Anthropic call in flight.
      const spendIdle = built.spendLedger?.close();
      try {
        await runner.idle();
      } finally {
        await spendIdle;
        await built.spendLock?.release();
      }
    }
  });
}
