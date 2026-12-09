import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readResponseEvidenceSetting, responseEvidenceReadback } from "../core/on-off-setting.mjs";
import { PRIVATE_CASE_SCOPES, createPrivateCaseAccessService, loadDevelopmentPrivateCaseProviders } from "../storage/private-case-access.mjs";
import { loadHostedPrivateCaseProvidersFromEnvironment } from "../storage/hosted-private-case-providers.mjs";
import { listenPrivateCaseMcp } from "../server/private-case-mcp.mjs";
import { assertJournalWorkExchangeRoot, createJournalWorkExchange, journalWorkExchangeSecret, resolveJournalWorkExchangeRoot } from "../journal-import/work-exchange.mjs";
import { createJournalPrivateApi } from "../journal-import/http.mjs";
import { createJournalWorkTools } from "../server/journal-work-tools.mjs";
import { createSupervisorReplyConnector } from "../server/supervisor-reply-setup.mjs";
import { readFeedbackSettings } from "../feedback/settings.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : null;
}

const hosted = process.argv.includes("--hosted-env");
const credentials = valueAfter("--credentials");
if (!hosted && !credentials) throw new Error("Usage: node src/cli/private-case-mcp.mjs (--hosted-env | --credentials /absolute/private-credentials.json) [--port 0] [--ready-file /absolute/private-ready.json]");
if (hosted && credentials) throw new Error("Choose exactly one provider mode: --hosted-env or --credentials.");
const portRaw = valueAfter("--port") ?? (hosted ? process.env.PORT : null) ?? "0";
const port = Number.parseInt(portRaw, 10);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be an integer from 0 to 65535.");

const providers = hosted
  ? loadHostedPrivateCaseProvidersFromEnvironment()
  : await loadDevelopmentPrivateCaseProviders(path.resolve(credentials));
const service = createPrivateCaseAccessService({
  responseEvidencePolicy: readResponseEvidenceSetting(process.env) ? "enforced" : "advisory",
  rootDir: providers.rootDir,
  authorizationProvider: providers.authorizationProvider,
  keyProvider: providers.keyProvider,
  allowDevelopmentFileProvider: !hosted
});
const resource = hosted ? process.env.INNER_SIGNAL_MCP_RESOURCE : null;
if (hosted && !resource) throw new Error("INNER_SIGNAL_MCP_RESOURCE is required in hosted mode.");

// Optional private journal work exchange (two connector tools). All three settings, or none.
const journalWorkSecretEnvironment = {
  INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_BASE64: process.env.INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_BASE64,
  INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_FILE: process.env.INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_FILE
};
const journalWorkSettings = [
  process.env.INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_ROOT,
  process.env.INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_BASE64 || process.env.INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_FILE,
  process.env.INNER_SIGNAL_JOURNAL_WORK_CASE_ID
].map((value) => value || null);
delete process.env.INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_BASE64;
const configuredJournalWork = journalWorkSettings.filter(Boolean).length;
if (configuredJournalWork !== 0 && configuredJournalWork !== 3) {
  throw new Error("Set INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_ROOT, INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_BASE64 and INNER_SIGNAL_JOURNAL_WORK_CASE_ID together, or none of them.");
}
let journalWork = null;
if (configuredJournalWork === 3) {
  const [exchangeRoot, , journalCaseId] = journalWorkSettings;
  const exchangeSecret = await journalWorkExchangeSecret(journalWorkSecretEnvironment);
  if (!path.isAbsolute(exchangeRoot)) throw new Error("INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_ROOT must be an absolute path.");
  // Canonical, so a symbolic link cannot place the exchange inside the public checkout.
  const canonicalRoot = await resolveJournalWorkExchangeRoot(exchangeRoot, { outside: repositoryRoot });
  // The exchange never creates its root: deployment does, owned by the user both processes run as.
  try {
    await assertJournalWorkExchangeRoot(canonicalRoot);
  } catch (error) {
    const problem = {
      JOURNAL_WORK_EXCHANGE_ROOT_MISSING: "must name an existing directory",
      JOURNAL_WORK_EXCHANGE_ROOT_INVALID: "must name a directory, not a file or a symbolic link",
      JOURNAL_WORK_EXCHANGE_ROOT_INSECURE: "must be owned by this process's user, have mode 0700, and sit in directories no other user can change"
    }[error?.code];
    if (!problem) throw error;
    throw new Error(`INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_ROOT ${problem}.`);
  }
  const exchange = createJournalWorkExchange({ root: canonicalRoot, secret: exchangeSecret });
  await exchange.removeStaleTemporaries();
  journalWork = createJournalWorkTools({
    exchange,
    caseId: journalCaseId,
    authorizeCase: (caseId, authContext, scope) => service.authorizeCase(caseId, authContext, scope)
  });
}

// One content-free line per tool call on stderr (stdout carries only the ready line): which tool, whether it carried a bearer
// token, whether it answered or its error code, the time it took and the response's size class. Never arguments, case
// references or content.
// A closed or broken stderr (EPIPE) loses trace lines, never the connector.
process.stderr.on("error", () => {});
const callLog = (event) => { process.stderr.write(`${JSON.stringify(event)}\n`); };

// Optional reply-draft tools (off unless INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS is true; see src/server/supervisor-reply-setup.mjs).
const supervisorReply = await createSupervisorReplyConnector({ access: service, log: callLog }).catch(async (error) => {
  if (!["BAD_CONFIG", "BAD_SUPERVISOR_SPEND_CAP", "BAD_SUPERVISOR_TRANSPORT"].includes(error?.code)) throw error;
  await new Promise((resolve) => process.stderr.write(`${error.message}\n`, resolve));
  process.exit(1);
});

// Optional feedback place (off unless INNER_SIGNAL_FEEDBACK is on; its chat tool needs INNER_SIGNAL_FEEDBACK_TOOL too; see
// src/feedback/setup.mjs and docs/FEEDBACK.md). Its modules are loaded only when it is on.
const feedback = readFeedbackSettings()
  ? await (await import("../feedback/setup.mjs")).createFeedbackFromEnvironment({ repositoryRoot, log: callLog })
  : null;

const listener = await listenPrivateCaseMcp({
  caseAccessService: service,
  callLog,
  journalApi: providers.journalEnabled ? createJournalPrivateApi({ caseAccessService: service }) : null,
  port,
  host: hosted ? "0.0.0.0" : "127.0.0.1",
  productionAuthReady: providers.productionReady,
  journalWork,
  supervisorReply,
  feedback,
  oauth: hosted ? {
    resource,
    authorizationServers: [providers.oauth.issuer],
    scopesSupported: [
      ...providers.oauth.scopesSupported,
      ...(journalWork ? [PRIVATE_CASE_SCOPES.JOURNAL_SUBMIT] : []),
      ...(supervisorReply ? [PRIVATE_CASE_SCOPES.SUPERVISOR_DRAFT] : [])
    ],
    resourceDocumentation: process.env.INNER_SIGNAL_RESOURCE_DOCUMENTATION || undefined
  } : null
});
const ready = {
  ready: true,
  responseEvidence: responseEvidenceReadback(readResponseEvidenceSetting()),
  mcpUrl: hosted ? new URL("/mcp", `${resource}/`).toString() : listener.url,
  provider: providers.kind,
  productionReady: providers.productionReady,
  journalEnabled: providers.journalEnabled === true,
  journalWork: Boolean(journalWork),
  // Present only when the reply-draft tools are on, so the ready line of a deployment that has not turned them on is unchanged.
  // `supervisorBackendDrafts` is whether InnerSignal can also write a draft itself, which needs the OpenAI key as well.
  ...(supervisorReply ? {
    supervisorDrafts: true,
    supervisorReview: supervisorReply.reviewAvailable ? "available" : "unavailable",
    supervisorBackendDrafts: supervisorReply.backendDraftsAvailable ? "available" : "unavailable",
    supervisorDailyCapUsd: supervisorReply.dailyCapUsd,
    supervisorMonthlyCapUsd: supervisorReply.monthlyCapUsd,
    ...(supervisorReply.transport ? { supervisorTransport: supervisorReply.transport } : {})
  } : {}),
  // Present only when the feedback place is on, for the same reason.
  ...(feedback ? { feedback: feedback.health } : {})
};
const readyFile = valueAfter("--ready-file");
if (readyFile) {
  const resolvedReadyFile = path.resolve(readyFile);
  const temporaryReadyFile = `${resolvedReadyFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryReadyFile, `${JSON.stringify(ready)}\n`, { mode: 0o600, flag: "wx" });
    await fs.rename(temporaryReadyFile, resolvedReadyFile);
  } finally {
    await fs.unlink(temporaryReadyFile).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}
console.log(JSON.stringify(ready));

async function shutdown() {
  feedback?.close();
  await Promise.all([supervisorReply?.close(), listener.close()]);
  providers.close();
}
process.once("SIGINT", () => { void shutdown().then(() => process.exit(0)); });
process.once("SIGTERM", () => { void shutdown().then(() => process.exit(0)); });
