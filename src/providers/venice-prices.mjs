// Highest input (one-hour cache write) and output rates from Venice's model list,
// captured 2026-11-29. USD per million tokens.
const PRICES = Object.freeze({
  "claude-opus-5-5": { write1h: 8, output: 20 },
  "claude-sonnet-5-5": { write1h: 4, output: 10 }
});

export const hasVenicePrice = (model) => Object.hasOwn(PRICES, model);
const isTokenCount = (count) => Number.isSafeInteger(count) && count >= 0;
const isCharge = (amount) => Number.isFinite(amount) && amount >= 0;

export function veniceMaximumCallCostUnits(model, body, maxOutputTokens, unitsPerUsd) {
  if (!hasVenicePrice(model) || !isTokenCount(maxOutputTokens)) return null;
  const { write1h, output } = PRICES[model];
  const unitsPerRate = unitsPerUsd / 1_000_000;
  return write1h * unitsPerRate * Buffer.byteLength(body, "utf8") + output * unitsPerRate * maxOutputTokens;
}

function chargeUnits(amount, unitsPerUsd) {
  const scaled = amount * unitsPerUsd;
  const nearest = Math.round(scaled);
  // Allow scaling error near a whole unit, while preserving every positive charge.
  const tolerance = Math.min(Number.EPSILON * scaled, 0.000001);
  return scaled - nearest <= tolerance ? nearest : Math.ceil(scaled);
}

export function veniceReportedCostUnits(cost, unitsPerUsd) {
  if (!isCharge(cost?.usd) || !isCharge(cost?.diem)) return null;
  return chargeUnits(cost.usd, unitsPerUsd) + chargeUnits(cost.diem, unitsPerUsd);
}
