import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { RuntimeError } from "../core/errors.mjs";
import { anthropicCallCostUsd, hasAnthropicPrice } from "../providers/anthropic-prices.mjs";

export const SUPERVISOR_SPEND_FILENAME = "supervisor-spend.json";
const CAP_SETTING = "INNER_SIGNAL_SUPERVISOR_DAILY_CAP_USD";
const UNREPORTED_COST_USD = 1;
// The quoted rates resolve to whole tenths of a microdollar per token. Sum integers so
// repeated small charges can reach the cap exactly.
const UNITS_PER_USD = 10_000_000;

export function readSupervisorDailyCap(environment) {
  const raw = environment[CAP_SETTING];
  if (raw === undefined) return 5;
  const number = typeof raw === "number" || (typeof raw === "string" && /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/iu.test(raw))
    ? Number(raw) : NaN;
  if (!Number.isFinite(number) || number < 0 || number > 50) {
    throw new Error(`${CAP_SETTING} must be a number from 0 to 50.`);
  }
  return number;
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const capReached = () => new RuntimeError("The supervisor review's daily spending cap has been reached.", { code: "SUPERVISOR_DAILY_CAP_REACHED" });

async function readSpend(file, day) {
  const raw = await fs.readFile(file, "utf8").catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) return 0;
  const entry = JSON.parse(raw);
  if (typeof entry?.day !== "string" || entry.day !== utcDay(Date.parse(`${entry.day}T00:00:00.000Z`)) || entry.day > day
    || !Number.isSafeInteger(entry.spendUnits) || entry.spendUnits < 0) throw capReached();
  return entry.day === day ? entry.spendUnits : 0;
}

async function writeSpend(file, day, spendUnits) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify({ day, spendUnits })}\n`, { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export function createSupervisorSpendLedger({ file, capUsd, now = Date.now }) {
  let tail = Promise.resolve();
  let blockedDay;

  return function requestBudget(model, request) {
    const result = tail.then(async () => {
      if (!hasAnthropicPrice(model)) throw new RuntimeError("This model has no supervisor review price.", { code: "NO_PRICE_FOR_MODEL" });
      const day = utcDay(now());
      if (day === blockedDay || capUsd === 0) throw capReached();
      let spent;
      try {
        spent = await readSpend(file, day);
      } catch {
        blockedDay = day;
        throw capReached();
      }
      if (spent / UNITS_PER_USD >= capUsd) throw capReached();

      const write = async (units) => {
        try {
          if (!Number.isSafeInteger(units)) throw capReached();
          await writeSpend(file, day, units);
        } catch {
          blockedDay = day;
          throw capReached();
        }
      };
      // Persist the fixed fallback before dispatch so a stopped process leaves a charge.
      // Replace it with the usage-based charge while the queue still holds this call.
      await write(spent + UNREPORTED_COST_USD * UNITS_PER_USD);
      let usage;
      try {
        return await request((value) => { usage = value; });
      } finally {
        const cost = anthropicCallCostUsd(model, usage);
        if (cost !== null && cost !== UNREPORTED_COST_USD) await write(spent + Math.round(cost * UNITS_PER_USD));
      }
    });
    tail = result.catch(() => {});
    return result;
  };
}
