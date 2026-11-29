// Venice's model list, captured 2026-11-29. USD per million tokens.
const PRICES = Object.freeze({
  "claude-opus-5-5": { input: 4, write5m: 5, write1h: 8, read: 0.20, output: 20 },
  "claude-sonnet-5-5": { input: 2, write5m: 2.50, write1h: 4, read: 0.10, output: 10 }
});

export const hasVenicePrice = (model) => Object.hasOwn(PRICES, model);
const isTokenCount = (count) => Number.isSafeInteger(count) && count >= 0;
const isCharge = (amount) => Number.isFinite(amount) && amount >= 0;

export function veniceMaximumCallCostUsd(model, body, maxOutputTokens) {
  if (!hasVenicePrice(model) || !isTokenCount(maxOutputTokens)) return null;
  const { write1h, output } = PRICES[model];
  return (write1h * Buffer.byteLength(body, "utf8") + output * maxOutputTokens) / 1_000_000;
}

function veniceUsageCostUsd(model, usage) {
  const { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total, prompt_tokens_details: details } = usage ?? {};
  if (details != null && (typeof details !== "object" || Array.isArray(details))) return null;
  const {
    cached_tokens: cached = 0,
    cache_creation_5m_input_tokens: write5mTokens = 0,
    cache_creation_1h_input_tokens: write1hTokens = 0
  } = details ?? {};
  const split = write5mTokens + write1hTokens;
  const { cache_write_tokens: alias, cache_creation_input_tokens: written = alias === undefined ? split : alias } = details ?? {};
  if (![prompt, completion, cached, written, write5mTokens, write1hTokens].every(isTokenCount)) return null;
  if (alias !== undefined && alias !== written) return null;
  if (total !== undefined && total !== prompt + completion) return null;
  if (written < split || prompt - cached < written) return null;

  // Tokens outside the reported TTL split are charged at the highest write rate.
  const { input, write5m, write1h, read, output } = PRICES[model];
  return (input * (prompt - cached - written) + read * cached + write5m * write5mTokens
    + write1h * (written - write5mTokens) + output * completion) / 1_000_000;
}

export function veniceCallCostUsd(model, usage, cost) {
  if (!hasVenicePrice(model)) return null;
  const estimated = veniceUsageCostUsd(model, usage);
  const reported = isCharge(cost?.usd) && isCharge(cost?.diem) ? cost.usd + cost.diem : null;
  if (reported === null) return estimated;
  if (estimated === null) return reported;
  return Math.max(estimated, reported);
}
