// Anthropic's API price list, cached 2026-11-03 and checked 2026-11-28.
// USD per million tokens.
const PRICES = Object.freeze({
  "claude-opus-5-5": { input: 4, write5m: 5, write1h: 8, read: 0.20, output: 20 },
  "claude-sonnet-5-5": { input: 2, write5m: 2.50, write1h: 4, read: 0.10, output: 10 },
  "claude-fable-5-2": { input: 8, write5m: 10, write1h: 16, read: 0.20, output: 40 }
});

export const hasAnthropicPrice = (model) => Object.hasOwn(PRICES, model);
const isTokenCount = (count) => Number.isSafeInteger(count) && count >= 0;

export function anthropicMaximumCallCostUsd(model, body, maxOutputTokens) {
  if (!hasAnthropicPrice(model) || !isTokenCount(maxOutputTokens)) return null;
  const { write1h, output } = PRICES[model];
  return (write1h * Buffer.byteLength(body, "utf8") + output * maxOutputTokens) / 1_000_000;
}

// A partial receipt cannot replace the hold. Price any cache-write tokens whose TTL is unknown at the highest rate.
export function anthropicCallCostUsd(model, usage) {
  if (!hasAnthropicPrice(model) || !isTokenCount(usage?.input_tokens) || !isTokenCount(usage?.output_tokens)) return null;
  const { cache_creation: split, cache_creation_input_tokens: aggregate = 0, cache_read_input_tokens: readTokens = 0 } = usage;
  if (split !== undefined && (!split || typeof split !== "object" || Array.isArray(split))) return null;
  const { ephemeral_5m_input_tokens: write5mTokens = 0, ephemeral_1h_input_tokens: write1hTokens = 0 } = split ?? {};
  if (![aggregate, readTokens, write5mTokens, write1hTokens].every(isTokenCount)) return null;
  const unsplit = Math.max(0, aggregate - write5mTokens - write1hTokens);
  const { input, write5m, write1h, read, output } = PRICES[model];
  return (input * usage.input_tokens + write5m * write5mTokens + write1h * (write1hTokens + unsplit)
    + read * readTokens + output * usage.output_tokens) / 1_000_000;
}
