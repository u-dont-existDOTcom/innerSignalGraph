import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ClaudeCliProvider } from "../src/providers/claude-cli.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { buildSupervisorReviewRuntime, createSupervisorReplyConnector } from "../src/server/supervisor-reply-setup.mjs";
import { createSupervisorReplyTools, SUPERVISOR_REPLY_TOOL_DEFINITIONS } from "../src/server/supervisor-reply-tools.mjs";
import { acquireFileWriterLock } from "../src/storage/shared-case-coordinator.mjs";
import { createSupervisorReviewRunner } from "../src/supervisor/private-supervisor-review-runner.mjs";
import { CASE_ID, OTHER_CASE_ID, makeReplyEnvironment, scriptedProvider, serveReplyTools } from "./fixtures/supervisor-reply-environment.mjs";

// Which keys the reply-draft review needs. The reviewer and the repair are Anthropic's, so a draft someone else wrote is reviewed
// with an Anthropic key alone; a draft InnerSignal writes itself also needs the OpenAI key. These tests build the connector the way
// the hosted server does, from settings, with the real configuration and the real provider factory, over a real access service
// and store. The one thing scripted is the model: the two services' network addresses are answered here, so the providers, the
// choice of models and everything the review stores or approves are the product's own. Synthetic data only; the keys are made up.

const SETTING = "INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const OPENAI_URL = "https://api.openai.com/v1/responses";
const ANTHROPIC_KEY = "synthetic-anthropic-key-not-real";
const OPENAI_KEY = "synthetic-openai-key-not-real";
const MODEL = "claude-sonnet-5-5";
const CAP_SETTING = "INNER_SIGNAL_SUPERVISOR_DAILY_CAP_USD";
const MONTHLY_CAP_SETTING = "INNER_SIGNAL_SUPERVISOR_MONTHLY_CAP_USD";
const SPEND_SETTING = "INNER_SIGNAL_SUPERVISOR_SPEND_FILE";
const API = Object.freeze({ INNER_SIGNAL_MODE: "api", ACKNOWLEDGE_PROVIDER_RETENTION: "true" });
const PRICED_API = { ...API, ANTHROPIC_MODEL: MODEL };
// Every setting that changes which models or how many attempts the review uses. A test sets the ones it means; the rest are cleared,
// whatever the developer's shell holds.
const CONTROLLED = ["INNER_SIGNAL_MODE", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ACKNOWLEDGE_PROVIDER_RETENTION", "OPENAI_MODEL", "ANTHROPIC_MODEL",
  "RESPONSE_RENDERER_MODEL", "PRIVATE_RUNTIME_INVOCATION_ATTEMPTS", "REQUEST_TIMEOUT_MS", "ALLOW_CLAUDE_FABLE_USAGE", SETTING, CAP_SETTING, MONTHLY_CAP_SETTING, SPEND_SETTING,
  "MAX_OUTPUT_TOKENS", "CLAUDE_COMMAND", "CODEX_COMMAND", "ANTHROPIC_AUTH_TOKEN", "SYNTHETIC_CHILD_ENV_FILE", "THERAPY_PROCESSING_MODE"];

function setEnvironment(t, values) {
  const original = Object.fromEntries(CONTROLLED.map((key) => [key, process.env[key]]));
  for (const key of CONTROLLED) delete process.env[key];
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

// The two model services at the network edge. An audit answers what `verdicts` say, in turn; a repair answers a synthetic repair;
// the first backend-drafting step returns a billable refusal, so it reaches settlement without a whole pipeline being scripted. Every request is recorded with the key it carried and the model it asked for. Addresses other
// than the two services go through untouched, which is how the test talks to its own connector.
function modelServices(t, { verdicts = ["pass"], usage = { input_tokens: 1, output_tokens: 1 }, backendUsage = { input_tokens: 100, output_tokens: 100 }, beforeRequest, openaiResponse, backendResponse } = {}) {
  const requests = [];
  const counts = { audit: 0, repair: 0, other: 0, openai: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== ANTHROPIC_URL && url !== OPENAI_URL) {
      assert.equal(new URL(url).hostname, "127.0.0.1", "only the local connector may use the real fetch");
      return realFetch(input, init);
    }
    const headers = new Headers(init.headers);
    const body = JSON.parse(init.body);
    if (url === OPENAI_URL) {
      counts.openai += 1;
      requests.push({ url, stage: "openai", key: headers.get("authorization"), model: body.model });
      if (openaiResponse) return openaiResponse(counts.openai);
      return Response.json({ error: { type: "api_error", message: "synthetic outage" } }, { status: 500 });
    }
    const prompt = body.messages[0].content;
    const stage = prompt.startsWith("AUTHORIZED AUDIT PACKET\n") ? "audit" : prompt.startsWith("AUTHORIZED REPAIR PACKET\n") ? "repair" : "other";
    counts[stage] += 1;
    const [system] = Array.isArray(body.system) ? body.system : [];
    requests.push({ url, stage, key: headers.get("x-api-key"), model: body.model, bodyBytes: Buffer.byteLength(init.body), maxOutputTokens: body.max_tokens, cachedSystem: system?.type === "text" && Boolean(system.text) && system.cache_control?.type === "ephemeral" });
    await beforeRequest?.(stage);
    if (stage === "other") {
      if (backendResponse) return backendResponse(counts.other);
      return Response.json({ stop_reason: "refusal", usage: backendUsage });
    }
    const id = `msg_synthetic_${requests.length}`;
    let text;
    if (stage === "audit") {
      const packet = JSON.parse(prompt.slice("AUTHORIZED AUDIT PACKET\n".length));
      const verdict = verdicts[counts.audit - 1] ?? verdicts.at(-1);
      text = JSON.stringify({
        findings: verdict === "pass" ? [] : [{ id: `finding:${counts.audit}`, code: "SYNTHETIC_UNCERTAINTY", severity: "substantive", summary: "Synthetic repair is required." }],
        repair_induced_checks: packet.repair_induced_error_checks
      });
    } else {
      text = JSON.stringify({ exact_text: `Synthetic repaired reply ${counts.repair}.` });
    }
    return Response.json(
      { id, type: "message", role: "assistant", model: body.model, content: [{ type: "text", text }], stop_reason: "end_turn", usage },
      { headers: { "request-id": `req_${id}` } }
    );
  };
  t.after(() => { globalThis.fetch = realFetch; });
  return { requests, counts, stages: () => requests.map((request) => request.stage) };
}

// The connector as the hosted server builds it: from settings, with the real configuration and provider factory. `built` records
// what the factory built, so a test can see which providers exist.
async function hostedConnector(t, settings, { runnerOptions, ...modelOptions } = {}) {
  setEnvironment(t, { [SETTING]: "true", ...settings });
  const env = await makeReplyEnvironment(t, { withTools: false });
  const services = modelServices(t, modelOptions);
  const events = [];
  const built = [];
  const tools = await createSupervisorReplyConnector({
    access: env.access,
    environment: process.env,
    // These calls must come back with the review's outcome (an audit, a repair and a second audit, through local model-service
    // stubs and the encrypted store), which took over 5 s under the full suite's load; they wait for it.
    runnerOptions: { budgetMs: 30_000, cooldownMs: 0, ...runnerOptions },
    log: (event) => events.push(event),
    createProvidersFn: (config, options) => {
      const providers = createProviders(config, options);
      built.push(providers);
      return providers;
    }
  });
  const served = await serveReplyTools(t, { access: env.access, tools });
  t.after(() => tools.close());
  return { env, tools, services, events, built, ...served };
}

const REPAIRED_ONCE = ["audit", "repair", "audit"];

// A draft someone else wrote, found wanting once, repaired, and approved; then the exact approved words exported.
async function reviewAnExternalDraft(rig, key) {
  const submitted = await rig.submit({ text: "Synthetic outside reply.", idempotency_key: key });
  assert.equal(submitted.status, "approved");
  assert.equal(submitted.exportable, true);
  assert.equal(submitted.artifact.root_source, "external_draft");
  assert.equal(submitted.artifact.review.repair_cycle, 1);
  const exported = await rig.ok("export_approved_reply", { case_id: CASE_ID, artifact_id: submitted.artifact.artifact_id });
  assert.equal(exported.client_text, "Synthetic repaired reply 1.");
  return submitted;
}

test("with only an Anthropic key, a draft someone else wrote is reviewed, repaired and approved, and no OpenAI provider is built or called", async (t) => {
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY }, { verdicts: ["fail", "pass"] });
  assert.equal(rig.tools.reviewAvailable, true);
  assert.equal(rig.tools.backendDraftsAvailable, false);
  assert.deepEqual(rig.events, [{ event: "supervisor_review", available: true, reason: null, backend_drafts: false }]);
  assert.deepEqual(rig.built.map((providers) => Object.keys(providers)), [["anthropic", "renderer"]], "only the Anthropic providers were built");

  await reviewAnExternalDraft(rig, "key-anthropic-only");
  assert.deepEqual(rig.services.stages(), REPAIRED_ONCE, "the draft was audited, repaired and audited again, by the model service and nothing else");
  assert.ok(rig.services.requests.every((request) => request.url === ANTHROPIC_URL && request.key === ANTHROPIC_KEY), "every request went to Anthropic with the Anthropic key");
  assert.ok(rig.services.requests.every((request) => request.cachedSystem), "every audit and repair opts in to system caching");
  const spend = JSON.parse(await fs.readFile(path.join(rig.env.rootDir, "supervisor-spend.json"), "utf8"));
  assert.equal(spend.spendUnits, 360, "the default private-root ledger includes both audits and the repair");
  assert.equal(rig.services.counts.openai, 0, "OpenAI was never called");
  const record = await rig.env.reload();
  assert.equal(record.candidate_responses.filter((candidate) => candidate.status === "approved_for_delivery").length, 1);
});

test("with only an Anthropic key, asking InnerSignal to write the draft is refused before anything is stored or any model is asked, and says why in plain words", async (t) => {
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY });
  const before = await rig.env.fingerprint();
  const answer = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "key-backend-only-anthropic" });
  assert.equal(answer.status, 200);
  assert.equal(answer.isError, true);
  assert.equal(answer.structured.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
  assert.deepEqual(answer.structured.reasons, ["backend_drafts_need_openai_key"]);
  assert.match(answer.text, /only on a deployment that has an OpenAI key as well as an Anthropic one/u);
  assert.match(answer.text, /external_draft/u, "it says what can be done instead");
  assert.equal(rig.services.requests.length, 0, "no model was asked");
  assert.equal(await rig.env.fingerprint(), before, "nothing was stored: no draft, no candidate, no event");

  // A caller without the permission is turned away at sign-in and learns nothing about how the deployment is configured.
  const withoutPermission = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "key-no-permission" }, "token-read-audit");
  assert.equal(withoutPermission.status, 401);
  assert.doesNotMatch(JSON.stringify(withoutPermission.body), /OpenAI|backend_drafts_need_openai_key/u);

  // The tool's own description says the same, so a caller knows before it asks.
  const description = (await rig.list()).find((tool) => tool.name === "submit_reply_draft").description;
  assert.match(description, /only on a deployment that has an OpenAI key as well as an Anthropic one/u);
  assert.match(description, /only the Anthropic key backend_produced is refused with SUPERVISOR_REVIEW_UNAVAILABLE and nothing is stored/u);
  assert.equal(description, SUPERVISOR_REPLY_TOOL_DEFINITIONS.find((tool) => tool.name === "submit_reply_draft").description);

  // Nothing else is switched off: the case can be read, and a draft someone else wrote is still taken for review.
  assert.ok(await rig.ok("get_reply_draft_context", { case_id: CASE_ID }));
  const external = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic outside reply.", idempotency_key: "key-external-after" });
  assert.notEqual(external.structured?.code, "SUPERVISOR_REVIEW_UNAVAILABLE", "an external draft is not refused for the missing OpenAI key");
});

test("an unpriced audit or repair model leaves review unavailable from startup", async (t) => {
  for (const models of [{}, { ANTHROPIC_MODEL: "synthetic-unpriced-audit", RESPONSE_RENDERER_MODEL: MODEL }, { ANTHROPIC_MODEL: MODEL, RESPONSE_RENDERER_MODEL: "synthetic-unpriced-repair" }]) {
    await t.test(JSON.stringify(models), async (sub) => {
      const rig = await hostedConnector(sub, { ...API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, ...models });
      assert.equal(rig.tools.reviewAvailable, false);
      assert.equal(rig.tools.backendDraftsAvailable, false);
      assert.deepEqual(rig.events, [{ event: "supervisor_review", available: false, reason: "NO_PRICE_FOR_MODEL", backend_drafts: false }]);
      const before = await rig.env.fingerprint();
      const answer = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "unpriced" });
      assert.equal(answer.isError, true);
      assert.deepEqual(answer.structured, { code: "SUPERVISOR_REVIEW_UNAVAILABLE", reasons: ["NO_PRICE_FOR_MODEL"] });
      assert.equal(answer.text, 'InnerSignal cannot review a draft because an Anthropic model used for review has no price. Nothing was approved.\n{"reasons":["NO_PRICE_FOR_MODEL"]}');
      assert.equal(rig.services.requests.length, 0);
      assert.equal(await rig.env.fingerprint(), before);
    });
  }
});

const CAP_REFUSAL = "InnerSignal cannot review a draft right now because the Anthropic daily spending cap was reached. Nothing was approved.";

for (const [change, period, spendUnits, monthSpendUnits, replace] of [
  ["deleted", "daily", 50_000_000, 50_000_000, (file) => fs.unlink(file)],
  ["lowered", "monthly", 0, 1_500_000_000, async (file, entry) => {
    const replacement = `${file}.replacement`;
    await fs.writeFile(replacement, JSON.stringify({ ...entry, monthSpendUnits: 0 }));
    await fs.rename(replacement, file);
  }]
]) {
  test(`the first call keeps the startup ${period} balance when the ledger is ${change}`, async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-spend-startup-"));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, "spend.json");
    const day = new Date().toISOString().slice(0, 10);
    const entry = { day, month: day.slice(0, 7), spendUnits, monthSpendUnits };
    await fs.writeFile(file, JSON.stringify(entry));
    const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, [SPEND_SETTING]: file });
    assert.equal(rig.tools.reviewAvailable, true);
    await replace(file, entry);

    const answer = await rig.refused("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "startup-balance" });
    assert.equal(answer.code, `SUPERVISOR_${period.toUpperCase()}_CAP_REACHED`);
    assert.equal(rig.services.requests.length, 0);
  });
}

test("a ledger read failure after startup refuses the review with the fixed tool code", async (t) => {
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY });
  assert.equal(rig.tools.reviewAvailable, true);
  const file = path.join(rig.env.rootDir, "supervisor-spend.json");
  const readFile = fs.readFile;
  t.mock.method(fs, "readFile", async (filename, ...args) => {
    if (filename === file) throw Object.assign(new Error("synthetic permission denied"), { code: "EACCES" });
    return readFile(filename, ...args);
  });
  const idempotency_key = "ledger-read-failure";
  const answer = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key });
  const code = "SUPERVISOR_SPEND_LEDGER_UNREADABLE";
  assert.equal(answer.isError, true);
  assert.deepEqual(answer.structured, { code });
  assert.equal(answer.text, "InnerSignal cannot review a draft right now because the Anthropic spending ledger is unusable. Nothing was approved.");
  assert.equal((await rig.refused("get_reply_draft_status", { case_id: CASE_ID, idempotency_key })).code, code);
  assert.equal(rig.services.requests.length, 0);
  assert.ok((await rig.env.reload()).candidate_responses.every((candidate) => candidate.status !== "approved_for_delivery"));
});

test("an above-hold drafting receipt stops review with the fixed tool refusal", async (t) => {
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY, PRIVATE_RUNTIME_INVOCATION_ATTEMPTS: "1" }, {
    backendUsage: { input_tokens: 0, output_tokens: 200_000 }
  });
  const backend = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "over-hold-backend" });
  const external = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "after-over-hold" });
  for (const answer of [backend, external]) {
    assert.equal(answer.isError, true);
    assert.deepEqual(answer.structured, { code: "SUPERVISOR_SPEND_ABOVE_HOLD" });
    assert.equal(answer.text, "InnerSignal cannot review a draft right now because an Anthropic receipt exceeded its spending hold. Nothing was approved.");
  }
  assert.deepEqual(rig.services.stages(), ["other"]);
  assert.ok((await rig.env.reload()).candidate_responses.every((candidate) => candidate.status !== "approved_for_delivery"));
  const spend = JSON.parse(await fs.readFile(path.join(rig.env.rootDir, "supervisor-spend.json"), "utf8"));
  assert.equal(spend.spendUnits, 20_000_000);
  assert.equal(spend.monthSpendUnits, spend.spendUnits);
});

test("a charged audit reaches the cap before the repair and no reply is approved", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-spend-override-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "custom-spend.json");
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, [CAP_SETTING]: "1.5", [SPEND_SETTING]: file, MAX_OUTPUT_TOKENS: "90000" }, {
    verdicts: ["fail"], usage: { input_tokens: 0, output_tokens: 90_000 }
  });
  const answer = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "capped-repair" });
  assert.equal(answer.isError, true);
  assert.deepEqual(answer.structured, { code: "SUPERVISOR_DAILY_CAP_REACHED" });
  assert.equal(answer.text, CAP_REFUSAL);
  const status = await rig.refused("get_reply_draft_status", { case_id: CASE_ID, idempotency_key: "capped-repair" });
  assert.equal(status.code, "SUPERVISOR_DAILY_CAP_REACHED");
  assert.deepEqual(rig.services.stages(), ["audit"], "neither repair nor a retry sent an Anthropic request");
  assert.ok((await rig.env.reload()).candidate_responses.every((candidate) => candidate.status !== "approved_for_delivery"));
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).spendUnits, 9_000_000);
  await assert.rejects(fs.stat(path.join(rig.env.rootDir, "supervisor-spend.json")), { code: "ENOENT" });
});

for (const [setting, period] of [[CAP_SETTING, "daily"], [MONTHLY_CAP_SETTING, "monthly"]]) {
  test(`a zero ${period} cap blocks the first call of backend drafting`, async (t) => {
    const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY, [setting]: "0" });
    const before = await rig.env.fingerprint();
    const answer = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "capped-backend" });
    assert.equal(answer.isError, true);
    assert.deepEqual(answer.structured, { code: `SUPERVISOR_${period.toUpperCase()}_CAP_REACHED` });
    assert.equal(answer.text, CAP_REFUSAL.replace("daily", period));
    assert.deepEqual(rig.services.stages(), []);
    assert.equal(await rig.env.fingerprint(), before);
  });
}

test("concurrent case reviews share one cap and a missing usage receipt retains the hold", { timeout: 10_000 }, async (t) => {
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: held, resolve: release } = Promise.withResolvers();
  t.after(release);
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, [CAP_SETTING]: "1.5", MAX_OUTPUT_TOKENS: "90000" }, {
    usage: null,
    runnerOptions: { budgetMs: 200 },
    beforeRequest: () => { markStarted(); return held; }
  });
  const first = rig.submit({ text: "Synthetic first reply.", idempotency_key: "first" });
  await started;
  const second = await rig.submit({ case_id: OTHER_CASE_ID, text: "Synthetic second reply.", idempotency_key: "second" });
  assert.equal(second.status, "reviewing");
  assert.deepEqual(rig.services.stages(), ["audit"], "second case is waiting for the first call to settle");
  release();
  await first;
  // The case vault can still be locked by the background review after the submit returns.
  const finishedStatus = async (case_id, idempotency_key) => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const result = await rig.call("get_reply_draft_status", { case_id, idempotency_key });
      if (result.body.error?.data?.code !== "PRIVATE_ROOT_WRITER_ACTIVE" && result.structured?.status !== "reviewing") {
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result;
      }
      await delay(25);
    }
    assert.fail("the background review did not finish");
  };
  const firstStatus = await finishedStatus(CASE_ID, "first");
  assert.equal(firstStatus.structured.status, "approved");
  const secondStatus = await finishedStatus(OTHER_CASE_ID, "second");
  assert.equal(secondStatus.isError, true);
  assert.equal(secondStatus.structured.code, "SUPERVISOR_DAILY_CAP_REACHED");
  assert.deepEqual(rig.services.stages(), ["audit"]);
  const spend = JSON.parse(await fs.readFile(path.join(rig.env.rootDir, "supervisor-spend.json"), "utf8"));
  const [audit] = rig.services.requests;
  assert.equal(spend.spendUnits, audit.bodyBytes * 40 + audit.maxOutputTokens * 100);
});

test("in the Anthropic-only setup ANTHROPIC_MODEL, once set, is the model of the reviewer and of the repair", async (t) => {
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY }, { verdicts: ["fail", "pass"] });
  await reviewAnExternalDraft(rig, "key-explicit-model");
  assert.deepEqual(rig.services.requests.map((request) => [request.stage, request.model]), [
    ["audit", MODEL],
    ["repair", MODEL],
    ["audit", MODEL]
  ]);
});

test("with only an OpenAI key the review stays unavailable, because the reviewer is Anthropic's: nothing is built, called or stored", async (t) => {
  const rig = await hostedConnector(t, { ...API, OPENAI_API_KEY: OPENAI_KEY });
  assert.equal(rig.tools.reviewAvailable, false);
  assert.equal(rig.tools.backendDraftsAvailable, false);
  assert.deepEqual(rig.events, [{ event: "supervisor_review", available: false, reason: "BAD_CONFIG", backend_drafts: false }]);
  assert.deepEqual(rig.built, [], "no provider was built, not even an OpenAI one");
  const before = await rig.env.fingerprint();
  for (const [source, extra] of [["external_draft", { text: "Synthetic outside reply." }], ["backend_produced", {}]]) {
    const answer = await rig.call("submit_reply_draft", { case_id: CASE_ID, source, idempotency_key: `key-openai-only-${source}`, ...extra });
    assert.equal(answer.isError, true, `${source} is refused`);
    assert.equal(answer.structured.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
    assert.equal(answer.structured.reasons, undefined, "the plain refusal, without the OpenAI-key reason");
    assert.doesNotMatch(answer.text, /OpenAI/u);
  }
  assert.equal(rig.services.requests.length, 0, "no model was asked");
  assert.equal(await rig.env.fingerprint(), before, "nothing was stored");
  assert.ok(await rig.ok("get_reply_draft_context", { case_id: CASE_ID }), "the case can still be read");
});

test("with both keys everything works as it did: Anthropic reviews, and InnerSignal's own drafting is attempted", async (t) => {
  const rig = await hostedConnector(t, { ...PRICED_API, OPENAI_API_KEY: OPENAI_KEY, ANTHROPIC_API_KEY: ANTHROPIC_KEY, PRIVATE_RUNTIME_INVOCATION_ATTEMPTS: "1" }, { verdicts: ["fail", "pass"] });
  assert.equal(rig.tools.reviewAvailable, true);
  assert.equal(rig.tools.backendDraftsAvailable, true);
  assert.deepEqual(rig.events, [{ event: "supervisor_review", available: true, reason: null, backend_drafts: true }]);
  assert.deepEqual(rig.built.map((providers) => Object.keys(providers)), [["openai", "anthropic", "renderer"]]);
  assert.equal(rig.built[0].openai.apiKey, OPENAI_KEY);
  assert.equal(rig.built[0].anthropic.apiKey, ANTHROPIC_KEY);

  await reviewAnExternalDraft(rig, "key-both-keys");
  assert.deepEqual(rig.services.stages(), REPAIRED_ONCE);
  assert.ok(rig.services.requests.every((request) => request.url === ANTHROPIC_URL && request.key === ANTHROPIC_KEY), "reviewing a draft still uses Anthropic alone");
  assert.equal(rig.services.counts.openai, 0);

  // InnerSignal's own drafting is not refused up front. It starts (the model service sees the first step of the writing pipeline),
  // settles the model's billable refusal, and then stores nothing and approves nothing.
  const before = await rig.env.reload();
  const answer = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "key-both-backend" });
  assert.equal(answer.isError, true);
  assert.equal(answer.structured.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
  assert.equal(answer.structured.reasons, undefined, "not the missing-key refusal");
  assert.ok(rig.services.counts.other >= 1, "the step that writes a draft was reached");
  assert.deepEqual(await rig.env.reload(), before, "a drafting step that failed stored nothing in the case");
  assert.ok(rig.services.requests.filter((request) => request.stage === "other").every((request) => request.cachedSystem));
  const spend = JSON.parse(await fs.readFile(path.join(rig.env.rootDir, "supervisor-spend.json"), "utf8"));
  assert.equal(spend.spendUnits, 360 + 12_000 * rig.services.counts.other, "backend drafting adds its billed usage");
  assert.equal(spend.monthSpendUnits, spend.spendUnits);
});

for (const failure of ["EACCES", "EROFS", "ENOENT", "flock failure"]) {
  test(`a spending ledger lock with ${failure} disables review with the fixed ledger reason`, async (t) => {
    const { access, rootDir } = await makeReplyEnvironment(t, { withTools: false });
    const file = path.join(rootDir, failure === "ENOENT" ? "missing/spend.json" : "spend.json");
    const lockPath = `${file}.lock`;
    if (failure === "flock failure") {
      await fs.writeFile(path.join(rootDir, "flock"), "#!/bin/sh\nexit 71\n", { mode: 0o700 });
      const originalPath = process.env.PATH;
      process.env.PATH = `${rootDir}:${originalPath}`;
      t.after(() => { process.env.PATH = originalPath; });
    } else if (failure !== "ENOENT") {
      await fs.writeFile(lockPath, "");
      const open = fs.open;
      t.mock.method(fs, "open", async (name, ...args) => {
        if (name === lockPath) throw Object.assign(new Error("synthetic lock open failure"), { code: failure });
        return open(name, ...args);
      });
    }
    const events = [];
    const tools = await createSupervisorReplyConnector({
      access,
      environment: { [SETTING]: "true", ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, [SPEND_SETTING]: file },
      log: (event) => events.push(event)
    });
    t.after(() => tools.close());
    assert.equal(tools.reviewAvailable, false);
    const reason = "SUPERVISOR_SPEND_LEDGER_UNREADABLE";
    assert.deepEqual(events, [{ event: "supervisor_review", available: false, reason, backend_drafts: false }]);
    const result = await tools.call("submit_reply_draft", {
      case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "lock-unreadable"
    }, { bearerToken: "token-reply-only" });
    assert.equal(result.toolError?.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
    assert.deepEqual(result.toolError.details, { reasons: [reason] });
  });
}

test("authorization still pending at shutdown cannot submit a review after the ledger unlocks", async (t) => {
  const env = await makeReplyEnvironment(t, { withTools: false });
  const draftAccess = env.access.supervisorDraftAccess;
  const authorizationStarted = Promise.withResolvers();
  const finishAuthorization = Promise.withResolvers();
  const runnerClock = t.mock.fn(Date.now);
  const services = modelServices(t);
  const tools = await createSupervisorReplyConnector({
    access: {
      ...env.access,
      supervisorDraftAccess: {
        ...draftAccess,
        async authorize(...args) {
          authorizationStarted.resolve();
          await finishAuthorization.promise;
          return draftAccess.authorize(...args);
        }
      }
    },
    environment: { [SETTING]: "true", ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY },
    runnerOptions: { now: runnerClock }
  });
  t.after(() => tools.close());
  const before = await env.fingerprint();
  const submission = tools.call("submit_reply_draft", {
    case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "shutdown-authorization"
  }, { bearerToken: "token-reply-only" });
  await authorizationStarted.promise;
  try {
    await tools.close();
    const replacement = await acquireFileWriterLock({ lockPath: path.join(env.rootDir, "supervisor-spend.json.lock") });
    try {
      finishAuthorization.resolve();
      assert.equal((await submission).toolError?.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
      assert.equal(runnerClock.mock.callCount(), 0, "the submission did not enter the runner");
      assert.deepEqual(services.requests, []);
      assert.equal(await env.fingerprint(), before);
    } finally {
      await replacement.release();
    }
  } finally {
    finishAuthorization.resolve();
    await submission;
  }
});

test("shutdown stops queued reviews and a status call waiting to resume a stored review", async () => {
  const runner = createSupervisorReviewRunner();
  const occupied = Promise.withResolvers();
  const readingStatus = Promise.withResolvers();
  const finishStatus = Promise.withResolvers();
  let closing = false;
  const tools = createSupervisorReplyTools({
    draftAccess: { async authorize() {} },
    drafts: {
      submitCandidateForReview: () => assert.fail("a queued review started during shutdown"),
      async getReviewStatus() {
        readingStatus.resolve();
        await finishStatus.promise;
        return { status: "reviewing" };
      },
      resumeReview: () => assert.fail("a stored review resumed during shutdown")
    },
    runner,
    reviewAvailable: true,
    isClosing: () => closing
  });
  const active = runner.run({ caseId: CASE_ID, identity: "active", work: () => occupied.promise });
  const queued = tools.call("submit_reply_draft", {
    case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "shutdown-queued"
  });
  const status = tools.call("get_reply_draft_status", { case_id: CASE_ID, idempotency_key: "shutdown-resume" });
  await readingStatus.promise;
  const beforeClose = runner.stats();
  closing = true;
  finishStatus.resolve();
  occupied.resolve();
  const [submission, resumed] = await Promise.all([queued, status, active]);
  assert.equal(beforeClose.waiting, 1);
  assert.equal(submission.toolError?.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
  assert.equal(resumed.toolError?.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
});

test("shutdown prevents an in-flight audit from dispatching an Anthropic repair", async (t) => {
  const auditing = Promise.withResolvers();
  const finishAudit = Promise.withResolvers();
  const rig = await hostedConnector(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY }, {
    verdicts: ["fail", "pass"],
    async beforeRequest(stage) {
      if (stage === "audit") {
        auditing.resolve();
        await finishAudit.promise;
      }
    }
  });
  const submission = rig.call("submit_reply_draft", {
    case_id: CASE_ID, source: "external_draft", text: "Synthetic reply.", idempotency_key: "shutdown-repair"
  });
  await auditing.promise;
  const closing = rig.tools.close();
  finishAudit.resolve();
  await closing;
  const answer = await submission;
  assert.deepEqual(rig.services.stages(), ["audit"]);
  assert.equal(answer.structured?.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
});

test("shutdown waits for a parallel Anthropic call to settle after forensic review finishes", async (t) => {
  const fixture = JSON.parse(await fs.readFile(new URL("../fixtures/mock-responses/A001.json", import.meta.url), "utf8"));
  const extraction = {
    ...fixture.anthropic.case_extraction,
    path_update: null,
    relational_readiness: null,
    romance_guide_context: null,
    threat_pathway: null,
    compatibility_assessment: null
  };
  const audit = {
    ...fixture.openai.case_audit,
    corrected_strategy_review: null,
    invalidate_strategy_review: false,
    corrected_romance_guide_context: null,
    invalidate_romance_guide_context: false,
    corrected_threat_pathway: null,
    invalidate_threat_pathway: false,
    corrected_compatibility_assessment: null,
    invalidate_compatibility_assessment: false
  };
  const inFlight = Promise.withResolvers();
  const finishAnthropic = Promise.withResolvers();
  const usage = { input_tokens: 0, output_tokens: 10 };
  const rig = await hostedConnector(t, {
    ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY,
    THERAPY_PROCESSING_MODE: "forensic", PRIVATE_RUNTIME_INVOCATION_ATTEMPTS: "1"
  }, {
    async openaiResponse(call) {
      if (call === 1) return Response.json({ output_text: JSON.stringify(audit) });
      await inFlight.promise;
      return Response.json({ error: { type: "api_error" } }, { status: 500 });
    },
    async backendResponse(call) {
      if (call === 1) {
        return Response.json({ content: [{ type: "text", text: JSON.stringify(extraction) }], usage });
      }
      inFlight.resolve();
      await finishAnthropic.promise;
      return Response.json({ stop_reason: "refusal", usage });
    }
  });
  const file = path.join(rig.env.rootDir, "supervisor-spend.json");
  const acquire = () => acquireFileWriterLock({ lockPath: `${file}.lock` });
  let closing;
  try {
    const answer = await rig.refused("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "forensic-shutdown" });
    assert.equal(answer.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
    assert.deepEqual(rig.services.stages(), ["other", "openai", "openai", "other"]);
    assert.ok(JSON.parse(await fs.readFile(file, "utf8")).spendUnits > 2_000, "the parallel call still has a hold");
    closing = rig.tools.close();
    await assert.rejects(async () => {
      const contender = await acquire();
      await contender.release();
    }, { code: "PRIVATE_ROOT_WRITER_ACTIVE" });
  } finally {
    inFlight.resolve();
    finishAnthropic.resolve();
    await closing;
  }
  const next = await acquire();
  try {
    const balance = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(balance.spendUnits, 2_000);
    assert.equal(balance.monthSpendUnits, 2_000);
  } finally {
    await next.release();
  }
});

test("a key that is blank counts as no key: no OpenAI provider is built from it", async (t) => {
  for (const blank of ["", "   "]) {
    await t.test(`an OpenAI key of ${JSON.stringify(blank)}`, async (sub) => {
      const rig = await hostedConnector(sub, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: blank });
      assert.equal(rig.tools.reviewAvailable, true);
      assert.equal(rig.tools.backendDraftsAvailable, false);
      assert.deepEqual(rig.built.map((providers) => Object.keys(providers)), [["anthropic", "renderer"]]);
    });
  }
});

test("in CLI mode backend drafting and CLI capability checks cannot inherit Anthropic credentials", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-cli-env-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const command = path.join(dir, "synthetic-cli");
  const marker = path.join(dir, "child-env.jsonl");
  await fs.writeFile(command, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const kind = args.includes("--help") ? "probe" : args.includes("-p") ? "draft" : "codex";
fs.appendFileSync(process.env.SYNTHETIC_CHILD_ENV_FILE, JSON.stringify({
  kind,
  key: Object.hasOwn(process.env, "ANTHROPIC_API_KEY"),
  token: Object.hasOwn(process.env, "ANTHROPIC_AUTH_TOKEN")
}) + "\\n");
if (kind === "probe") console.log("--print --output-format --json-schema --output-schema --output-last-message");
else process.exitCode = 9;
`, { mode: 0o700 });
  const rig = await hostedConnector(t, {
    INNER_SIGNAL_MODE: "cli", ANTHROPIC_MODEL: MODEL, PRIVATE_RUNTIME_INVOCATION_ATTEMPTS: "1",
    ANTHROPIC_API_KEY: ANTHROPIC_KEY, ANTHROPIC_AUTH_TOKEN: "synthetic-anthropic-auth-token",
    CLAUDE_COMMAND: command, CODEX_COMMAND: command, SYNTHETIC_CHILD_ENV_FILE: marker
  });
  const result = await rig.refused("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: "cli-draft" });
  assert.equal(result.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
  await assert.rejects(rig.built[0].openai.generate({ system: "Synthetic rules", user: "Synthetic request", outputSchema: { type: "object" } }),
    /Codex CLI exited with status 9/u);
  const children = (await fs.readFile(marker, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(children.map(({ kind }) => kind), ["probe", "draft", "probe", "codex"]);
  assert.ok(children.every(({ key, token }) => !key && !token), "each child lacks both variables");
  await assert.rejects(fs.stat(path.join(rig.env.rootDir, "supervisor-spend.json.lock")), { code: "ENOENT" });
});

test("a supplied CLI environment builds CLI providers even when the process is configured for API mode", async (t) => {
  setEnvironment(t, { ...PRICED_API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY });
  const { access, rootDir } = await makeReplyEnvironment(t, { withTools: false });
  const environment = { [SETTING]: "true", INNER_SIGNAL_MODE: "cli", CLAUDE_COMMAND: "synthetic-supplied-claude" };
  let providers;
  const connector = await createSupervisorReplyConnector({
    access,
    environment,
    createProvidersFn(config, options) {
      providers = createProviders(config, options);
      return providers;
    }
  });
  t.after(() => connector.close());
  assert.equal(connector.reviewAvailable, true);
  assert.ok(providers.anthropic instanceof ClaudeCliProvider);
  assert.equal(providers.anthropic.command, environment.CLAUDE_COMMAND);
  assert.equal(providers.anthropic.environment.INNER_SIGNAL_MODE, "cli");
  await assert.rejects(fs.stat(path.join(rootDir, "supervisor-spend.json.lock")), { code: "ENOENT" });
});

test("the setup asks for the Anthropic providers alone only when it has an Anthropic key and no OpenAI key, in api mode", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-spend-setup-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const provider = scriptedProvider();
  const source = {};
  const run = async (environment) => {
    const calls = [];
    const supplied = { ...environment, [SPEND_SETTING]: path.join(dir, "spend.json") };
    const built = await buildSupervisorReviewRuntime({
      environment: supplied,
      source,
      loadConfigFn: (overrides, { environment, providers }) => {
        assert.equal(environment, supplied);
        calls.push(["loadConfig", overrides, ...(providers ? [providers] : [])]);
        return { anthropicModel: MODEL, privateRuntimeInvocationAttempts: 2 };
      },
      createProvidersFn: (config, options) => {
        calls.push(["createProviders", ...(options?.providers ? [options.providers] : [])]);
        assert.equal(options?.anthropicOptions?.cacheSystemPrompt, environment.INNER_SIGNAL_MODE === "api" ? true : undefined);
        assert.equal(typeof options?.anthropicOptions?.requestBudget, environment.INNER_SIGNAL_MODE === "api" ? "function" : "undefined");
        return { anthropic: provider, renderer: provider };
      }
    });
    await built.spendLock?.release();
    return { calls, built };
  };
  const anthropicOnly = [["loadConfig", {}, ["anthropic"]], ["createProviders", ["anthropic"]]];
  const defaults = [["loadConfig", {}], ["createProviders"]];
  const cases = [
    ["api, Anthropic key only", { ...API, ANTHROPIC_API_KEY: ANTHROPIC_KEY }, anthropicOnly, false],
    ["api, Anthropic key and a blank OpenAI key", { ...API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: "  " }, anthropicOnly, false],
    ["api, both keys", { ...API, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY }, defaults, true],
    ["api, OpenAI key only", { ...API, OPENAI_API_KEY: OPENAI_KEY }, [], false],
    ["api, no key", { ...API }, [], false],
    ["cli, which holds no keys", { INNER_SIGNAL_MODE: "cli", ANTHROPIC_API_KEY: ANTHROPIC_KEY }, defaults, true]
  ];
  for (const [label, environment, expectedCalls, drafts] of cases) {
    const { calls, built } = await run(environment);
    assert.deepEqual(calls, expectedCalls, label);
    assert.equal(built.backendDrafts, drafts, label);
    if (expectedCalls.length === 0) {
      assert.equal(built.runtime, null, label);
      assert.equal(built.reason, "BAD_CONFIG", label);
      continue;
    }
    assert.equal(typeof built.runtime.auditCandidate, "function", label);
    assert.equal(typeof built.runtime.repairCandidate, "function", label);
    assert.equal(typeof built.runtime.produceCandidate, drafts ? "function" : "undefined", `${label}: a runtime without the OpenAI providers cannot write a draft`);
  }
});

test("the provider factory builds the providers it is asked for, and by default all of them", () => {
  const config = { mode: "api", openaiApiKey: OPENAI_KEY, anthropicApiKey: ANTHROPIC_KEY, openaiModel: "m-openai", anthropicModel: "m-anthropic", responseRendererModel: "m-renderer", requestTimeoutMs: 1_000, maxOutputTokens: 100 };
  assert.deepEqual(Object.keys(createProviders(config)), ["openai", "anthropic", "renderer"], "by default, as before");
  assert.deepEqual(Object.keys(createProviders(config, { providers: ["openai", "anthropic"] })), ["openai", "anthropic", "renderer"]);
  const anthropic = createProviders({ ...config, openaiApiKey: "" }, { providers: ["anthropic"] });
  assert.deepEqual(Object.keys(anthropic), ["anthropic", "renderer"], "no OpenAI provider exists, and none was made from an empty key");
  assert.equal(anthropic.renderer.model, "m-renderer");
  assert.deepEqual(Object.keys(createProviders({ ...config, anthropicApiKey: "" }, { providers: ["openai"] })), ["openai"]);
  assert.deepEqual(Object.keys(createProviders(config, { providers: [] })), []);
  for (const mode of ["mock", "cli"]) {
    assert.deepEqual(Object.keys(createProviders({ ...config, mode }, { providers: ["anthropic"] })), ["openai", "anthropic", "renderer"], `${mode} holds no keys, so it builds both`);
  }
});
