import test from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "../src/providers/anthropic.mjs";
import { anthropicCallCostUsd, hasAnthropicPrice } from "../src/providers/anthropic-prices.mjs";
import { createProviders } from "../src/providers/factory.mjs";

const MODELS = [
  ["claude-opus-5-5", [4, 5, 8, 0.20, 20], 51.1, 29.4],
  ["claude-sonnet-5-5", [2, 2.50, 4, 0.10, 10], 25.55, 14.7],
  ["claude-fable-5-2", [8, 10, 16, 0.20, 40], 102.1, 58.4]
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
    assert.deepEqual(tokenCounts.map((usage) => anthropicCallCostUsd(model, usage)), rates);
    const usage = { input_tokens: million, cache_creation_input_tokens: 3 * million, cache_read_input_tokens: 2 * million, output_tokens: 500_000 };
    assert.equal(anthropicCallCostUsd(model, usage), withAggregate);
    assert.equal(anthropicCallCostUsd(model, { ...usage, cache_creation: {} }), withAggregate);
    assert.equal(anthropicCallCostUsd(model, { ...usage, cache_creation: { ephemeral_5m_input_tokens: million, ephemeral_1h_input_tokens: 4 * million }, cache_read_input_tokens: 500_000, output_tokens: 500_000 }), withSplit);
    assert.equal(anthropicCallCostUsd(model, { input_tokens: 0, output_tokens: 0 }), 0);
    assert.equal(anthropicCallCostUsd(model, {}), null);
    assert.equal(anthropicCallCostUsd(model, { input_tokens: -1 }), null);
  });
}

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
