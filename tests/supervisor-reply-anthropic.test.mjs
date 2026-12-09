import test from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "../src/providers/anthropic.mjs";
import { anthropicCallCostUsd, hasAnthropicPrice } from "../src/providers/anthropic-prices.mjs";
import { createProviders } from "../src/providers/factory.mjs";

const MODELS = [
  ["claude-opus-5-5", [4, 5, 8, 0.20, 20], 51.1, 38.4],
  ["claude-sonnet-5-5", [2, 2.50, 4, 0.10, 10], 25.55, 19.2],
  ["claude-fable-5-2", [8, 10, 16, 0.20, 40], 102.1, 76.4]
];

for (const [model, rates, withSplit, withAggregate] of MODELS) {
  test(`${model} prices input, both cache write lifetimes, cache reads and output`, () => {
    const million = 1_000_000;
    assert.equal(hasAnthropicPrice(model), true);
    const tokenCounts = [
      { input_tokens: million },
      { cache_creation: { ephemeral_5m_input_tokens: million } },
      { cache_creation: { ephemeral_1h_input_tokens: million } },
      { cache_read_input_tokens: million },
      { output_tokens: million }
    ];
    assert.deepEqual(tokenCounts.map((usage) => anthropicCallCostUsd(model, { input_tokens: 0, output_tokens: 0, ...usage })), rates);
    const usage = { input_tokens: million, cache_creation_input_tokens: 3 * million, cache_read_input_tokens: 2 * million, output_tokens: 500_000 };
    assert.equal(anthropicCallCostUsd(model, usage), withAggregate);
    assert.equal(anthropicCallCostUsd(model, { ...usage, cache_creation: {} }), withAggregate);
    assert.equal(anthropicCallCostUsd(model, { ...usage, cache_creation: { ephemeral_5m_input_tokens: million, ephemeral_1h_input_tokens: 4 * million }, cache_read_input_tokens: 500_000, output_tokens: 500_000 }), withSplit);
    assert.equal(anthropicCallCostUsd(model, { input_tokens: 0, output_tokens: 0 }), 0);
    assert.equal(anthropicCallCostUsd(model, {}), null);
    assert.equal(anthropicCallCostUsd(model, { input_tokens: -1 }), null);
  });
}

test("a receipt requires safe non-negative input, output and any reported cache counts", () => {
  const model = "claude-sonnet-5-5";
  const usage = { input_tokens: 1, output_tokens: 1 };
  assert.equal(anthropicCallCostUsd(model, { output_tokens: 0 }), null);
  assert.equal(anthropicCallCostUsd(model, { input_tokens: 0 }), null);
  for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
    for (const invalid of [-1, 0.5, null, "1", Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(anthropicCallCostUsd(model, { ...usage, [key]: invalid }), null, key);
    }
  }
  for (const key of ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"]) {
    for (const invalid of [-1, 0.5, null, "1", Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(anthropicCallCostUsd(model, { ...usage, cache_creation: { [key]: invalid }, cache_creation_input_tokens: 1 }), null, key);
    }
  }
  for (const invalid of [null, [], "synthetic"]) {
    assert.equal(anthropicCallCostUsd(model, { ...usage, cache_creation: invalid }), null);
  }
});

test("cache writes outside the reported TTL split cost the one-hour rate", () => {
  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 10_000,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } };
  assert.equal(anthropicCallCostUsd("claude-sonnet-5-5", usage), 0.03985);
});

test("models outside the price list have no price", () => {
  for (const model of ["claude-fable-5", "constructor"]) {
    assert.equal(hasAnthropicPrice(model), false);
    assert.equal(anthropicCallCostUsd(model, { input_tokens: 1, output_tokens: 1 }), null);
  }
});

test("Anthropic system caching is opt-in and the default request body is byte-identical", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    bodies.push(init.body);
    return Response.json({ content: [{ type: "text", text: "Synthetic response." }] });
  });
  const config = { apiKey: "synthetic", model: "claude-opus-5-5", maxOutputTokens: 100 };
  const input = { system: "Synthetic rules.\nSecond line.", user: "Synthetic question?" };
  await new AnthropicProvider(config).generate(input);
  await new AnthropicProvider({ ...config, cacheSystemPrompt: false }).generate(input);
  const { anthropic, renderer } = createProviders({ mode: "api", anthropicApiKey: config.apiKey, anthropicModel: config.model, maxOutputTokens: config.maxOutputTokens });
  await anthropic.generate(input);
  await renderer.generate(input);
  await new AnthropicProvider({ ...config, cacheSystemPrompt: true }).generate(input);
  const originalBody = '{"model":"claude-opus-5-5","max_tokens":100,"system":"Synthetic rules.\\nSecond line.","messages":[{"role":"user","content":"Synthetic question?"}]}';
  assert.deepEqual(bodies.slice(0, 4), Array(4).fill(originalBody));
  assert.deepEqual(JSON.parse(bodies[4]), {
    model: "claude-opus-5-5",
    max_tokens: 100,
    system: [{ type: "text", text: input.system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: input.user }]
  });
});

test("direct Anthropic adds only a configured workspace header and keeps echoed IDs private", async (t) => {
  const workspaceId = "wrkspc_01TESTWORKSPACE";
  const headers = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    headers.push(Object.entries(init.headers));
    if (headers.length === 3) return Response.json({ error: { message: workspaceId } }, { status: 400 });
    return Response.json({ content: [{ type: "text", text: "Synthetic response." }], id: init.headers["anthropic-workspace-id"] });
  });
  const config = { apiKey: "synthetic", model: MODELS[0][0] };
  const input = { system: "Synthetic rules.", user: "Synthetic question?" };
  await new AnthropicProvider(config).generate(input);
  const scoped = new AnthropicProvider({ ...config, workspaceId });
  const reply = await scoped.generate(input);
  assert.ok(!JSON.stringify(reply).includes(workspaceId));
  await assert.rejects(scoped.generate(input), (error) => {
    assert.equal(error.message, "Anthropic returned HTTP 400.");
    assert.ok(!JSON.stringify(error.details).includes(workspaceId));
    return true;
  });
  const original = [["x-api-key", "synthetic"], ["anthropic-version", "2023-06-01"], ["content-type", "application/json"]];
  const withWorkspace = [...original, ["anthropic-workspace-id", workspaceId]];
  assert.deepEqual(headers, [original, withWorkspace, withWorkspace]);
});

test("Anthropic fetch failures use fixed words without retaining the rejected header value", async (t) => {
  const apiKey = "synthetic-rejected-key";
  const provider = new AnthropicProvider({ apiKey, model: "claude-sonnet-5-5" });
  const fetch = t.mock.method(globalThis, "fetch", async (_url, { headers }) => {
    throw new TypeError(`Synthetic rejected header: ${headers["x-api-key"]}`);
  });
  await assert.rejects(provider.generate({ system: "Synthetic rules.", user: "Synthetic question?", metadata: { stage: "case_audit" } }), (error) => {
    assert.equal(error.code, "PROVIDER_ERROR");
    assert.equal(error.message, "Anthropic request failed during generation.");
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("the provider emits an explicit unbilled signal for an Anthropic error and forwards complete error usage", async (t) => {
  const receipts = [];
  const provider = new AnthropicProvider({
    model: "claude-sonnet-5-5",
    requestBudget: (_model, _body, _max, request) => request((receipt) => receipts.push(receipt))
  });
  const error = { type: "error", error: { type: "rate_limit_error" } };
  const usage = { input_tokens: 20, output_tokens: 0 };
  const responses = [
    Response.json(error, { status: 429 }),
    Response.json({ ...error, usage }, { status: 429 })
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  for (let i = 0; i < 2; i++) {
    await assert.rejects(provider.generate({ system: "Synthetic rules.", user: "Synthetic question?" }), /HTTP 429/u);
  }
  assert.deepEqual(receipts, [{ unbilled: true }, { usage }]);
});
