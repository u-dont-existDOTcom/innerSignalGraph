// Highest input (one-hour cache write) and output rates from Venice's model list,
// captured 2026-11-29. USD per million tokens.
const PRICES = Object.freeze({
  "claude-opus-5-5": { write1h: 8, output: 20 },
  "claude-sonnet-5-5": { write1h: 4, output: 10 }
});

export const hasVenicePrice = (model) => Object.hasOwn(PRICES, model);
const isTokenCount = (count) => Number.isSafeInteger(count) && count >= 0;
const isCharge = (amount) => Number.isFinite(amount) && amount >= 0;

export function veniceMaximumCallCostUsd(model, body, maxOutputTokens) {
  if (!hasVenicePrice(model) || !isTokenCount(maxOutputTokens)) return null;
  const { write1h, output } = PRICES[model];
  return (write1h * Buffer.byteLength(body, "utf8") + output * maxOutputTokens) / 1_000_000;
}

export function veniceReportedCostUsd(cost) {
  return isCharge(cost?.usd) && isCharge(cost?.diem) ? cost.usd + cost.diem : null;
}
