import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RuntimeError } from "../core/errors.mjs";
import { anthropicCallCostUsd, anthropicMaximumCallCostUsd, hasAnthropicPrice } from "../providers/anthropic-prices.mjs";
import { hasVenicePrice, veniceMaximumCallCostUsd, veniceReportedCostUsd } from "../providers/venice-prices.mjs";

export const SUPERVISOR_SPEND_FILENAME = "supervisor-spend.json";
// The quoted rates resolve to whole tenths of a microdollar per token. Sum integers so
// repeated small charges can reach the cap exactly.
const UNITS_PER_USD = 10_000_000;

function readCap(raw, setting, fallback, maximum) {
  if (raw === undefined) return fallback;
  const number = typeof raw === "number" || (typeof raw === "string" && /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/iu.test(raw))
    ? Number(raw) : NaN;
  if (!Number.isFinite(number) || number < 0 || number > maximum) {
    throw new RuntimeError(`${setting} must be a number from 0 to ${maximum}.`, { code: "BAD_SUPERVISOR_SPEND_CAP" });
  }
  return number;
}

export function readSupervisorDailyCap(environment) {
  const setting = "INNER_SIGNAL_SUPERVISOR_DAILY_CAP_USD";
  return readCap(environment[setting], setting, 5, 50);
}

export function readSupervisorMonthlyCap(environment) {
  const setting = "INNER_SIGNAL_SUPERVISOR_MONTHLY_CAP_USD";
  return readCap(environment[setting], setting, 150, 190);
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const utcMonth = (day) => day.slice(0, 7);
function validDay(day) {
  const date = typeof day === "string" ? Date.parse(`${day}T00:00:00.000Z`) : NaN;
  return Number.isFinite(date) && day === utcDay(date);
}
const capReached = (period = "daily") => new RuntimeError(`The supervisor review's ${period} spending cap has been reached.`, {
  code: `SUPERVISOR_${period.toUpperCase()}_CAP_REACHED`
});
const ledgerUnreadable = () => new RuntimeError("The supervisor review's spending ledger is unusable.", {
  code: "SUPERVISOR_SPEND_LEDGER_UNREADABLE"
});
const reviewClosing = () => new RuntimeError("The supervisor review is shutting down.", {
  code: "SUPERVISOR_REVIEW_UNAVAILABLE"
});
const spendAboveHold = (transport) => new RuntimeError(transport === "venice"
  ? "A Venice receipt exceeded its spending hold."
  : "An Anthropic usage receipt exceeded its spending hold.", {
  code: "SUPERVISOR_SPEND_ABOVE_HOLD"
});
const validUnits = (units) => Number.isSafeInteger(units) && units >= 0;

export async function assertRegularSpendFile(file) {
  try {
    if ((await fs.lstat(file)).isFile()) return;
  } catch (error) {
    if (error?.code === "ENOENT") return;
  }
  throw ledgerUnreadable();
}

export async function readSupervisorSpendLedger(file, day = utcDay(Date.now())) {
  await assertRegularSpendFile(file);
  let entry;
  try {
    entry = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw ledgerUnreadable();
  }
  if (!validDay(entry?.day) || entry.day > day || !validUnits(entry.spendUnits)) throw ledgerUnreadable();
  if (entry.earlierHolds !== undefined && (!Array.isArray(entry.earlierHolds)
    || entry.earlierHolds.some((hold) => !validDay(hold?.day) || hold.day >= entry.day || !validUnits(hold.units)))) {
    throw ledgerUnreadable();
  }
  // A daily-only ledger has no record of earlier days. Carry forward the spend it does record.
  if (entry.month === undefined && entry.monthSpendUnits === undefined) {
    return { ...entry, month: utcMonth(entry.day), monthSpendUnits: entry.spendUnits };
  }
  if (entry.month !== utcMonth(entry.day) || !validUnits(entry.monthSpendUnits) || entry.monthSpendUnits < entry.spendUnits) throw ledgerUnreadable();
  return entry;
}

async function writeSpend(file, entry) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(entry)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
    const directory = await fs.open(path.dirname(file), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function spendForDay(day, disk, remembered) {
  const month = utcMonth(day);
  return {
    day,
    spendUnits: Math.max(disk?.day === day ? disk.spendUnits : 0, remembered?.day === day ? remembered.spendUnits : 0),
    month,
    monthSpendUnits: Math.max(disk?.month === month ? disk.monthSpendUnits : 0, remembered?.month === month ? remembered.monthSpendUnits : 0)
  };
}

export function createSupervisorSpendLedger({
  file, dailyCapUsd, monthlyCapUsd, now = Date.now, transport = "anthropic"
}) {
  const venice = transport === "venice";
  const hasPrice = venice ? hasVenicePrice : hasAnthropicPrice;
  const maximumCallCostUsd = venice ? veniceMaximumCallCostUsd : anthropicMaximumCallCostUsd;
  let tail = Promise.resolve();
  let closing = false;
  let failedUnbilledSettlement = false;
  const blockedDays = new Set();
  const aboveHoldMonths = new Set();
  const holds = new Set();
  const requests = new Set();
  let remembered;

  function enqueue(step) {
    const result = tail.then(step);
    tail = result.catch(() => {});
    return result;
  }

  async function write(balance, hold, units) {
    const { day, month } = balance;
    const entry = {
      day,
      spendUnits: balance.spendUnits + (day === hold.day ? units : 0),
      month,
      monthSpendUnits: balance.monthSpendUnits + (month === utcMonth(hold.day) ? units : 0)
    };
    // The current day already includes its own holds. Preserve older holds without a receipt across rollover.
    const earlierHolds = [...holds].filter(({ day }) => day !== entry.day);
    if (earlierHolds.length) entry.earlierHolds = earlierHolds;
    try {
      if (!validUnits(entry.spendUnits) || !validUnits(entry.monthSpendUnits)) throw ledgerUnreadable();
      await writeSpend(file, entry);
      remembered = entry;
    } catch {
      blockedDays.add(balance.day);
      throw ledgerUnreadable();
    }
  }

  function assertAdmission(day) {
    if (closing) throw reviewClosing();
    if (aboveHoldMonths.has(utcMonth(day))) throw spendAboveHold(transport);
    if (failedUnbilledSettlement || blockedDays.has(day)) throw ledgerUnreadable();
  }

  async function reserve(holdUnits) {
    const day = utcDay(now());
    assertAdmission(day);
    if (dailyCapUsd === 0) throw capReached();
    if (monthlyCapUsd === 0) throw capReached("monthly");
    let disk;
    try {
      disk = await readSupervisorSpendLedger(file, day);
    } catch (error) {
      blockedDays.add(day);
      throw error;
    }
    // Keep an observed balance as a floor even on refusal, without rolling the ledger forward on a refusal alone.
    const latestDay = disk && (!remembered || disk.day > remembered.day) ? disk.day : remembered?.day;
    if (latestDay) remembered = spendForDay(latestDay, disk, remembered);
    const balance = spendForDay(day, disk, remembered);

    let heldOutsideDay = 0;
    let heldOutsideMonth = 0;
    for (const hold of holds) {
      if (hold.day !== day) heldOutsideDay += hold.units;
      if (utcMonth(hold.day) !== balance.month) heldOutsideMonth += hold.units;
    }
    if ((balance.spendUnits + heldOutsideDay + holdUnits) / UNITS_PER_USD > dailyCapUsd) throw capReached();
    if ((balance.monthSpendUnits + heldOutsideMonth + holdUnits) / UNITS_PER_USD > monthlyCapUsd) throw capReached("monthly");

    const hold = { day, units: holdUnits };
    await write(balance, hold, holdUnits);
    holds.add(hold);
    return hold;
  }

  async function settle(hold, units) {
    holds.delete(hold);
    // Replace only this hold in the latest balance. A newer reservation may have rolled the ledger forward.
    if (units !== hold.units || hold.day !== remembered.day) await write(remembered, hold, units - hold.units);
  }

  async function runRequest(model, body, maxOutputTokens, request) {
    if (!hasPrice(model)) throw new RuntimeError("This model has no supervisor review price.", { code: "NO_PRICE_FOR_MODEL" });
    const maximumCost = maximumCallCostUsd(model, body, maxOutputTokens);
    if (maximumCost === null) throw capReached();
    const holdUnits = Math.round(maximumCost * UNITS_PER_USD);
    let hold;
    for (;;) {
      hold = await enqueue(() => reserve(holdUnits));
      try {
        assertAdmission(hold.day);
      } catch (error) {
        await enqueue(() => settle(hold, 0));
        throw error;
      }
      if (utcDay(now()) === hold.day) break;
      await enqueue(() => settle(hold, 0));
    }
    let receipt;
    let requestFailed = false;
    try {
      return await request((value) => { receipt = value; });
    } catch (error) {
      requestFailed = true;
      throw error;
    } finally {
      const unbilled = receipt?.unbilled === true;
      const cost = unbilled ? 0 : venice ? veniceReportedCostUsd(receipt?.cost) : anthropicCallCostUsd(model, receipt?.usage);
      if (cost !== null) {
        const nearestUnits = Math.round(cost * UNITS_PER_USD);
        // Compare in USD so scaling cannot hide a fractional overage at a unit boundary.
        const units = venice && nearestUnits / UNITS_PER_USD < cost ? nearestUnits + 1 : nearestUnits;
        const aboveHold = units > hold.units;
        // Block admission as soon as the overage is known, including while settlement waits or fails.
        if (aboveHold) aboveHoldMonths.add(utcMonth(hold.day));
        try {
          await enqueue(async () => {
            try {
              await settle(hold, units);
            } catch (error) {
              if (!venice || !unbilled || !requestFailed) throw error;
              // Preserve the provider refusal for this caller. Later callers must stop at admission.
              failedUnbilledSettlement = true;
            }
          });
        } finally {
          if (aboveHold) throw spendAboveHold(transport);
        }
      }
    }
  }

  function requestBudget(model, body, maxOutputTokens, request) {
    const result = runRequest(model, body, maxOutputTokens, request);
    requests.add(result);
    const forget = () => requests.delete(result);
    result.then(forget, forget);
    return result;
  }

  return {
    requestBudget,
    async initialize() {
      remembered = await readSupervisorSpendLedger(file, utcDay(now()));
      for (const hold of remembered?.earlierHolds ?? []) holds.add(hold);
    },
    close() {
      closing = true;
      return Promise.allSettled(requests);
    }
  };
}
