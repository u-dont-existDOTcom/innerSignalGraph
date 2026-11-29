import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { computeRuntimeFingerprint } from "../src/autopilot/runtime-fingerprint.mjs";
import { loadConfig, readSupervisorTransport } from "../src/core/config.mjs";
import { ProviderError } from "../src/core/errors.mjs";
import { realizeAdjudication, runAdversarialPipeline, runCompactAdversarialPipeline } from "../src/orchestrator/run-pipeline.mjs";
import { AnthropicProvider } from "../src/providers/anthropic.mjs";
import { ClaudeCliProvider } from "../src/providers/claude-cli.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { OpenAIProvider } from "../src/providers/openai.mjs";
import { VeniceProvider } from "../src/providers/venice.mjs";
import { hasVenicePrice, veniceMaximumCallCostUnits, veniceReportedCostUnits } from "../src/providers/venice-prices.mjs";
import { buildSupervisorReviewRuntime, createSupervisorReplyConnector } from "../src/server/supervisor-reply-setup.mjs";
import { createPrivateSupervisorDraftService } from "../src/supervisor/private-supervisor-draft.mjs";
import { RESPONSE_EVIDENCE_DIMENSIONS } from "../src/supervisor/response-evidence-contract.mjs";
import { createSupervisorSpendLedger } from "../src/supervisor/supervisor-spend.mjs";
import { CASE_ID, makeReplyEnvironment } from "./fixtures/supervisor-reply-environment.mjs";

const TRANSPORT = "INNER_SIGNAL_SUPERVISOR_TRANSPORT";
const VENICE_KEY = "synthetic-venice-key";
const ANTHROPIC_KEY = "synthetic-anthropic-key";
const OPENAI_KEY = "synthetic-openai-key";
const VENICE_URL = "https://api.venice.ai/api/v1/chat/completions";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const UNITS_PER_USD = 10_000_000;
const PROMPT = { system: "Synthetic rules.\nLine two.", user: 'Synthetic case "packet" 🧪\nLine two.' };
const USAGE = { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: {
  cached_tokens: 200, cache_creation_input_tokens: 300,
  cache_creation_5m_input_tokens: 100, cache_creation_1h_input_tokens: 150
} };
const VENICE_SETTINGS = Object.freeze({
  INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS: "true", INNER_SIGNAL_MODE: "api", [TRANSPORT]: "venice",
  VENICE_API_KEY: VENICE_KEY, ANTHROPIC_MODEL: SONNET, ACKNOWLEDGE_PROVIDER_RETENTION: "true"
});

const provider = (options = {}) => new VeniceProvider({ apiKey: VENICE_KEY, model: SONNET, maxOutputTokens: 100, ...options });
const completion = (content = "Synthetic reply.", extra = {}) => ({
  id: "synthetic-response-id", choices: [{ message: { content }, finish_reason: "stop" }], ...extra
});
const claudeCompletion = (transport, text, extra) => transport === "venice"
  ? completion(text, extra)
  : { content: [{ type: "text", text }], ...extra };
const clock = () => Date.parse("2026-11-29T12:00:00Z");
const authContext = { bearerToken: "token-reply-only" };
const draft = { case_id: CASE_ID, source: "external_draft", idempotency_key: "outside-draft", text: "Synthetic outside reply." };

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-venice-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

for (const cacheSystemPrompt of [false, true]) {
  test(`Venice request is packet-only with caching ${cacheSystemPrompt ? "on" : "off"}`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url, VENICE_URL);
      assert.equal(options.method, "POST");
      assert.deepEqual(options.headers, { Authorization: `Bearer ${VENICE_KEY}`, "content-type": "application/json" });
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(options.body), {
        model: SONNET, max_tokens: 100, stream: false,
        messages: [
          { role: "system", content: cacheSystemPrompt ? [{ type: "text", text: PROMPT.system, cache_control: { type: "ephemeral" } }] : PROMPT.system },
          { role: "user", content: PROMPT.user }
        ],
        venice_parameters: {
          include_venice_system_prompt: false, enable_web_search: "off", enable_web_scraping: false,
          enable_web_citations: false, enable_x_search: false
        }
      });
      const value = cacheSystemPrompt
        ? [{ type: "text", text: " First" }, { type: "reasoning", text: "omit" }, { type: "text", text: "second " }, { type: "text", text: 5 }, null]
        : " String reply. ";
      return Response.json(completion(value, { usage: USAGE }), { headers: { [cacheSystemPrompt ? "x-request-id" : "request-id"]: "synthetic-request-id" } });
    });
    const route = provider({ cacheSystemPrompt, baseUrl: "https://example.invalid" });
    assert.deepEqual(route.privateInferenceIsolation, {
      packetOnly: true, freshContextPerGenerate: true, tools: false, filesystem: false,
      sessionPersistence: false, transport: "venice-chat-completions-api"
    });
    const result = await route.generate({ ...PROMPT, metadata: { stage: "synthetic", caseId: "omit", userId: "omit" }, user_id: "omit" });
    assert.deepEqual(result, {
      provider: "venice", model: SONNET, text: cacheSystemPrompt ? "First\nsecond" : "String reply.",
      requestId: "synthetic-request-id", responseId: "synthetic-response-id", usage: USAGE
    });
    assert.equal(fetch.mock.callCount(), 1);
  });
}

for (const [transport, apiKey, url, Provider] of [
  ["venice", VENICE_KEY, VENICE_URL, VeniceProvider],
  ["anthropic", ANTHROPIC_KEY, ANTHROPIC_URL, AnthropicProvider]
]) {
  test(`${transport} redacts its exact key throughout the result and spend receipt`, async (t) => {
    const usage = { count: 12, echoed: [apiKey, { [`tag-${apiKey}`]: apiKey }], different: apiKey.toUpperCase() };
    const cost = { usd: 0.01, diem: 0, echoed: apiKey };
    t.mock.method(globalThis, "fetch", async (actualUrl, { headers }) => {
      assert.equal(actualUrl, url);
      assert.equal(transport === "venice" ? headers.Authorization : headers["x-api-key"],
        transport === "venice" ? `Bearer ${apiKey}` : apiKey);
      return Response.json(claudeCompletion(transport, `Text ${apiKey} and ${apiKey}.`, {
        id: `response-${apiKey}`, usage, cost
      }), { headers: { "request-id": `request-${apiKey}` } });
    });
    let receipt;
    const route = new Provider({ apiKey, model: SONNET,
      requestBudget: (_model, _body, _max, request) => request((value) => { receipt = value; }) });
    const expectedUsage = { count: 12, echoed: ["[redacted]", { "tag-[redacted]": "[redacted]" }], different: apiKey.toUpperCase() };
    const result = await route.generate(PROMPT);
    assert.deepEqual(result, {
      provider: transport, model: SONNET, text: "Text [redacted] and [redacted].",
      responseId: "response-[redacted]", requestId: "request-[redacted]", usage: expectedUsage
    });
    assert.deepEqual(receipt, {
      usage: expectedUsage,
      ...(transport === "venice" ? { cost: { usd: 0.01, diem: 0, echoed: "[redacted]" } } : {})
    });
  });
}

for (const [label, status, payload, details] of [
  ["HTTP error", 429, { error: { message: ANTHROPIC_KEY }, usage: { count: 12, echoed: ANTHROPIC_KEY } },
    { status: 429, error: { message: "[redacted]" } }],
  ["refusal", 200, { id: ANTHROPIC_KEY, stop_reason: "refusal" }, { responseId: "[redacted]", stopReason: "refusal" }],
  ["empty completion", 200, { id: ANTHROPIC_KEY }, { responseId: "[redacted]" }]
]) {
  test(`Anthropic redacts its exact key from ${label} details`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json(payload, { status, headers: { "request-id": ANTHROPIC_KEY } }));
    const receipts = [];
    const route = new AnthropicProvider({ apiKey: ANTHROPIC_KEY, model: SONNET,
      requestBudget: (_model, _body, _max, request) => request((value) => receipts.push(value)) });
    await assert.rejects(route.generate(PROMPT), { name: "ProviderError", details: { ...details, requestId: "[redacted]" } });
    assert.deepEqual(receipts, status === 429 ? [{ usage: { count: 12, echoed: "[redacted]" } }] : []);
  });
}

test("Venice refuses content_filter even when the choice has text", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    id: "synthetic-response-id", choices: [{ message: { content: "Synthetic filtered text." }, finish_reason: "content_filter" }]
  }, { headers: { "request-id": "synthetic-request-id" } }));
  await assert.rejects(provider().generate(PROMPT), {
    name: "ProviderError", message: "Venice refused the request.", details: undefined
  });
});

test("Venice rejects empty text and uses only the first choice", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    id: "synthetic-response-id", choices: [{ message: { content: " " } }, { message: { content: "Do not use this." } }]
  }, { headers: { "request-id": "synthetic-request-id" } }));
  await assert.rejects(provider().generate(PROMPT), { name: "ProviderError", message: "Venice returned no text.", details: undefined });
});

test("Venice HTTP errors carry only status and a fixed code", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    error: `Synthetic field: ${PROMPT.user.slice(0, 14)} | ${VENICE_KEY.toUpperCase()}`,
    id: "synthetic-response-id", code: "synthetic-upstream-code"
  }, { status: 403, headers: { "request-id": "synthetic-request-id" } }));
  await assert.rejects(provider().generate(PROMPT), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.message, "Venice returned HTTP 403.");
    assert.deepEqual({ ...error }, { name: "ProviderError", code: "VENICE_HTTP_ERROR", details: { status: 403 } });
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("Venice rejects unpriced models before a call even without a budget", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(completion()));
  for (const model of ["claude-fable-5-2", "llama-3.3-70b", "constructor"]) {
    await assert.rejects(provider({ model }).generate(PROMPT), { code: "NO_PRICE_FOR_MODEL" });
    assert.equal(hasVenicePrice(model), false);
    assert.equal(veniceMaximumCallCostUnits(model, "synthetic body", 1, UNITS_PER_USD), null);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("Venice holds use the highest input rate and full output budget for both models", () => {
  for (const [model, write1h, output] of [[SONNET, 4, 10], [OPUS, 8, 20]]) {
    assert.equal(veniceMaximumCallCostUnits(model, "a🧪", 3, UNITS_PER_USD), (5 * write1h + 3 * output) * 10);
    assert.equal(veniceMaximumCallCostUnits(model, "body", -1, UNITS_PER_USD), null);
  }
});

test("Venice reported cost requires both non-negative finite numeric components", () => {
  for (const badCost of [{ usd: 1 }, { diem: 1 }, { usd: Infinity, diem: 0 }, { usd: 0, diem: Infinity },
    { usd: 1, diem: -1 }, { usd: -1, diem: 1 }, { usd: "1", diem: 0 }, { usd: 0, diem: null }]) {
    assert.equal(veniceReportedCostUnits(badCost, UNITS_PER_USD), null, inspect(badCost));
  }
});

test("Venice rounds each positive charge component up separately past floating-point tolerance", () => {
  assert.equal(veniceReportedCostUnits({ usd: 0.000000025, diem: 0.000000025 }, UNITS_PER_USD), 2);
  assert.equal(veniceReportedCostUnits({ usd: 1e-27, diem: 0 }, UNITS_PER_USD), 1);
  assert.equal(veniceReportedCostUnits({ usd: 0.07, diem: 0.1 + 0.2 }, UNITS_PER_USD), 3_700_000);
});

async function metered(t, options = {}) {
  const file = path.join(await tempDir(t), "spend.json");
  const ledger = createSupervisorSpendLedger({
    file, dailyCapUsd: 5, monthlyCapUsd: 150, now: clock, transport: "venice", ...options
  });
  return { file, read: async () => JSON.parse(await fs.readFile(file, "utf8")), ledger, provider: provider({ requestBudget: ledger.requestBudget }) };
}

const consistentUsage = {
  ...USAGE, prompt_tokens_details: { ...USAGE.prompt_tokens_details, cache_creation_1h_input_tokens: 200 }
};
const contradictoryUsage = { ...USAGE, completion_tokens_details: { reasoning_tokens: 500 } };
const reportedCost = { usd: 0.0004, diem: 0.0009 };

test("Venice carries contradictory usage unchanged in the HTTP 200 receipt", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(completion("Synthetic reply.", {
    usage: contradictoryUsage, cost: reportedCost
  })));
  let receipt;
  const route = provider({ requestBudget: (_model, _body, _maxTokens, request) => request((value) => { receipt = value; }) });
  await route.generate(PROMPT);
  assert.deepEqual(receipt, { usage: contradictoryUsage, cost: reportedCost });
});

for (const [label, status, payload, settlesAt] of [
  ["complete reported cost", 200, { cost: reportedCost }, 13_000],
  ["complete reported cost and higher token counts", 200, { usage: consistentUsage, cost: reportedCost }, 13_000],
  ["complete reported cost and contradictory token counts", 200, { usage: contradictoryUsage, cost: reportedCost }, 13_000],
  ["usage and no reported cost", 200, { usage: consistentUsage }, null],
  ["usage and only a USD charge", 200, { usage: consistentUsage, cost: { usd: 0 } }, null],
  ["contradictory token counts and only a DIEM charge", 200, { usage: contradictoryUsage, cost: { diem: 0 } }, null],
  ["complete zero cost", 200, { usage: consistentUsage, cost: { usd: 0, diem: 0 } }, 0],
  ["complete reported cost and usage", 201, { usage: consistentUsage, cost: reportedCost }, null]
]) {
  test(`Venice ledger ${settlesAt === null ? "keeps the hold" : "settles at reported cost"} for HTTP ${status} with ${label}`, async (t) => {
    const rig = await metered(t);
    let hold;
    t.mock.method(globalThis, "fetch", async (_, options) => {
      hold = Buffer.byteLength(options.body, "utf8") * 40 + 100 * 100;
      assert.equal((await rig.read()).spendUnits, hold);
      assert.equal(options.redirect, "error");
      return Response.json(completion("Synthetic reply.", payload), { status });
    });
    const output = await rig.provider.generate(PROMPT);
    assert.equal(output.text, "Synthetic reply.");
    assert.deepEqual(output.usage, payload.usage);
    const expected = settlesAt ?? hold;
    assert.deepEqual(await rig.read(), { day: "2026-11-29", spendUnits: expected, month: "2026-11", monthSpendUnits: expected });
  });
}

for (const [status, unbilled] of [[400, true], [401, true], [402, true], [403, true], [415, true], [429, true], [404, false], [500, false], [503, false], [504, false]]) {
  test(`Venice ledger treats HTTP ${status} ${unbilled ? "as unbilled" : "as uncertain"}`, async (t) => {
    const rig = await metered(t);
    let hold;
    t.mock.method(globalThis, "fetch", async () => {
      hold = (await rig.read()).spendUnits;
      return Response.json({ error: "Synthetic error", ...(status === 402 ? { code: "INSUFFICIENT_BALANCE" } : {}),
        ...(!unbilled ? { usage: USAGE, cost: { usd: 0, diem: 0 } } : {}) }, { status });
    });
    await assert.rejects(rig.provider.generate(PROMPT), {
      name: "ProviderError", code: status === 402 ? "VENICE_BALANCE_EXHAUSTED" : "VENICE_HTTP_ERROR",
      details: { status }
    });
    assert.ok(hold > 0);
    assert.equal((await rig.read()).spendUnits, unbilled ? 0 : hold);
  });
}

for (const [label, status, response] of [
  ["not JSON", 402, () => new Response("unreadable", { status: 402 })],
  ["no string error", 401, () => Response.json({ error: { message: "not a Venice error string" } }, { status: 401 })],
  ["an unreadable 200", 200, () => new Response("unreadable")],
  ["a broken connection", null, () => { throw new Error(`Upstream echoed ${VENICE_KEY} and ${PROMPT.user}`); }]
]) {
  test(`Venice ledger retains the hold for ${label}`, async (t) => {
    const rig = await metered(t);
    let hold;
    t.mock.method(globalThis, "fetch", async () => {
      hold = (await rig.read()).spendUnits;
      return response();
    });
    await assert.rejects(rig.provider.generate(PROMPT), (error) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, status === 402 ? "VENICE_BALANCE_EXHAUSTED" : status === 401 ? "VENICE_HTTP_ERROR" : "PROVIDER_ERROR");
      assert.equal(error.cause, undefined);
      if (status && status !== 200) assert.equal(error.details.status, status);
      return true;
    });
    assert.ok(hold > 0);
    assert.equal((await rig.read()).spendUnits, hold);
  });
}

test("Venice deadline aborts fetch and keeps the full hold", async (t) => {
  const rig = await metered(t);
  rig.provider.timeoutMs = 10;
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  let hold;
  let abortReason;
  t.mock.method(globalThis, "fetch", async (_, { signal }) => {
    hold = (await rig.read()).spendUnits;
    await new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", resolve, { once: true });
    });
    abortReason = signal.reason;
    throw abortReason;
  });
  await assert.rejects(rig.provider.generate(PROMPT), { name: "ProviderError", message: "Venice request failed." });
  assert.equal(abortReason?.name, "TimeoutError");
  assert.ok(hold > 0);
  assert.equal((await rig.read()).spendUnits, hold);
});

test("Venice cost above its hold records the charge and blocks further admission", async (t) => {
  const rig = await metered(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(completion("Synthetic reply.", { cost: { usd: 0, diem: 0.1 } })));
  const aboveHold = { code: "SUPERVISOR_SPEND_ABOVE_HOLD", message: "A Venice receipt exceeded its spending hold." };
  await assert.rejects(rig.provider.generate(PROMPT), aboveHold);
  assert.equal((await rig.read()).spendUnits, 1_000_000);
  await assert.rejects(rig.provider.generate(PROMPT), aboveHold);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const extraUnits of [0, 1]) {
  test(`Venice $0.30 hold ${extraUnits ? "blocks a charge one unit above it" : "settles at the mixed-currency charge without blocking"}`, async (t) => {
    const rig = await metered(t);
    const hold = 3_000_000;
    let dispatched = 0;
    const request = (cost) => rig.ledger.requestBudget(SONNET, "{}   ", 29_998, async (recordReceipt) => {
      dispatched += 1;
      assert.equal((await rig.read()).spendUnits, hold * dispatched + (dispatched > 1 ? extraUnits : 0));
      recordReceipt({ cost });
    });
    const charge = request({ usd: 0.10, diem: extraUnits ? 0.2000001 : 0.20 });
    const aboveHold = { code: "SUPERVISOR_SPEND_ABOVE_HOLD" };
    if (extraUnits) await assert.rejects(charge, aboveHold);
    else await assert.doesNotReject(charge);
    const balance = await rig.read();
    assert.equal(balance.spendUnits, hold + extraUnits);
    assert.equal(balance.monthSpendUnits, hold + extraUnits);
    const next = request({ usd: 0, diem: 0 });
    if (extraUnits) await assert.rejects(next, aboveHold);
    else await next;
    assert.equal(dispatched, extraUnits ? 1 : 2);
  });
}

test("Venice cost a quarter unit above its hold rounds up, records, and blocks further admission", async (t) => {
  const rig = await metered(t);
  let hold;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    hold = (await rig.read()).spendUnits;
    return Response.json(completion("Synthetic reply.", { cost: { usd: hold / 10_000_000, diem: 0.000000025 } }));
  });
  const aboveHold = { code: "SUPERVISOR_SPEND_ABOVE_HOLD" };
  await assert.rejects(rig.provider.generate(PROMPT), aboveHold);
  assert.ok(hold > 0);
  const balance = await rig.read();
  assert.equal(balance.spendUnits, hold + 1);
  assert.equal(balance.monthSpendUnits, hold + 1);
  await assert.rejects(rig.provider.generate(PROMPT), aboveHold);
  assert.equal(fetch.mock.callCount(), 1);
});

test("Venice HTTP 402 survives a failed zero-cost settlement and blocks later calls", async (t) => {
  let now = clock();
  const rig = await metered(t, { now: () => now });
  const rename = fs.rename;
  let writes = 0;
  t.mock.method(fs, "rename", async (...args) => {
    if (++writes === 2) throw new Error("Synthetic settlement write failure.");
    return rename(...args);
  });
  let hold;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    hold = (await rig.read()).spendUnits;
    return Response.json({ error: "Synthetic confidential provider detail" }, { status: 402 });
  });
  await assert.rejects(rig.provider.generate(PROMPT), {
    name: "ProviderError", code: "VENICE_BALANCE_EXHAUSTED", message: "Venice returned HTTP 402.", details: { status: 402 }
  });
  assert.equal(writes, 2);
  assert.ok(hold > 0);
  assert.equal((await rig.read()).spendUnits, hold);
  await assert.rejects(rig.provider.generate(PROMPT), { code: "SUPERVISOR_SPEND_LEDGER_UNREADABLE" });
  now += 86_400_000;
  await assert.rejects(rig.provider.generate(PROMPT), { code: "SUPERVISOR_SPEND_LEDGER_UNREADABLE" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("Venice uses a hold to enforce the local cap before any fetch", async (t) => {
  const rig = await metered(t, { dailyCapUsd: 0.0001 });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(completion()));
  await assert.rejects(rig.provider.generate(PROMPT), { code: "SUPERVISOR_DAILY_CAP_REACHED" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(fs.stat(rig.file), { code: "ENOENT" });
});

test("the supervisor transport setting is validated only for the connector and review setup", async () => {
  assert.equal(readSupervisorTransport({}), "anthropic");
  assert.equal(readSupervisorTransport({ [TRANSPORT]: "anthropic" }), "anthropic");
  assert.equal(readSupervisorTransport({ [TRANSPORT]: "venice" }), "venice");
  for (const invalid of ["", "synthetic-invalid-setting", "Venice"]) {
    const environment = { ...VENICE_SETTINGS, [TRANSPORT]: invalid, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY };
    const expected = { code: "BAD_SUPERVISOR_TRANSPORT", message: `${TRANSPORT} must be anthropic or venice.` };
    assert.equal(loadConfig({}, { environment }).mode, "api");
    await assert.rejects(createSupervisorReplyConnector({ environment }), expected);
    await assert.rejects(buildSupervisorReviewRuntime({ environment }), expected);
  }
});

test("outside connector review, selecting Venice does not replace the Anthropic config or providers", () => {
  const environment = { ...VENICE_SETTINGS, OPENAI_API_KEY: OPENAI_KEY };
  assert.throws(() => loadConfig({}, { environment }), { code: "BAD_CONFIG", message: "ANTHROPIC_API_KEY is required in api mode." });
  const config = loadConfig({}, { environment: { ...environment, ANTHROPIC_API_KEY: ANTHROPIC_KEY } });
  const built = createProviders(config);
  assert.ok(built.anthropic instanceof AnthropicProvider);
  assert.ok(built.renderer instanceof AnthropicProvider);
  assert.equal(built.anthropic.apiKey, ANTHROPIC_KEY);
});

for (const transport of [undefined, "anthropic"]) {
  test(`reply review with ${transport ? "explicit anthropic" : "absent"} transport keeps the Messages API`, async (t) => {
    const privateRoot = await tempDir(t);
    const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url, "https://api.anthropic.com/v1/messages");
      assert.equal(options.method, "POST");
      assert.deepEqual(options.headers, {
        "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"
      });
      assert.equal(options.body, JSON.stringify({
        model: SONNET, max_tokens: 12000,
        system: [{ type: "text", text: PROMPT.system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: PROMPT.user }]
      }));
      assert.equal(options.redirect, "error");
      return Response.json({ content: [{ type: "text", text: "Synthetic Anthropic reply." }], usage: { input_tokens: 10, output_tokens: 2 } });
    });
    const environment = { ...VENICE_SETTINGS, [TRANSPORT]: transport, ANTHROPIC_API_KEY: ANTHROPIC_KEY };
    let providers;
    const built = await buildSupervisorReviewRuntime({ environment, privateRoot, source: {}, createProvidersFn(config, options) {
      providers = createProviders(config, options);
      return providers;
    } });
    try {
      assert.equal(built.reason, null);
      assert.ok(providers.anthropic instanceof AnthropicProvider);
      assert.ok(providers.renderer instanceof AnthropicProvider);
      assert.equal(providers.anthropic.apiKey, ANTHROPIC_KEY);
      assert.equal((await providers.anthropic.generate(PROMPT)).text, "Synthetic Anthropic reply.");
      assert.equal(fetch.mock.callCount(), 1);
    } finally {
      await built.spendLock?.release();
    }
  });
}

test("Venice review requires its own key without surrounding whitespace or controls, retention acknowledgment and priced Claude slots", async () => {
  for (const [settings, reason] of [
    [{ VENICE_API_KEY: undefined }, "BAD_CONFIG"],
    [{ VENICE_API_KEY: "" }, "BAD_CONFIG"],
    [{ VENICE_API_KEY: " " }, "BAD_CONFIG"],
    [{ VENICE_API_KEY: ` ${VENICE_KEY}` }, "BAD_CONFIG"],
    [{ VENICE_API_KEY: `${VENICE_KEY} ` }, "BAD_CONFIG"],
    ...["\t", "\n", "\u0000", "\u007f", "\u0085"].map((control) => [{ VENICE_API_KEY: `synthetic${control}key` }, "BAD_CONFIG"]),
    [{ ACKNOWLEDGE_PROVIDER_RETENTION: "false" }, "RETENTION_ACK_REQUIRED"],
    [{ ANTHROPIC_MODEL: "claude-fable-5-2", RESPONSE_RENDERER_MODEL: SONNET }, "NO_PRICE_FOR_MODEL"],
    [{ ANTHROPIC_MODEL: "llama-3.3-70b", RESPONSE_RENDERER_MODEL: SONNET }, "NO_PRICE_FOR_MODEL"],
    [{ RESPONSE_RENDERER_MODEL: "claude-fable-5-2" }, "NO_PRICE_FOR_MODEL"],
    [{ RESPONSE_RENDERER_MODEL: "llama-3.3-70b" }, "NO_PRICE_FOR_MODEL"]
  ]) {
    const environment = { ...VENICE_SETTINGS, ANTHROPIC_API_KEY: ANTHROPIC_KEY, ...settings };
    let factoryCalls = 0;
    let configCalls = 0;
    const built = await buildSupervisorReviewRuntime({
      environment, source: {},
      loadConfigFn(overrides, options) { configCalls += 1; return loadConfig(overrides, options); },
      createProvidersFn() { factoryCalls += 1; return {}; }
    });
    assert.equal(built.reason, reason, JSON.stringify(settings));
    assert.equal(built.runtime, null);
    assert.equal(factoryCalls, 0);
    assert.equal(configCalls, reason === "BAD_CONFIG" ? 0 : 1);
  }
});

test("Anthropic review refuses keys with leading or trailing whitespace or embedded controls at setup", async () => {
  for (const apiKey of [` ${ANTHROPIC_KEY}`, `${ANTHROPIC_KEY} `, ...["\t", "\n", "\u0000", "\u007f", "\u0085"].map((control) => `synthetic${control}key`)]) {
    const environment = { ...VENICE_SETTINGS, [TRANSPORT]: "anthropic", ANTHROPIC_API_KEY: apiKey };
    let configCalls = 0;
    let factoryCalls = 0;
    const built = await buildSupervisorReviewRuntime({
      environment, source: {},
      loadConfigFn(overrides, options) { configCalls += 1; return loadConfig(overrides, options); },
      createProvidersFn() { factoryCalls += 1; return {}; }
    });
    assert.equal(built.reason, "BAD_CONFIG", JSON.stringify(apiKey));
    assert.equal(built.runtime, null);
    assert.equal(configCalls, 0);
    assert.equal(factoryCalls, 0);
  }
});

async function connector(t, settings = {}, runnerOptions = {}) {
  const responseEvidencePolicy = settings.INNER_SIGNAL_RESPONSE_EVIDENCE === "on" ? "enforced" : "advisory";
  const env = await makeReplyEnvironment(t, { startListener: false, cases: [CASE_ID], responseEvidencePolicy });
  const events = [];
  let providers;
  const tools = await createSupervisorReplyConnector({
    access: env.access, environment: { ...VENICE_SETTINGS, ...settings },
    runnerOptions: { budgetMs: 30_000, ...runnerOptions },
    log: (event) => events.push(event),
    createProvidersFn(config, options) { providers = createProviders(config, options); return providers; }
  });
  t.after(() => tools.close());
  const call = (name, args) => tools.call(name, args, authContext);
  return { env, tools, providers, events, call };
}

for (const [transport, apiKey, url] of [["venice", VENICE_KEY, VENICE_URL], ["anthropic", ANTHROPIC_KEY, ANTHROPIC_URL]]) {
  test(`${transport} keeps an echoed key out of the stored review and invocation events`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async (actualUrl, { body }) => {
      assert.equal(actualUrl, url);
      const prompt = JSON.parse(body).messages.at(-1).content;
      assert.ok(prompt.startsWith("AUTHORIZED AUDIT PACKET\n"));
      const text = JSON.stringify({
        findings: [], repair_induced_checks: [],
        evidence_review: {
          coverage: RESPONSE_EVIDENCE_DIMENSIONS.map((dimension) => ({
            dimension, status: "assessed", reason: `Synthetic review echoes ${apiKey}.`
          })),
          items: [], missing_material_history: []
        }
      });
      return Response.json(claudeCompletion(transport, text, { id: `audit-${apiKey}` }), {
        headers: { "request-id": `request-${apiKey}` }
      });
    });
    const rig = await connector(t, { [TRANSPORT]: transport, ANTHROPIC_API_KEY: ANTHROPIC_KEY, INNER_SIGNAL_RESPONSE_EVIDENCE: "on" });
    const reviewed = await rig.call("submit_reply_draft", draft);
    assert.equal(reviewed.toolError, undefined, JSON.stringify(reviewed.toolError));
    assert.equal(reviewed.value.status, "approved");
    assert.equal(fetch.mock.callCount(), 1);
    const stored = await rig.env.reload();
    const completed = stored.supervisor_invocations.filter((event) => event.event_type === "COMPLETED");
    assert.equal(completed.length, 1);
    assert.equal(JSON.stringify(stored).includes(apiKey), false, "the echoed key reached stored case data or events");
    assert.equal(JSON.stringify(rig.events).includes(apiKey), false, "the echoed key reached connector events");
    assert.equal(completed[0].provider_receipt.response_id, "audit-[redacted]");
    assert.match(JSON.stringify(completed[0].output), /Synthetic review echoes \[redacted\]/u);
  });
}

function stubVenice(t, respond) {
  return t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, VENICE_URL);
    assert.deepEqual(options.headers, { Authorization: `Bearer ${VENICE_KEY}`, "content-type": "application/json" });
    const body = JSON.parse(options.body);
    assert.equal(body.messages[0].content[0].cache_control.type, "ephemeral");
    return respond(body);
  });
}

test("the startup refusal for an unpriced Venice model names the Venice price table", async (t) => {
  const fetch = stubVenice(t, () => assert.fail("unpriced models must be refused at startup"));
  const rig = await connector(t, { RESPONSE_RENDERER_MODEL: "synthetic-unpriced" });
  assert.equal(rig.tools.reviewAvailable, false);
  const refused = await rig.call("submit_reply_draft", draft);
  assert.deepEqual(refused.toolError, {
    code: "SUPERVISOR_REVIEW_UNAVAILABLE",
    message: "InnerSignal cannot review a draft because a model used for review is missing from the Venice price table. Nothing was approved.",
    details: { reasons: ["NO_PRICE_FOR_MODEL"] }
  });
  assert.equal(fetch.mock.callCount(), 0);
});

for (const period of ["daily", "monthly"]) {
  test(`the Venice ${period} cap refusal names Venice`, async (t) => {
    const fetch = stubVenice(t, () => assert.fail("a cap refusal must precede fetch"));
    const rig = await connector(t, { [`INNER_SIGNAL_SUPERVISOR_${period.toUpperCase()}_CAP_USD`]: "0" });
    const refused = await rig.call("submit_reply_draft", draft);
    assert.deepEqual(refused.toolError, {
      code: `SUPERVISOR_${period.toUpperCase()}_CAP_REACHED`,
      message: `InnerSignal cannot review a draft right now because the Venice ${period} spending cap was reached. Nothing was approved.`
    });
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test("the Venice unreadable ledger refusal names Venice during review and at startup", async (t) => {
  const fetch = stubVenice(t, () => assert.fail("a ledger refusal must precede fetch"));
  const folder = await tempDir(t);
  const runtimeFile = path.join(folder, "runtime-spend.json");
  const startupFile = path.join(folder, "startup-spend.json");
  const runtime = await connector(t, { INNER_SIGNAL_SUPERVISOR_SPEND_FILE: runtimeFile });
  for (const file of [runtimeFile, startupFile]) await fs.writeFile(file, "synthetic invalid ledger");
  const startup = await connector(t, { INNER_SIGNAL_SUPERVISOR_SPEND_FILE: startupFile });
  assert.equal(runtime.tools.reviewAvailable, true);
  assert.equal(startup.tools.reviewAvailable, false);
  const code = "SUPERVISOR_SPEND_LEDGER_UNREADABLE";
  const message = "InnerSignal cannot review a draft right now because the Venice spending ledger is unusable. Nothing was approved.";
  assert.deepEqual((await runtime.call("submit_reply_draft", draft)).toolError, { code, message });
  assert.deepEqual((await startup.call("submit_reply_draft", draft)).toolError, {
    code: "SUPERVISOR_REVIEW_UNAVAILABLE", message, details: { reasons: [code] }
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test("the Venice busy ledger refusal names Venice", async (t) => {
  const file = path.join(await tempDir(t), "shared-spend.json");
  const settings = { INNER_SIGNAL_SUPERVISOR_SPEND_FILE: file };
  const owner = await connector(t, settings);
  assert.equal(owner.tools.reviewAvailable, true);
  const contender = await connector(t, settings);
  assert.equal(contender.tools.reviewAvailable, false);
  assert.deepEqual((await contender.call("submit_reply_draft", draft)).toolError, {
    code: "SUPERVISOR_REVIEW_UNAVAILABLE",
    message: "InnerSignal cannot review a draft because another process holds the Venice spending ledger. Nothing was approved.",
    details: { reasons: ["SUPERVISOR_SPEND_LEDGER_BUSY"] }
  });
});

test("the Venice above-hold refusal names Venice", async (t) => {
  const fetch = stubVenice(t, () => Response.json(completion("Synthetic reply.", { cost: { usd: 6, diem: 0 } })));
  const rig = await connector(t);
  const refused = await rig.call("submit_reply_draft", draft);
  assert.deepEqual(refused.toolError, {
    code: "SUPERVISOR_SPEND_ABOVE_HOLD",
    message: "InnerSignal cannot review a draft right now because a Venice receipt exceeded its spending hold. Nothing was approved."
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("Venice alone builds only Claude slots and reviews, repairs and approves an external draft", async (t) => {
  const requests = [];
  const fetch = stubVenice(t, (body) => {
    const prompt = body.messages[1].content;
    const header = prompt.slice(0, prompt.indexOf("\n"));
    requests.push({ header, model: body.model });
    const value = header === "AUTHORIZED REPAIR PACKET"
      ? { exact_text: "Synthetic repaired reply." }
      : {
        findings: requests.length === 1 ? [{ id: "finding:1", code: "SYNTHETIC_UNCERTAINTY", severity: "substantive", summary: "Synthetic repair is required." }] : [],
        repair_induced_checks: JSON.parse(prompt.slice(header.length + 1)).repair_induced_error_checks
      };
    return Response.json(completion(JSON.stringify(value), { id: `synthetic-completion-${requests.length}`, cost: { usd: 0.003, diem: 0.001 } }));
  });
  const rig = await connector(t, { RESPONSE_RENDERER_MODEL: OPUS });
  assert.equal(rig.tools.reviewAvailable, true);
  assert.equal(rig.tools.backendDraftsAvailable, false);
  assert.equal(rig.tools.transport, "venice");
  assert.deepEqual(rig.events, [{ event: "supervisor_review", available: true, reason: null, backend_drafts: false, transport: "venice" }]);
  assert.deepEqual(Object.keys(rig.providers), ["anthropic", "renderer"]);
  assert.ok(rig.providers.anthropic instanceof VeniceProvider);
  assert.ok(rig.providers.renderer instanceof VeniceProvider);
  const submitTool = rig.tools.definitions.find((tool) => tool.name === "submit_reply_draft");
  assert.match(submitTool.description, /with only the Venice key/u);
  assert.equal(fetch.mock.callCount(), 0);
  const writing = await rig.call("submit_reply_draft", { ...draft, text: undefined, source: "backend_produced" });
  assert.equal(writing.toolError.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
  assert.match(writing.toolError.message, /OpenAI key as well as a Venice one/u);
  assert.equal(fetch.mock.callCount(), 0);
  const reviewed = await rig.call("submit_reply_draft", draft);
  assert.equal(reviewed.toolError, undefined, JSON.stringify(reviewed.toolError));
  assert.equal(reviewed.value.status, "approved");
  const exported = await rig.call("export_approved_reply", { case_id: CASE_ID, artifact_id: reviewed.value.artifact.artifact_id });
  assert.equal(exported.value.client_text, "Synthetic repaired reply.");
  assert.deepEqual(requests, [
    { header: "AUTHORIZED AUDIT PACKET", model: SONNET },
    { header: "AUTHORIZED REPAIR PACKET", model: OPUS },
    { header: "AUTHORIZED AUDIT PACKET", model: SONNET }
  ]);
  const { spendUnits } = JSON.parse(await fs.readFile(path.join(rig.env.rootDir, "supervisor-spend.json"), "utf8"));
  assert.equal(spendUnits, 120_000);
});

const balanceWords = "InnerSignal cannot review a draft right now because the review's daily Venice credit is used up. Nothing was approved.";

test("the connector reports Venice credit when the HTTP 402 settlement write fails", async (t) => {
  const fetch = stubVenice(t, () => Response.json({ error: "Synthetic confidential provider detail" }, { status: 402 }));
  const rig = await connector(t);
  const file = path.join(rig.env.rootDir, "supervisor-spend.json");
  const rename = fs.rename;
  let writes = 0;
  t.mock.method(fs, "rename", async (from, to) => {
    if (to === file && ++writes === 2) throw new Error("Synthetic settlement write failure.");
    return rename(from, to);
  });
  const refused = await rig.call("submit_reply_draft", draft);
  assert.deepEqual(refused.toolError, { code: "VENICE_BALANCE_EXHAUSTED", message: balanceWords });
  assert.equal(writes, 2);
  const later = await rig.call("submit_reply_draft", { ...draft, idempotency_key: "after-settlement-failure" });
  assert.equal(later.toolError.code, "SUPERVISOR_SPEND_LEDGER_UNREADABLE");
  assert.equal(fetch.mock.callCount(), 1);
});

test("polling reports a remembered Venice 402 after backend submission returned reviewing", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const started = Promise.withResolvers();
  let now = clock();
  const fetch = stubVenice(t, () => {
    started.resolve();
    return promise;
  });
  const rig = await connector(t, { OPENAI_API_KEY: OPENAI_KEY }, { budgetMs: 0, cooldownMs: 60_000, now: () => now });
  try {
    const submitted = await rig.call("submit_reply_draft", { case_id: CASE_ID, source: "backend_produced", idempotency_key: draft.idempotency_key });
    assert.equal(submitted.value.status, "reviewing");
    assert.equal(submitted.value.artifact, null);
    await started.promise;
  } finally {
    resolve(Response.json({ error: "Synthetic confidential provider detail" }, { status: 402 }));
  }
  await rig.tools.close(); // Drain the background job before polling its remembered failure.
  const poll = () => rig.call("get_reply_draft_status", { case_id: CASE_ID, idempotency_key: draft.idempotency_key });
  const status = await poll();
  assert.deepEqual(status.toolError, { code: "VENICE_BALANCE_EXHAUSTED", message: balanceWords });
  now += 60_000;
  assert.equal((await poll()).toolError.code, "SUPERVISOR_ARTIFACT_NOT_FOUND");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual((await rig.env.reload()).candidate_responses, []);
});

for (const source of ["external_draft", "backend_produced"]) {
  test(`Venice 402 makes ${source} review unavailable in fixed words with no approval`, async (t) => {
    const fetch = stubVenice(t, () => Response.json({ error: "Synthetic confidential provider detail", code: "INSUFFICIENT_BALANCE" }, { status: 402 }));
    const rig = await connector(t, { ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY });
    assert.equal(rig.tools.backendDraftsAvailable, true);
    assert.ok(rig.providers.openai instanceof OpenAIProvider);
    const request = source === "external_draft" ? draft : { case_id: CASE_ID, source, idempotency_key: draft.idempotency_key };
    const refused = await rig.call("submit_reply_draft", request);
    assert.deepEqual(refused.toolError, { code: "VENICE_BALANCE_EXHAUSTED", message: balanceWords });
    assert.equal(fetch.mock.callCount(), 1);
    if (source === "external_draft") {
      // During the cooldown, polling a draft that is still reviewing returns the remembered refusal, in the same fixed words, and
      // starts no new review (main's contract: tests/supervisor-reply-async.test.mjs).
      const status = await rig.call("get_reply_draft_status", { case_id: CASE_ID, idempotency_key: draft.idempotency_key });
      assert.deepEqual(status.toolError, { code: "VENICE_BALANCE_EXHAUSTED", message: balanceWords });
      assert.equal(fetch.mock.callCount(), 1);
    }
    const { candidate_responses: candidates } = await rig.env.reload();
    assert.equal(candidates.length, source === "external_draft" ? 1 : 0);
    assert.ok(candidates.every((candidate) => candidate.status !== "approved_for_delivery"));
  });
}

test("polling a failed draft returns its stored superseded status during cooldown", async (t) => {
  let calls = 0;
  const fetch = stubVenice(t, () => {
    calls += 1;
    if (calls === 1) return Response.json({ error: "Synthetic insufficient credit" }, { status: 402 });
    return Response.json(completion(JSON.stringify({ findings: [], repair_induced_checks: [] })));
  });
  const rig = await connector(t, {}, { cooldownMs: 60_000, now: clock });
  const failed = await rig.call("submit_reply_draft", draft);
  assert.equal(failed.toolError.code, "VENICE_BALANCE_EXHAUSTED");
  const replacement = await rig.call("submit_reply_draft", {
    ...draft, text: "Synthetic replacement draft.", idempotency_key: "synthetic-replacement"
  });
  assert.equal(replacement.value.status, "approved");
  const status = await rig.call("get_reply_draft_status", { case_id: CASE_ID, idempotency_key: draft.idempotency_key });
  assert.equal(status.toolError, undefined);
  assert.equal(status.value.status, "superseded");
  assert.equal(status.value.exportable, false);
  const byArtifact = await rig.call("get_reply_draft_status", { case_id: CASE_ID, artifact_id: status.value.artifact.artifact_id });
  assert.equal(byArtifact.value.status, "superseded");
  assert.equal(fetch.mock.callCount(), 2);
});

test("Venice IP refusal leaves the draft unapproved", async (t) => {
  const fetch = stubVenice(t, () => Response.json({ error: "Synthetic IP not allowed" }, { status: 403 }));
  const rig = await connector(t);
  const refused = await rig.call("submit_reply_draft", draft);
  assert.deepEqual(refused.toolError, { code: "SUPERVISOR_REVIEW_UNAVAILABLE", message: "InnerSignal cannot review a draft right now. Nothing was approved." });
  assert.ok(fetch.mock.callCount() > 0);
  const { candidate_responses: candidates } = await rig.env.reload();
  assert.equal(candidates.length, 1);
  assert.notEqual(candidates[0].status, "approved_for_delivery");
});

const PRIVATE_SENTINEL = "PRIVATE_COMPLETION_SENTINEL";
const MALFORMED_COMPLETION = `{"echo": nope "${PRIVATE_SENTINEL}"}`;

function assertPrivateParseError(error) {
  const chain = inspect(error, { depth: null, showHidden: true });
  assert.equal(chain.includes(PRIVATE_SENTINEL), false, "private completion text escaped in the error chain");
  let parsedError = error;
  while (parsedError.cause) parsedError = parsedError.cause;
  assert.equal(parsedError.code, "PRIVATE_MODEL_INVALID_JSON", "the error chain must retain the fixed parse error");
  assert.equal(parsedError.message, "Private model completion was not valid JSON.");
  assert.deepEqual(parsedError.details, { length: MALFORMED_COMPLETION.length });
  assert.equal(parsedError.cause, undefined);
}

for (const [pipeline, run, stage, slot] of [
  ["deep", runCompactAdversarialPipeline, "deep_analysis", "anthropic"],
  ["deep", runCompactAdversarialPipeline, "deep_critique", "openai"],
  ["forensic", runAdversarialPipeline, "candidate", "openai"],
  ["forensic", runAdversarialPipeline, "candidate", "anthropic"],
  ["forensic", runAdversarialPipeline, "critique", "openai"],
  ["forensic", runAdversarialPipeline, "critique", "anthropic"],
  ["forensic", runAdversarialPipeline, "adjudication", "openai"]
]) {
  test(`private ${pipeline} ${stage} in the ${slot} slot keeps malformed completion text out of errors`, async () => {
    const fixture = JSON.parse(await fs.readFile(new URL("../fixtures/mock-responses/A001.json", import.meta.url), "utf8"));
    const context = { privateModelOutput: true, guideManifest: { version: "synthetic" }, userFacts: [], userMessage: "Synthetic case." };
    const providerFor = (id) => ({
      id, model: "synthetic",
      async generate({ metadata }) {
        if (id === slot && metadata.stage === stage) return { text: MALFORMED_COMPLETION };
        const value = fixture[id][metadata.fixtureKey];
        assert.ok(value, `unexpected call to ${id} ${metadata.stage}`);
        return { text: JSON.stringify(value) };
      }
    });
    await assert.rejects(run({
      context,
      providers: { openai: providerFor("openai"), anthropic: providerFor("anthropic") },
      config: { adjudicatorProvider: "openai", ledgerMode: "off" }
    }), (error) => {
      assertPrivateParseError(error);
      return true;
    });
  });
}

for (const transport of ["anthropic", "venice"]) {
  for (const stage of ["audit", "repair", "backend extraction"]) {
    test(`private ${stage} on ${transport} keeps malformed completion text out of the review error`, async (t) => {
      const env = await makeReplyEnvironment(t, { startListener: false, cases: [CASE_ID] });
      const draftAccess = env.access.supervisorDraftAccess;
      const built = await buildSupervisorReviewRuntime({
        environment: { ...VENICE_SETTINGS, [TRANSPORT]: transport, ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY },
        privateRoot: env.rootDir,
        source: draftAccess.source
      });
      assert.equal(built.reason, null);
      t.after(() => built.spendLock.release());
      const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
        const venice = transport === "venice";
        assert.equal(url, venice ? VENICE_URL : "https://api.anthropic.com/v1/messages");
        const prompt = JSON.parse(options.body).messages.at(-1).content;
        const text = stage === "repair" && prompt.startsWith("AUTHORIZED AUDIT PACKET\n")
          ? JSON.stringify({
            findings: [{ id: "finding:1", code: "SYNTHETIC_UNCERTAINTY", severity: "substantive", summary: "Synthetic repair is required." }],
            repair_induced_checks: []
          })
          : MALFORMED_COMPLETION;
        return Response.json(venice ? completion(text) : { id: "synthetic-messages-id", content: [{ type: "text", text }] });
      });
      const drafts = createPrivateSupervisorDraftService({ privateCaseSource: draftAccess.source, modelRuntime: built.runtime, maximumInvocationAttempts: 1 });
      const backend = stage === "backend extraction";
      const ticket = await draftAccess.authorize(CASE_ID, authContext);
      await assert.rejects(drafts.submitCandidateForReview({
        caseId: CASE_ID, source: backend ? "backend_produced" : draft.source, text: backend ? null : draft.text,
        idempotencyKey: draft.idempotency_key, authContext: ticket, channel: "authenticated_agent"
      }), (error) => {
        assert.equal(error.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
        assertPrivateParseError(error);
        return true;
      });
      assert.equal(fetch.mock.callCount(), stage === "repair" ? 2 : 1);
    });
  }
}

test("private backend case_audit keeps malformed completion text out of the review error", async (t) => {
  const env = await makeReplyEnvironment(t, { startListener: false, cases: [CASE_ID] });
  const draftAccess = env.access.supervisorDraftAccess;
  const built = await buildSupervisorReviewRuntime({
    environment: { ...VENICE_SETTINGS, OPENAI_API_KEY: OPENAI_KEY, THERAPY_PROCESSING_MODE: "reviewed" },
    privateRoot: env.rootDir,
    source: draftAccess.source
  });
  assert.equal(built.reason, null);
  t.after(() => built.spendLock.release());
  const fixture = JSON.parse(await fs.readFile(new URL("../fixtures/mock-responses/A001.json", import.meta.url), "utf8"));
  const extraction = {
    ...fixture.anthropic.case_extraction, path_update: null, relational_readiness: null,
    romance_guide_context: null, threat_pathway: null, compatibility_assessment: null
  };
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    if (url === VENICE_URL) return Response.json(completion(JSON.stringify(extraction)));
    assert.equal(url, "https://api.openai.com/v1/responses");
    return Response.json({ output_text: MALFORMED_COMPLETION });
  });
  const drafts = createPrivateSupervisorDraftService({ privateCaseSource: draftAccess.source, modelRuntime: built.runtime, maximumInvocationAttempts: 1 });
  const ticket = await draftAccess.authorize(CASE_ID, authContext);
  await assert.rejects(drafts.submitCandidateForReview({
    caseId: CASE_ID, source: "backend_produced", idempotencyKey: draft.idempotency_key, authContext: ticket, channel: "authenticated_agent"
  }), (error) => {
    assert.equal(error.code, "SUPERVISOR_REVIEW_UNAVAILABLE");
    assertPrivateParseError(error);
    return true;
  });
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), [VENICE_URL, "https://api.openai.com/v1/responses"]);
});

test("CLI children use CLI providers and cannot inherit the Venice key", async (t) => {
  const privateRoot = await tempDir(t);
  const command = path.join(privateRoot, "synthetic-cli");
  await fs.writeFile(command, `#!/bin/sh
probe=false
for arg in "$@"; do
  if [ "$arg" = "--help" ]; then probe=true; fi
done
venice=false
if [ "\${VENICE_API_KEY+x}" = x ]; then venice=true; fi
printf '{"probe":%s,"venice":%s}\\n' "$probe" "$venice" >> "$SYNTHETIC_CHILD_ENV_FILE"
if [ "$probe" = true ]; then
  printf '%s\\n' '--print --output-format --json-schema --output-schema --output-last-message'
else
  exit 9
fi
`, { mode: 0o700 });
  for (const transport of ["venice", undefined, "anthropic"]) {
    await t.test(`transport ${transport ?? "absent"}`, async () => {
      const marker = path.join(privateRoot, `child-env-${transport ?? "absent"}.jsonl`);
      const environment = {
        ...VENICE_SETTINGS, INNER_SIGNAL_MODE: "cli", CLAUDE_COMMAND: command, CODEX_COMMAND: command, SYNTHETIC_CHILD_ENV_FILE: marker
      };
      if (transport === undefined) delete environment[TRANSPORT];
      else environment[TRANSPORT] = transport;
      let providers;
      const built = await buildSupervisorReviewRuntime({
        environment, privateRoot, source: {},
        createProvidersFn(config, options) { providers = createProviders(config, options); return providers; }
      });
      assert.equal(built.reason, null);
      assert.ok(providers.anthropic instanceof ClaudeCliProvider);
      const capabilities = await providers.anthropic.capabilities();
      assert.ok(capabilities.flags.print, capabilities.helpText);
      await assert.rejects(providers.anthropic.generate({ ...PROMPT, outputSchema: { type: "object" } }), /Claude CLI exited with status 9/u);
      await assert.rejects(providers.openai.generate({ ...PROMPT, outputSchema: { type: "object" } }), /Codex CLI exited with status 9/u);
      const children = (await fs.readFile(marker, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(children, [{ probe: true, venice: false }, { probe: false, venice: false }, { probe: true, venice: false }, { probe: false, venice: false }]);
    });
  }
});

test("Venice renderer uses the Claude prompt on both attempts and parses a malformed retry privately", async (t) => {
  const node = "IC.CREDIBILITY_REPAIR";
  const systems = [];
  const started = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, VENICE_URL);
    assert.equal(options.headers.Authorization, `Bearer ${VENICE_KEY}`);
    const { messages } = JSON.parse(options.body);
    systems.push(messages[0].content);
    const text = systems.length === 1
      ? JSON.stringify({ answer: "Synthetic reply.", next_question: "", realized_nodes: [] })
      : MALFORMED_COMPLETION;
    return Response.json(completion(text));
  });
  await assert.rejects(realizeAdjudication({
    context: { userMessage: "Synthetic client message.", privateModelOutput: true, interventionContract: { primaryJob: { id: node } } },
    adjudication: {}, provider: provider(),
    onProgress: ({ stage, status }) => { if (status === "started") started.push(stage); }
  }), (error) => {
    assertPrivateParseError(error);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 2);
  assert.match(systems[0], /^You are the Claude response realizer/u);
  assert.match(systems[1], /^You are the Claude response realizer/u);
  assert.deepEqual(started, ["realization:venice", "realization_retry:venice"]);
});

test("private realization keeps malformed completion text out of its error", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(completion(MALFORMED_COMPLETION)));
  await assert.rejects(realizeAdjudication({
    context: { userMessage: "Synthetic client message.", privateModelOutput: true },
    adjudication: {}, provider: provider()
  }), (error) => {
    assertPrivateParseError(error);
    return true;
  });
});

test("deterministic renderer fallback needs no provider", async () => {
  const rendered = await realizeAdjudication({
    context: { interventionContract: { protectiveCompatibilityContract: { forceFallback: true } } },
    adjudication: { next_question: "" }
  });
  assert.match(rendered.raw.requestId, /^deterministic-protective-fallback:/u);
});

test("runtime fingerprint includes the review transport but excludes the Venice key", async (t) => {
  const root = await tempDir(t);
  const write = (transport, key) => fs.writeFile(path.join(root, ".env"), `${TRANSPORT}=${transport}\nVENICE_API_KEY=${key}\n`);
  await write("anthropic", VENICE_KEY);
  const initial = await computeRuntimeFingerprint(root);
  await write("venice", VENICE_KEY);
  const venice = await computeRuntimeFingerprint(root);
  assert.notEqual(venice, initial);
  await write("venice", "rotated-synthetic-key");
  assert.equal(await computeRuntimeFingerprint(root), venice);
});
