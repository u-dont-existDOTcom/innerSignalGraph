import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RuntimeError } from "../core/errors.mjs";
import { anthropicCallCostUsd, anthropicMaximumCallCostUsd, hasAnthropicPrice } from "../providers/anthropic-prices.mjs";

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
const capReached = (period = "daily") => new RuntimeError(`The supervisor review's ${period} spending cap has been reached.`, {
  code: `SUPERVISOR_${period.toUpperCase()}_CAP_REACHED`
});
const ledgerUnreadable = () => new RuntimeError("The supervisor review's spending ledger is unusable.", {
  code: "SUPERVISOR_SPEND_LEDGER_UNREADABLE"
});
const reviewClosing = () => new RuntimeError("The supervisor review is shutting down.", {
  code: "SUPERVISOR_REVIEW_UNAVAILABLE"
});
const spendAboveHold = () => new RuntimeError("An Anthropic usage receipt exceeded its spending hold.", {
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
  const entryDate = typeof entry?.day === "string" ? Date.parse(`${entry.day}T00:00:00.000Z`) : NaN;
  if (!Number.isFinite(entryDate) || entry.day !== utcDay(entryDate) || entry.day > day || !validUnits(entry.spendUnits)) throw ledgerUnreadable();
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

export function createSupervisorSpendLedger({ file, dailyCapUsd, monthlyCapUsd, now = Date.now }) {
  let tail = Promise.resolve();
  let closing = false;
  let blockedDay;
  let aboveHoldMonth;
  let remembered;

  const write = async (balance, units) => {
    const entry = { ...balance, spendUnits: balance.spendUnits + units, monthSpendUnits: balance.monthSpendUnits + units };
    try {
      if (!validUnits(entry.spendUnits) || !validUnits(entry.monthSpendUnits)) throw ledgerUnreadable();
      await writeSpend(file, entry);
      remembered = entry;
    } catch {
      blockedDay = balance.day;
      throw ledgerUnreadable();
    }
  };

  async function reserve(day, holdUnits) {
    if (closing) throw reviewClosing();
    if (utcMonth(day) === aboveHoldMonth) throw spendAboveHold();
    if (day === blockedDay) throw ledgerUnreadable();
    if (dailyCapUsd === 0) throw capReached();
    if (monthlyCapUsd === 0) throw capReached("monthly");
    let disk;
    try {
      disk = await readSupervisorSpendLedger(file, day);
    } catch (error) {
      blockedDay = day;
      throw error;
    }
    const balance = spendForDay(day, disk, remembered);
    remembered = balance;
    if ((balance.spendUnits + holdUnits) / UNITS_PER_USD > dailyCapUsd) throw capReached();
    if ((balance.monthSpendUnits + holdUnits) / UNITS_PER_USD > monthlyCapUsd) throw capReached("monthly");

    await write(balance, holdUnits);
    return balance;
  }

  function requestBudget(model, body, maxOutputTokens, request) {
    const result = tail.then(async () => {
      if (!hasAnthropicPrice(model)) throw new RuntimeError("This model has no supervisor review price.", { code: "NO_PRICE_FOR_MODEL" });
      const maximumCost = anthropicMaximumCallCostUsd(model, body, maxOutputTokens);
      if (maximumCost === null) throw capReached();
      const holdUnits = Math.round(maximumCost * UNITS_PER_USD);
      let balance;
      for (;;) {
        const day = utcDay(now());
        balance = await reserve(day, holdUnits);
        if (!closing && utcDay(now()) === day) break;
        // The hold never dispatched. Release it before stopping or reserving against the new UTC day.
        await write(balance, 0);
        if (closing) throw reviewClosing();
      }
      let receipt;
      try {
        return await request((value) => { receipt = value; });
      } finally {
        const cost = receipt?.unbilled === true ? 0 : anthropicCallCostUsd(model, receipt?.usage);
        if (cost !== null) {
          const units = Math.round(cost * UNITS_PER_USD);
          const aboveHold = units > holdUnits;
          // Keep the block in this process even if settling the receipt fails.
          if (aboveHold) aboveHoldMonth = balance.month;
          try {
            if (units !== holdUnits) await write(balance, units);
          } finally {
            if (aboveHold) throw spendAboveHold();
          }
        }
      }
    });
    tail = result.catch(() => {});
    return result;
  }

  return {
    requestBudget,
    async initialize() {
      remembered = await readSupervisorSpendLedger(file, utcDay(now()));
    },
    close() {
      closing = true;
      return tail;
    }
  };
}
