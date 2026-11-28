// Anthropic's API price list, cached 2026-11-03 and checked 2026-11-28.
// USD per million tokens.
const PRICES = Object.freeze({
  "claude-opus-5-5": { input: 4, write5m: 5, write1h: 8, read: 0.20, output: 20 },
  "claude-sonnet-5-5": { input: 2, write5m: 2.50, write1h: 4, read: 0.10, output: 10 },
  "claude-fable-5-2": { input: 8, write5m: 10, write1h: 16, read: 0.20, output: 40 }
});

export const hasAnthropicPrice = (model) => Object.hasOwn(PRICES, model);

// Null means the price or a usable token count is unavailable. Anthropic's split, when
// present, accounts for cache writes in place of the aggregate count.
export function anthropicCallCostUsd(model, usage) {
  if (!hasAnthropicPrice(model) || !usage) return null;
  const split = usage.cache_creation;
  const hasSplit = split?.ephemeral_5m_input_tokens !== undefined || split?.ephemeral_1h_input_tokens !== undefined;
  const counts = [usage.input_tokens, hasSplit ? split.ephemeral_5m_input_tokens : usage.cache_creation_input_tokens,
    hasSplit ? split.ephemeral_1h_input_tokens : undefined, usage.cache_read_input_tokens, usage.output_tokens];
  if (counts.every((count) => count === undefined)
    || counts.some((count) => count !== undefined && (!Number.isSafeInteger(count) || count < 0))) return null;
  const { input, write5m, write1h, read, output } = PRICES[model];
  const [inputTokens = 0, write5mTokens = 0, write1hTokens = 0, readTokens = 0, outputTokens = 0] = counts;
  return (input * inputTokens + write5m * write5mTokens + write1h * write1hTokens + read * readTokens + output * outputTokens) / 1_000_000;
}
