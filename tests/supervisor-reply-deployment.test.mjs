import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEncryptedPrivateCaseStore } from "../src/storage/private-case-store.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { buildSupervisorReviewRuntime, createSupervisorReplyConnector, supervisorRepliesEnabled } from "../src/server/supervisor-reply-setup.mjs";
import { CASE_ID, NEW_SCOPE, REPLY_TOOLS, fingerprintOf, makeReplyEnvironment, rpc, scriptedProvider, seedReplyCase } from "./fixtures/supervisor-reply-environment.mjs";

// How the reply-draft tools are switched on and what they need: the setting, the model settings, and the hosted image's files.
// The first tests drive the setup code directly; the rest start the hosted connector as it is deployed (the real command-line
// entry point, as a child process on a synthetic credentials file) and talk to it over HTTP. The review itself is covered in
// supervisor-reply-connector.test.mjs and supervisor-reply-async.test.mjs. Synthetic data only.

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SETTING = "INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS";
const CAP_SETTING = "INNER_SIGNAL_SUPERVISOR_DAILY_CAP_USD";
const MONTHLY_CAP_SETTING = "INNER_SIGNAL_SUPERVISOR_MONTHLY_CAP_USD";
const SPEND_SETTING = "INNER_SIGNAL_SUPERVISOR_SPEND_FILE";
const TRANSPORT_SETTING = "INNER_SIGNAL_SUPERVISOR_TRANSPORT";
const API_SETTINGS = Object.freeze({
  INNER_SIGNAL_MODE: "api",
  OPENAI_API_KEY: "synthetic-openai-key-not-real",
  ANTHROPIC_API_KEY: "synthetic-anthropic-key-not-real",
  ANTHROPIC_MODEL: "claude-sonnet-5-5",
  ACKNOWLEDGE_PROVIDER_RETENTION: "true"
});
// Settings the tests control; anything else in the developer's shell is passed through untouched.
const CONTROLLED = ["ANTHROPIC_WORKSPACE_ID", "INNER_SIGNAL_MODE", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ACKNOWLEDGE_PROVIDER_RETENTION", "PRIVATE_RUNTIME_INVOCATION_ATTEMPTS", SETTING,
  "ANTHROPIC_MODEL", "RESPONSE_RENDERER_MODEL", CAP_SETTING, MONTHLY_CAP_SETTING, SPEND_SETTING, TRANSPORT_SETTING, "VENICE_API_KEY",
  "INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_ROOT", "INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_BASE64", "INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_SECRET_FILE", "INNER_SIGNAL_JOURNAL_WORK_CASE_ID"];
const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");
const INITIALIZE = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic", version: "1" } };

// A synthetic credentials file with two bearer tokens on one case, and that case seeded in a store on disk.
async function setup(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-reply-cli-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const vaults = path.join(base, "vaults");
  await fs.mkdir(vaults, { mode: 0o700 });
  const routineKek = randomBytes(32);
  const recoverySecret = randomBytes(32);
  const tokens = { scoped: `scoped-${randomBytes(12).toString("hex")}`, reader: `reader-${randomBytes(12).toString("hex")}` };
  const credentialsPath = path.join(base, "credentials.json");
  await fs.writeFile(credentialsPath, JSON.stringify({
    schema_version: 1,
    root_dir: vaults,
    grants: [
      { token_sha256: sha256Hex(tokens.scoped), principal_id: "synthetic-reply-agent", case_ids: [CASE_ID], scopes: [NEW_SCOPE] },
      { token_sha256: sha256Hex(tokens.reader), principal_id: "synthetic-reader", case_ids: [CASE_ID], scopes: ["case:read"] }
    ],
    case_keys: { [CASE_ID]: { routine_kek_base64: routineKek.toString("base64"), recovery_secret_base64: recoverySecret.toString("base64") } }
  }), { mode: 0o600 });
  const store = createEncryptedPrivateCaseStore({ rootDir: vaults, routineKek, recoverySecretBytes: recoverySecret, developmentExternalCredentialAuthorized: true });
  await seedReplyCase(store, CASE_ID);
  store.close();
  return { base, vaults, credentialsPath, tokens, secrets: [routineKek.toString("base64"), recoverySecret.toString("base64")] };
}

// Starts the connector from `entry` (the repository's, or a copy laid out like the hosted image) and waits until it is ready.
async function start(t, environment, { entry = path.join(repositoryRoot, "src/cli/private-case-mcp.mjs"), cwd = repositoryRoot, settings = {}, readyTimeoutMs = 30_000 } = {}) {
  const env = { ...process.env };
  for (const key of CONTROLLED) delete env[key];
  Object.assign(env, settings);
  const readyPath = path.join(environment.base, `ready-${randomBytes(4).toString("hex")}.json`);
  const blockFetch = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = () => { process.stderr.write("unexpected child fetch\\n"); throw new Error("Fetch is disabled in the test connector"); };`)}`;
  const child = spawn(process.execPath, ["--import", blockFetch, entry, "--credentials", environment.credentialsPath, "--port", "0", "--ready-file", readyPath], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  t.after(async () => { child.kill("SIGTERM"); await exited; assert.doesNotMatch(stderr, /unexpected child fetch/u); });
  let stopped = false;
  void exited.then(() => { stopped = true; });
  let ready = null;
  const deadline = Date.now() + readyTimeoutMs;
  while (ready === null && Date.now() < deadline) {
    const text = await fs.readFile(readyPath, "utf8").catch(() => null);
    if (text != null) ready = JSON.parse(text);
    else if (stopped) break;
    else await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(ready, `the connector did not become ready; stderr=${stderr}`);
  return {
    ready,
    url: ready.mcpUrl,
    stdout: () => stdout,
    stderr: () => stderr,
    stop: async () => { child.kill("SIGTERM"); await exited; },
    toolNames: async (token = null) => (await rpc(ready.mcpUrl, "tools/list", {}, token)).body.result.tools.map((tool) => tool.name),
    instructions: async () => (await rpc(ready.mcpUrl, "initialize", INITIALIZE)).body.result.instructions,
    call: async (name, args, token) => {
      const { status, body } = await rpc(ready.mcpUrl, "tools/call", { name, arguments: args }, token);
      return { status, body, structured: body.result?.structuredContent ?? null, isError: body.result?.isError === true };
    }
  };
}

const reviewEvents = (run) => run.stderr().split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((event) => event?.event === "supervisor_review");

// The final stage of Dockerfile.private-case-mcp, as the list of files it copies into the image.
async function imageCopies() {
  const text = await fs.readFile(path.join(repositoryRoot, "Dockerfile.private-case-mcp"), "utf8");
  const finalStage = text.split(/^FROM /mu).at(-1);
  return finalStage.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("COPY ")).map((line) => {
    const parts = line.slice("COPY ".length).trim().split(/\s+/u);
    const from = parts[0].startsWith("--from=") ? parts.shift().slice("--from=".length) : null;
    const destination = parts.pop();
    return { from, sources: parts, destination };
  });
}

// A directory holding exactly what the hosted image holds: the Dockerfile's own COPY lines, nothing else. Dependencies are the
// repository's installed ones, linked in where the image would carry its own copy. Nothing is a link into the repository's source,
// so a file the image does not carry is a file the code cannot find.
async function imageLayout(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-reply-image-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const copy of await imageCopies()) {
    if (copy.from) {
      await fs.symlink(path.join(repositoryRoot, "node_modules"), path.join(root, copy.destination));
      continue;
    }
    for (const source of copy.sources) {
      const inDirectory = copy.sources.length > 1 || copy.destination.endsWith("/");
      const target = inDirectory ? path.join(root, copy.destination, path.basename(source)) : path.join(root, copy.destination);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.cp(path.join(repositoryRoot, source), target, { recursive: true });
    }
  }
  return root;
}

test("the setting reads true or false, and anything else is an error rather than a guess", () => {
  for (const off of [undefined, "", "  ", "false", "FALSE", "0", "no", "off"]) assert.equal(supervisorRepliesEnabled({ [SETTING]: off }), false, `${JSON.stringify(off)} is off`);
  for (const on of ["true", "TRUE", " true ", "1", "yes", "on"]) assert.equal(supervisorRepliesEnabled({ [SETTING]: on }), true, `${JSON.stringify(on)} is on`);
  for (const bad of ["maybe", "2", "enabled", "tru"]) assert.throws(() => supervisorRepliesEnabled({ [SETTING]: bad }), /must be true or false/u);
  assert.equal(supervisorRepliesEnabled({}), false, "unset is off");
});

// A throwing stand-in that proves the model settings and provider code are not touched.
const untouched = (name) => () => { throw new Error(`${name} must not be called`); };

test("the setting off builds nothing, and on without a model mode builds no provider", async (t) => {
  const { access } = await makeReplyEnvironment(t, { withTools: false });
  const events = [];
  const options = { access, loadConfigFn: untouched("loadConfig"), createProvidersFn: untouched("createProviders"), log: (event) => events.push(event) };
  assert.equal(await createSupervisorReplyConnector({ ...options, environment: {} }), null);
  assert.equal(await createSupervisorReplyConnector({ ...options, environment: { [SETTING]: "false", INNER_SIGNAL_MODE: "api" } }), null);
  assert.deepEqual(events, [], "nothing is logged while the feature is off");
  for (const mode of [undefined, "mock", "", "API", "something"]) {
    const connector = await createSupervisorReplyConnector({ ...options, environment: { [SETTING]: "true", ...(mode === undefined ? {} : { INNER_SIGNAL_MODE: mode }) } });
    assert.equal(connector.reviewAvailable, false, `mode ${JSON.stringify(mode)} gives no review`);
  }
  assert.deepEqual(events, Array(5).fill({ event: "supervisor_review", available: false, reason: "NO_PROVIDER_MODE", backend_drafts: false }));
});

test("model settings that fail to load leave the tools offered but review unavailable, for a stated reason that carries no detail", async (t) => {
  const { access } = await makeReplyEnvironment(t, { withTools: false });
  const environment = { [SETTING]: "true", ...API_SETTINGS };
  const failures = [
    [Object.assign(new Error("OPENAI_API_KEY=sk-synthetic-detail is required"), { code: "BAD_CONFIG" }), "BAD_CONFIG"],
    [new Error("sk-synthetic-secret-detail"), "PROVIDER_SETUP_FAILED"],
    [Object.assign(new Error("sk-synthetic-secret-detail"), { code: "not a fixed word, with sk-synthetic-secret-detail" }), "PROVIDER_SETUP_FAILED"]
  ];
  for (const [error, reason] of failures) {
    for (const where of ["loadConfigFn", "createProvidersFn"]) {
      const events = [];
      const options = { access, environment, log: (event) => events.push(event), loadConfigFn: () => ({ anthropicModel: API_SETTINGS.ANTHROPIC_MODEL }), createProvidersFn: () => ({}), [where]: () => { throw error; } };
      const connector = await createSupervisorReplyConnector(options);
      assert.equal(connector.reviewAvailable, false);
      assert.deepEqual(events, [{ event: "supervisor_review", available: false, reason, backend_drafts: false }]);
      assert.ok(!JSON.stringify(events).includes("synthetic"), "no setting or key value reaches the log");
      await connector.close();
    }
  }
});

test("model settings that load give an available review, and a log sink that fails cannot stop startup", async (t) => {
  const { access } = await makeReplyEnvironment(t, { withTools: false });
  const provider = scriptedProvider();
  const loaded = [];
  const connector = await createSupervisorReplyConnector({
    access,
    environment: { [SETTING]: "true", INNER_SIGNAL_MODE: "cli" },
    loadConfigFn: () => { loaded.push("config"); return { privateRuntimeInvocationAttempts: 3 }; },
    createProvidersFn: (config) => { loaded.push(config); return { anthropic: provider, renderer: provider }; },
    log: () => { throw new Error("log sink is down"); }
  });
  assert.equal(connector.reviewAvailable, true);
  assert.deepEqual(loaded, ["config", { privateRuntimeInvocationAttempts: 3 }]);
  assert.deepEqual([...connector.names].sort(), [...REPLY_TOOLS].sort());
});

test("a host can supply its own review runtime, or none, and the setup needs an access service that has the reply-draft path", async (t) => {
  const { access } = await makeReplyEnvironment(t, { withTools: false });
  const environment = { [SETTING]: "true" };
  assert.equal((await createSupervisorReplyConnector({ access, environment, modelRuntime: null })).reviewAvailable, false);
  const runtime = { async auditCandidate() {}, async repairCandidate() {}, async produceCandidate() {} };
  assert.equal((await createSupervisorReplyConnector({ access, environment, modelRuntime: runtime })).reviewAvailable, true);
  await assert.rejects(createSupervisorReplyConnector({ access: {}, environment }), TypeError);
  await assert.rejects(createSupervisorReplyConnector({ access: { supervisorDraftAccess: {} }, environment }), TypeError);
  assert.equal(await createSupervisorReplyConnector({ access: {}, environment: {} }), null, "off needs no access service at all");
});

test("with reply drafts off the connector keeps its tools and reports advisory response evidence", async (t) => {
  const environment = await setup(t);
  const unset = await start(t, environment);
  const disabled = await start(t, environment, { settings: { [SETTING]: "false" } });
  for (const run of [unset, disabled]) {
    assert.deepEqual(Object.keys(run.ready), ["ready", "responseEvidence", "mcpUrl", "provider", "productionReady", "journalEnabled", "journalWork"]);
    assert.deepEqual(run.ready.responseEvidence, { runtime: "advisory", supervisorExport: "advisory", journalProvider: "unconfigured" });
    const names = await run.toolNames();
    for (const tool of REPLY_TOOLS) assert.ok(!names.includes(tool), `${tool} is not offered`);
    assert.ok(names.includes("load_case_context"), "the existing tools are still there");
    assert.doesNotMatch(await run.instructions(), /reply[- ]draft/iu);
    assert.deepEqual(reviewEvents(run), [], "nothing about the review is logged");
    const refused = await run.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "key-1" }, environment.tokens.scoped);
    assert.equal(refused.status, 422);
    assert.equal(refused.body.error.data.code, "MCP_TOOL_NOT_FOUND", "the tool does not exist");
  }
  assert.deepEqual(await unset.toolNames(), await disabled.toolNames());
});

test("with reply drafts off the connector starts with an invalid cap and offers no supervisor tools", async (t) => {
  const environment = await setup(t);
  const run = await start(t, environment, { settings: { [SETTING]: "false", [CAP_SETTING]: "invalid", [MONTHLY_CAP_SETTING]: "invalid" } });
  assert.equal(run.ready.supervisorDailyCapUsd, undefined);
  assert.equal(run.ready.supervisorMonthlyCapUsd, undefined);
  const names = await run.toolNames(environment.tokens.scoped);
  assert.ok(names.includes("load_case_context"));
  assert.deepEqual(names.filter((name) => REPLY_TOOLS.includes(name)), []);
});

test("a setting that is neither true nor false stops the connector from starting", async (t) => {
  const environment = await setup(t);
  const run = spawn(process.execPath, [path.join(repositoryRoot, "src/cli/private-case-mcp.mjs"), "--credentials", environment.credentialsPath, "--port", "0"], {
    cwd: repositoryRoot,
    env: { ...process.env, [SETTING]: "maybe" },
    stdio: ["ignore", "ignore", "pipe"]
  });
  t.after(() => run.kill("SIGTERM"));
  let stderr = "";
  run.stderr.setEncoding("utf8");
  run.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => run.once("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS must be true or false/u);
});

for (const [period, setting, max] of [["daily", CAP_SETTING, 50], ["monthly", MONTHLY_CAP_SETTING, 190]]) {
  test(`an invalid ${period} cap stops startup with a fixed message that excludes the setting value`, async (t) => {
    const environment = await setup(t);
    const invalid = "synthetic-raw-cap-value";
    const run = spawn(process.execPath, [path.join(repositoryRoot, "src/cli/private-case-mcp.mjs"), "--credentials", environment.credentialsPath, "--port", "0"], {
      cwd: repositoryRoot,
      env: { ...process.env, [SETTING]: "true", [setting]: invalid },
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"]
    });
    t.after(() => run.kill("SIGTERM"));
    let stdout = "";
    let stderr = "";
    run.stdout.on("data", (chunk) => { stdout += chunk; });
    run.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => run.once("close", resolve));
    assert.notEqual(code, 0);
    assert.equal(stdout, "");
    assert.equal(stderr, `${setting} must be a number from 0 to ${max}.\n`);
  });
}

test("with the setting on and no model configured the tools are offered, say review is unavailable, and approve nothing", async (t) => {
  const environment = await setup(t);
  const before = await fingerprintOf(environment.vaults);
  const run = await start(t, environment, { settings: { [SETTING]: "true" } });
  assert.equal(run.ready.supervisorDrafts, true);
  assert.equal(run.ready.supervisorReview, "unavailable");
  assert.equal(run.ready.supervisorBackendDrafts, "unavailable");
  assert.deepEqual(reviewEvents(run), [{ event: "supervisor_review", available: false, reason: "NO_PROVIDER_MODE", backend_drafts: false }]);
  const names = await run.toolNames();
  for (const tool of REPLY_TOOLS) assert.ok(names.includes(tool), `${tool} is offered`);
  assert.match(await run.instructions(), /reply-draft/iu);

  const snapshot = await run.call("get_reply_draft_context", { case_id: CASE_ID }, environment.tokens.scoped);
  assert.equal(snapshot.isError, false, JSON.stringify(snapshot.body).slice(0, 300));
  const submitted = await run.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "key-1" }, environment.tokens.scoped);
  assert.equal(submitted.isError, true);
  assert.equal(submitted.structured.code, "SUPERVISOR_REVIEW_UNAVAILABLE");

  // The permission is the whole gate: a token that can read the case cannot use the new tools, and one that holds only the new
  // permission cannot use the existing read tools.
  const readerRefused = await run.call("get_reply_draft_context", { case_id: CASE_ID }, environment.tokens.reader);
  assert.equal(readerRefused.status, 401, "a read-only token cannot use the reply-draft tools");
  const scopedRead = await run.call("load_case_context", { case_id: CASE_ID }, environment.tokens.scoped);
  assert.equal(scopedRead.status, 401, "the new permission opens nothing else");
  const anonymous = await run.call("get_reply_draft_context", { case_id: CASE_ID }, null);
  assert.equal(anonymous.status, 401);

  await run.stop();
  const log = run.stderr();
  for (const secret of [...Object.values(environment.tokens), ...environment.secrets]) assert.ok(!log.includes(secret), "no token or key reaches the log");
  assert.equal(await fingerprintOf(environment.vaults), before, "the stored case is exactly as it was: no draft, no candidate, no event");
});

test("with the setting on and the model settings incomplete, review is unavailable for a stated reason and the connector still starts", async (t) => {
  const environment = await setup(t);
  const run = await start(t, environment, { settings: { [SETTING]: "true", INNER_SIGNAL_MODE: "api" } });
  assert.equal(run.ready.supervisorDrafts, true);
  assert.equal(run.ready.supervisorReview, "unavailable");
  assert.equal(run.ready.supervisorBackendDrafts, "unavailable");
  assert.deepEqual(reviewEvents(run), [{ event: "supervisor_review", available: false, reason: "BAD_CONFIG", backend_drafts: false }]);
  const submitted = await run.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "key-1" }, environment.tokens.scoped);
  assert.equal(submitted.structured.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
});

test("direct review and repair requests use the workspace from the API deployment", async (t) => {
  const { access, rootDir } = await makeReplyEnvironment(t, { withTools: false });
  const workspaceId = "wrkspc_01TESTWORKSPACE";
  let providers;
  const built = await buildSupervisorReviewRuntime({
    environment: { ...API_SETTINGS, ANTHROPIC_WORKSPACE_ID: workspaceId },
    source: access.supervisorDraftAccess.source,
    privateRoot: rootDir,
    createProvidersFn(config, options) {
      providers = createProviders(config, options);
      return providers;
    }
  });
  assert.ok(built.runtime);
  t.after(() => built.spendLock.release());
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([url, init.headers["anthropic-workspace-id"]]);
    return Response.json({ content: [{ type: "text", text: "Synthetic response." }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  for (const provider of [providers.anthropic, providers.renderer]) {
    await provider.generate({ system: "Synthetic rules.", user: "Synthetic question?" });
  }
  assert.deepEqual(requests, Array(2).fill(["https://api.anthropic.com/v1/messages", workspaceId]));
});

test("an invalid direct Anthropic workspace stops connector startup in fixed words", async (t) => {
  const { access } = await makeReplyEnvironment(t, { withTools: false });
  const environment = { ...API_SETTINGS, [SETTING]: "true", ANTHROPIC_WORKSPACE_ID: "wrong_TEST" };
  await assert.rejects(createSupervisorReplyConnector({ access, environment }), {
    code: "BAD_CONFIG", message: "ANTHROPIC_WORKSPACE_ID has an invalid format."
  });
});

test("with the setting on and the model configured the review is available, and starting makes no model call", async (t) => {
  const environment = await setup(t);
  const workspaceId = "wrkspc_01TESTWORKSPACE";
  const run = await start(t, environment, { settings: { [SETTING]: "true", ...API_SETTINGS, ANTHROPIC_WORKSPACE_ID: workspaceId } });
  assert.equal(run.ready.supervisorDrafts, true);
  assert.equal(run.ready.supervisorReview, "available");
  assert.equal(run.ready.supervisorBackendDrafts, "available");
  assert.equal(run.ready.supervisorDailyCapUsd, 5);
  assert.equal(run.ready.supervisorMonthlyCapUsd, 150);
  assert.deepEqual(reviewEvents(run), [{ event: "supervisor_review", available: true, reason: null, backend_drafts: true }]);
  const snapshot = await run.call("get_reply_draft_context", { case_id: CASE_ID }, environment.tokens.scoped);
  assert.equal(snapshot.isError, false);
  await run.stop();
  assert.equal(run.stdout(), `${JSON.stringify(run.ready)}\n`);
  assert.ok(!(run.stdout() + run.stderr()).includes(workspaceId));
  for (const secret of [API_SETTINGS.OPENAI_API_KEY, API_SETTINGS.ANTHROPIC_API_KEY]) assert.ok(!run.stderr().includes(secret), "no provider key reaches the log");
});

test("Venice connector startup adds only the transport name to readiness and the review event", async (t) => {
  const environment = await setup(t);
  const settings = { [SETTING]: "true", ...API_SETTINGS };
  const baseline = await start(t, environment, { settings });
  await baseline.stop();
  const key = "synthetic-venice-key-not-real";
  const run = await start(t, environment, { settings: {
    ...settings, ANTHROPIC_API_KEY: "", [TRANSPORT_SETTING]: "venice", VENICE_API_KEY: key
  } });
  assert.deepEqual(run.ready, { ...baseline.ready, mcpUrl: run.url, supervisorTransport: "venice" });
  assert.deepEqual(reviewEvents(run), [{ ...reviewEvents(baseline)[0], transport: "venice" }]);
  await run.stop();
  assert.doesNotMatch(run.stdout() + run.stderr(), /synthetic-venice-key-not-real/u);
});

test("an invalid supervisor transport stops connector startup in fixed words even with review off", async (t) => {
  const environment = await setup(t);
  const journalRoot = "INNER_SIGNAL_JOURNAL_WORK_EXCHANGE_ROOT";
  const originalJournalRoot = process.env[journalRoot];
  process.env[journalRoot] = "synthetic-inherited-journal-root";
  t.after(() => {
    if (originalJournalRoot === undefined) delete process.env[journalRoot];
    else process.env[journalRoot] = originalJournalRoot;
  });
  const child = spawn(process.execPath, [path.join(repositoryRoot, "src/cli/private-case-mcp.mjs"), "--credentials", environment.credentialsPath, "--port", "0"], {
    cwd: repositoryRoot,
    env: { [SETTING]: "false", [TRANSPORT_SETTING]: "synthetic-invalid-private-setting" },
    timeout: 5_000,
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(() => child.kill("SIGTERM"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  assert.equal(await new Promise((resolve) => child.once("close", resolve)), 1);
  assert.equal(stdout, "");
  assert.equal(stderr, `${TRANSPORT_SETTING} must be anthropic or venice.\n`);
});

test("with the setting on and only an Anthropic key, the connector reviews a draft someone else wrote and says it cannot write one itself", async (t) => {
  const environment = await setup(t);
  const before = await fingerprintOf(environment.vaults);
  const spendFile = path.join(environment.base, "synthetic-spend-ledger.json");
  const settings = { [SETTING]: "true", ...API_SETTINGS, OPENAI_API_KEY: "", [CAP_SETTING]: "12.50", [MONTHLY_CAP_SETTING]: "125.25", [SPEND_SETTING]: spendFile };
  const run = await start(t, environment, { settings });
  assert.equal(run.ready.supervisorReview, "available");
  assert.equal(run.ready.supervisorBackendDrafts, "unavailable");
  assert.equal(run.ready.supervisorDailyCapUsd, 12.5);
  assert.equal(run.ready.supervisorMonthlyCapUsd, 125.25);
  assert.deepEqual(reviewEvents(run), [{ event: "supervisor_review", available: true, reason: null, backend_drafts: false }]);
  const refused = await run.call("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "key-backend" }, environment.tokens.scoped);
  assert.equal(refused.isError, true);
  assert.equal(refused.structured.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
  assert.deepEqual(refused.structured.reasons, ["backend_drafts_need_openai_key"]);
  await run.stop();
  assert.deepEqual(Object.keys(JSON.parse(run.stdout())), ["ready", "responseEvidence", "mcpUrl", "provider", "productionReady", "journalEnabled", "journalWork",
    "supervisorDrafts", "supervisorReview", "supervisorBackendDrafts", "supervisorDailyCapUsd", "supervisorMonthlyCapUsd"]);
  assert.ok(!run.stdout().includes(spendFile));
  assert.ok(!run.stderr().includes(API_SETTINGS.ANTHROPIC_API_KEY), "no provider key reaches the log");
  assert.equal(await fingerprintOf(environment.vaults), before, "the stored case is exactly as it was");
});

test("with the setting on and only an OpenAI key, the connector starts and the review is unavailable, because the reviewer is Anthropic's", async (t) => {
  const environment = await setup(t);
  const settings = { [SETTING]: "true", INNER_SIGNAL_MODE: "api", OPENAI_API_KEY: API_SETTINGS.OPENAI_API_KEY, ACKNOWLEDGE_PROVIDER_RETENTION: "true" };
  const run = await start(t, environment, { settings });
  assert.equal(run.ready.supervisorReview, "unavailable");
  assert.equal(run.ready.supervisorBackendDrafts, "unavailable");
  assert.deepEqual(reviewEvents(run), [{ event: "supervisor_review", available: false, reason: "BAD_CONFIG", backend_drafts: false }]);
  const submitted = await run.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "key-1" }, environment.tokens.scoped);
  assert.equal(submitted.structured.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
  assert.equal(submitted.structured.reasons, undefined);
});

test("blank Anthropic keys leave the connector's review unavailable even with a usable OpenAI key and priced models", async (t) => {
  const environment = await setup(t);
  for (const blank of ["", " \t "]) {
    const run = await start(t, environment, { settings: { [SETTING]: "true", ...API_SETTINGS, ANTHROPIC_API_KEY: blank } });
    assert.equal(run.ready.supervisorReview, "unavailable");
    assert.equal(run.ready.supervisorBackendDrafts, "unavailable");
    assert.deepEqual(reviewEvents(run), [{ event: "supervisor_review", available: false, reason: "BAD_CONFIG", backend_drafts: false }]);
    await run.stop();
  }
});

for (const [missing, overrides, reason] of [
  ["an Anthropic key", { ANTHROPIC_API_KEY: "" }, "BAD_CONFIG"],
  ["the retention acknowledgement", { ACKNOWLEDGE_PROVIDER_RETENTION: "false" }, "RETENTION_ACK_REQUIRED"],
  ["an audit price", { ANTHROPIC_MODEL: "synthetic-unpriced-audit" }, "NO_PRICE_FOR_MODEL"],
  ["a renderer price", { RESPONSE_RENDERER_MODEL: "synthetic-unpriced-renderer" }, "NO_PRICE_FOR_MODEL"]
]) {
  test(`a connector missing ${missing} leaves the spend ledger lock free`, async (t) => {
    const environment = await setup(t);
    const file = path.join(environment.base, "shared-spend.json");
    const settings = { [SETTING]: "true", ...API_SETTINGS, [SPEND_SETTING]: file };
    const misconfigured = await start(t, environment, { settings: { ...settings, ...overrides } });
    assert.equal(misconfigured.ready.supervisorReview, "unavailable");
    assert.deepEqual(reviewEvents(misconfigured), [{ event: "supervisor_review", available: false, reason, backend_drafts: false }]);
    await assert.rejects(fs.stat(`${file}.lock`), { code: "ENOENT" });

    const replacement = await start(t, environment, { settings });
    assert.equal(replacement.ready.supervisorReview, "available");
    assert.ok((await fs.stat(`${file}.lock`)).isFile());
  });
}

const putFifo = (file) => execFileSync("mkfifo", [file]);
for (const [description, putFile, suffix = "", readyTimeoutMs] of [
  ["a directory", (file) => fs.mkdir(file)],
  ["a symlink loop", (file) => fs.symlink(path.basename(file), file)],
  ["corrupt JSON", (file) => fs.writeFile(file, "{broken")],
  ["a FIFO at the ledger path", putFifo, "", 5_000],
  ["a FIFO at the lock path", putFifo, ".lock", 5_000],
  ["a future date", (file) => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    return fs.writeFile(file, JSON.stringify({ day: tomorrow, spendUnits: 0 }));
  }]
]) {
  test(`a spending ledger with ${description} disables review at startup and leaves the lock free`, async (t) => {
    const environment = await setup(t);
    const file = path.join(environment.base, "shared-spend.json");
    const settings = { [SETTING]: "true", ...API_SETTINGS, [SPEND_SETTING]: file };
    const unusablePath = file + suffix;
    await putFile(unusablePath);

    const unusable = await start(t, environment, { settings, readyTimeoutMs });
    assert.equal(unusable.ready.supervisorReview, "unavailable");
    assert.equal(unusable.ready.supervisorBackendDrafts, "unavailable");
    const reason = "SUPERVISOR_SPEND_LEDGER_UNREADABLE";
    assert.deepEqual(reviewEvents(unusable), [{ event: "supervisor_review", available: false, reason, backend_drafts: false }]);
    const answer = await unusable.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "ledger-unreadable" }, environment.tokens.scoped);
    assert.equal(answer.isError, true);
    assert.deepEqual(answer.structured, { code: "SUPERVISOR_REVIEW_UNAVAILABLE", reasons: [reason] });

    await fs.rm(unusablePath, { recursive: true });
    assert.equal((await start(t, environment, { settings })).ready.supervisorReview, "available");
  });
}

test("two connector processes cannot share a spend ledger and a contender does not read it", async (t) => {
  const environment = await setup(t);
  const file = path.join(environment.base, "shared-spend.json");
  const settings = { [SETTING]: "true", ...API_SETTINGS, [SPEND_SETTING]: file };
  const first = await start(t, environment, { settings });
  assert.equal(first.ready.supervisorReview, "available");
  await fs.writeFile(file, "{broken", { flag: "wx" });
  const contender = await start(t, environment, { settings });
  assert.equal(contender.ready.supervisorReview, "unavailable");
  assert.equal(contender.ready.supervisorBackendDrafts, "unavailable");
  assert.deepEqual(reviewEvents(contender), [{ event: "supervisor_review", available: false, reason: "SUPERVISOR_SPEND_LEDGER_BUSY", backend_drafts: false }]);
  const answer = await contender.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "ledger-busy" }, environment.tokens.scoped);
  assert.equal(answer.isError, true);
  assert.deepEqual(answer.structured, { code: "SUPERVISOR_REVIEW_UNAVAILABLE", reasons: ["SUPERVISOR_SPEND_LEDGER_BUSY"] });
  assert.equal(await fs.readFile(file, "utf8"), "{broken");

  const other = await start(t, environment, { settings: { ...settings, [SPEND_SETTING]: path.join(environment.base, "other-spend.json") } });
  assert.equal(other.ready.supervisorReview, "available", "each ledger has its own lock");
  await first.stop();
  await fs.unlink(file);
  assert.equal((await start(t, environment, { settings })).ready.supervisorReview, "available");
});

test("starting reads the ledger once under lock and closing releases the ledger lock in the live process", async (t) => {
  const { access, rootDir } = await makeReplyEnvironment(t, { withTools: false });
  const file = path.join(rootDir, "supervisor-spend.json");
  const readFile = fs.readFile;
  let reads = 0;
  t.mock.method(fs, "readFile", async (filename, ...args) => {
    if (filename === file) reads += 1;
    return readFile(filename, ...args);
  });
  const open = () => createSupervisorReplyConnector({
    access,
    environment: { [SETTING]: "true", ...API_SETTINGS },
    loadConfigFn: () => ({ anthropicModel: API_SETTINGS.ANTHROPIC_MODEL }),
    createProvidersFn: () => ({ anthropic: scriptedProvider() })
  });
  const first = await open();
  t.after(() => first.close());
  assert.equal(first.reviewAvailable, true);
  assert.equal(reads, 1);
  assert.equal((await open()).reviewAvailable, false);
  assert.equal(reads, 1);
  await first.close();
  const next = await open();
  t.after(() => next.close());
  assert.equal(next.reviewAvailable, true);
  assert.equal(reads, 2);
});

test("in the hosted image's file layout the connector starts whether the setting is off, or on with a model", async (t) => {
  const environment = await setup(t);
  const layout = await imageLayout(t);
  const entry = path.join(layout, "src/cli/private-case-mcp.mjs");
  const off = await start(t, environment, { entry, cwd: layout });
  assert.equal(off.ready.supervisorDrafts, undefined);
  assert.ok(!(await off.toolNames()).includes("submit_reply_draft"));
  const on = await start(t, environment, { entry, cwd: layout, settings: { [SETTING]: "true", ...API_SETTINGS } });
  assert.equal(on.ready.supervisorReview, "available");
  assert.ok((await on.toolNames()).includes("submit_reply_draft"));
});

// A draft the backend writes needs the guide texts, the compiled guide graph and the romance-guide files, none of which the
// hosted image carried before. This runs the real model runtime's drafting step out of the image's file layout, with the
// repository's mock provider in place of a model service: it is the files that are being proved, not the model.
const PRODUCTION_PROBE = `
import path from "node:path";
import { pathToFileURL } from "node:url";
const [layout, vaults, caseId, fixturePath] = process.argv.slice(2);
const load = (relative) => import(pathToFileURL(path.join(layout, relative)).href);
try {
  const { loadConfig } = await load("src/core/config.mjs");
  const { createProviders } = await load("src/providers/factory.mjs");
  const { createPrivateTherapyModelRuntime } = await load("src/supervisor/private-therapy-model-runtime.mjs");
  const { createPrivateCaseAccessService } = await load("src/storage/private-case-access.mjs");
  const routineKek = Buffer.from(process.env.PROBE_ROUTINE_KEK, "base64");
  const recoverySecretBytes = Buffer.from(process.env.PROBE_RECOVERY_SECRET, "base64");
  const access = createPrivateCaseAccessService({
    rootDir: vaults,
    authorizationProvider: { async authorize() { return { allowed: true, principalId: "synthetic-probe", scopes: ["case:supervisor_draft"], purposes: [] }; } },
    keyProvider: { async getCaseKeyMaterial() { return { routineKek, recoverySecretBytes, accessAssurance: "development_external_file", provider: "development-file-provider" }; } },
    allowDevelopmentFileProvider: true
  });
  const ticket = await access.supervisorDraftAccess.authorize(caseId, { bearerToken: "synthetic-probe" });
  const config = loadConfig();
  const runtime = createPrivateTherapyModelRuntime({ privateCaseSource: access.supervisorDraftAccess.source, providers: createProviders(config, { fixturePath }), config });
  const produced = await runtime.produceCandidate({
    caseId,
    runtimeTurn: { id: "supervisor:probe", user_turn_id: "E2-user", inbound: { exact_text: "Synthetic newest client message waiting for a reply.", received_at: "2026-09-02T12:00:00.000Z" } },
    userInput: {},
    journalEvidence: null,
    authContext: ticket,
    attemptContextId: "attempt:probe",
    inboundAlreadyRecorded: true
  });
  console.log(JSON.stringify({ produced: typeof produced.exactText === "string" && produced.exactText.length > 0 }));
} catch (error) {
  console.log(JSON.stringify({ produced: false, code: error?.code ?? null, name: error?.name ?? null, message: String(error?.message ?? error).slice(0, 300) }));
}
`;

async function produceFrom(t, layout, environment, routineKek, recoverySecret) {
  const script = path.join(environment.base, `probe-${randomBytes(4).toString("hex")}.mjs`);
  await fs.writeFile(script, PRODUCTION_PROBE);
  const child = spawn(process.execPath, [script, layout, environment.vaults, CASE_ID, path.join(repositoryRoot, "fixtures/mock-responses/A001.json")], {
    cwd: layout,
    env: { ...process.env, INNER_SIGNAL_MODE: "mock", PROBE_ROUTINE_KEK: routineKek, PROBE_RECOVERY_SECRET: recoverySecret },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(() => child.kill("SIGTERM"));
  const code = await new Promise((resolve) => child.once("exit", resolve));
  const line = stdout.trim().split("\n").at(-1);
  assert.ok(line, `the probe printed nothing (exit ${code}); stderr=${stderr.slice(0, 300)}`);
  return JSON.parse(line);
}

test("every file a backend-written draft reads is in the hosted image's file layout", async (t) => {
  const environment = await setup(t);
  const layout = await imageLayout(t);
  const [routineKek, recoverySecret] = environment.secrets;
  const outcome = await produceFrom(t, layout, environment, routineKek, recoverySecret);
  assert.deepEqual(outcome, { produced: true });
});
