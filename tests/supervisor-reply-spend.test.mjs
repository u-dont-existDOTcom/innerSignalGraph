import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AnthropicProvider } from "../src/providers/anthropic.mjs";
import { createSupervisorSpendLedger, readSupervisorDailyCap } from "../src/supervisor/supervisor-spend.mjs";

const MODEL = "claude-sonnet-5-5";
const CAP_SETTING = "INNER_SIGNAL_SUPERVISOR_DAILY_CAP_USD";
const CAPPED = { code: "SUPERVISOR_DAILY_CAP_REACHED" };
const LATE = Date.parse("2026-11-28T23:59:59Z");
const MIDNIGHT = Date.parse("2026-11-29T00:00:00Z");
const read = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const charge = (output_tokens) => (recordUsage) => recordUsage({ output_tokens });

async function spendFile(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-spend-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, "spend.json");
}

test("the daily cap defaults to five and accepts only numbers from zero through fifty", () => {
  assert.equal(readSupervisorDailyCap({}), 5);
  for (const [raw, expected] of [["0", 0], ["0.125", 0.125], ["50", 50], ["5e-2", 0.05]]) {
    assert.equal(readSupervisorDailyCap({ [CAP_SETTING]: raw }), expected);
  }
  for (const raw of ["", " ", "-0.01", "50.01", "Infinity", "0x10", "5 USD", "synthetic-secret"]) {
    assert.throws(() => readSupervisorDailyCap({ [CAP_SETTING]: raw }), {
      message: `${CAP_SETTING} must be a number from 0 to 50.`
    });
  }
});

test("spend survives a new ledger and resets at UTC midnight, using the day of dispatch", async (t) => {
  const file = await spendFile(t);
  let time = LATE;
  const options = { file, capUsd: 0.5, now: () => time };
  const ledger = createSupervisorSpendLedger(options);
  await ledger(MODEL, charge(50_000));

  const restarted = createSupervisorSpendLedger(options);
  await assert.rejects(restarted(MODEL, () => assert.fail("a capped call must not run")), CAPPED);
  time = MIDNIGHT;
  await restarted(MODEL, async (recordUsage) => {
    time += 86_400_000;
    recordUsage({ output_tokens: 100_000 });
  });
  assert.deepEqual(await read(file), { day: "2026-11-29", spendUnits: 10_000_000 });
  await restarted(MODEL, charge(20_000));
  assert.deepEqual(await read(file), { day: "2026-11-30", spendUnits: 2_000_000 });
});

test("the ledger atomically replaces its file with mode 0600 and leaves no temporary", async (t) => {
  const file = await spendFile(t);
  const ledger = createSupervisorSpendLedger({ file, capUsd: 5, now: () => LATE });
  await ledger(MODEL, charge(25_000));
  const previous = await fs.open(file, "r");
  t.after(() => previous.close());
  await ledger(MODEL, charge(25_000));
  assert.deepEqual(JSON.parse(await previous.readFile("utf8")), { day: "2026-11-28", spendUnits: 2_500_000 });
  assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits: 5_000_000 });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.notEqual((await previous.stat()).ino, (await fs.stat(file)).ino);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ["spend.json"]);
});

test("an unreadable, corrupt or invalid ledger refuses a call without replacing the file", async (t) => {
  for (const bad of ["{broken", '{"day":"2026-11-28","spendUnits":-1}', '{"day":"2026-11-31","spendUnits":0}', null]) {
    const file = await spendFile(t);
    if (bad === null) await fs.mkdir(file);
    else await fs.writeFile(file, bad);
    const ledger = createSupervisorSpendLedger({ file, capUsd: 5, now: () => LATE });
    await assert.rejects(ledger(MODEL, () => assert.fail("a call must not run against an invalid ledger")), CAPPED);
    if (bad === null) assert.ok((await fs.stat(file)).isDirectory());
    else assert.equal(await fs.readFile(file, "utf8"), bad);
  }
});

test("queued calls check the ledger only after the preceding call records its actual cost", async (t) => {
  const file = await spendFile(t);
  const realRead = fs.readFile;
  const reads = t.mock.method(fs, "readFile", (...args) => realRead(...args));
  const ledger = createSupervisorSpendLedger({ file, capUsd: 1.5, now: () => LATE });
  const { promise: entered, resolve: markEntered } = Promise.withResolvers();
  const { promise: held, resolve: release } = Promise.withResolvers();
  const first = ledger(MODEL, async (recordUsage) => {
    markEntered();
    await held;
    recordUsage({ output_tokens: 150_000 });
  });
  await entered;
  const second = ledger(MODEL, charge(25_000));
  const refused = assert.rejects(second, CAPPED);
  try {
    await new Promise(setImmediate);
    assert.equal(reads.mock.callCount(), 1);
  } finally {
    release();
    await first;
    await refused;
  }
  assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits: 15_000_000 });
});

test("a request cannot send without a writable ledger and an unsettled request survives as a one-dollar charge", async (t) => {
  const file = await spendFile(t);
  const options = { file, capUsd: 1, now: () => LATE };
  const unwritable = createSupervisorSpendLedger({ ...options, file: path.join(file, "missing-parent.json") });
  await assert.rejects(unwritable(MODEL, () => assert.fail("an unrecordable call must not run")), CAPPED);

  const ledger = createSupervisorSpendLedger(options);
  await ledger(MODEL, async (recordUsage) => {
    const restarted = createSupervisorSpendLedger(options);
    await assert.rejects(restarted(MODEL, () => assert.fail("a restart must retain the unsettled charge")), CAPPED);
    recordUsage({ output_tokens: 10_000 });
  });
  assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits: 1_000_000 });
});

for (const [status, body] of [[400, "null"], [429, '{"error":{"message":"Synthetic rate limit"}}'], [529, "Synthetic overload"]]) {
  test(`an HTTP ${status} without usage costs $0 and the next call can run`, async (t) => {
    const file = await spendFile(t);
    const ledger = createSupervisorSpendLedger({ file, capUsd: 1, now: () => LATE });
    const provider = new AnthropicProvider({ model: MODEL, apiKey: "synthetic", requestBudget: ledger });
    const responses = [
      new Response(body, { status }),
      Response.json({ content: [{ type: "text", text: "Synthetic reply." }], usage: { output_tokens: 25_000 } })
    ];
    const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift());
    const request = { system: "Synthetic rules.", user: "Synthetic question?" };

    await assert.rejects(provider.generate(request), { message: `Anthropic returned HTTP ${status}.` });
    assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits: 0 });
    assert.equal((await provider.generate(request)).text, "Synthetic reply.");
    assert.equal(fetch.mock.callCount(), 2);
    assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits: 2_500_000 });
  });
}

test("a network error before any response keeps the $1 reserve", async (t) => {
  const file = await spendFile(t);
  const ledger = createSupervisorSpendLedger({ file, capUsd: 1, now: () => LATE });
  const provider = new AnthropicProvider({ model: MODEL, apiKey: "synthetic", requestBudget: ledger });
  const cause = new TypeError("Synthetic network failure");
  t.mock.method(globalThis, "fetch", async () => { throw cause; });

  await assert.rejects(provider.generate({ system: "Synthetic rules.", user: "Synthetic question?" }), {
    message: "Anthropic request failed during generation.", cause
  });
  assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits: 10_000_000 });
});

test("an HTTP 200 without usage keeps the $1 reserve", async (t) => {
  const file = await spendFile(t);
  const ledger = createSupervisorSpendLedger({ file, capUsd: 1, now: () => LATE });
  const provider = new AnthropicProvider({ model: MODEL, apiKey: "synthetic", requestBudget: ledger });
  t.mock.method(globalThis, "fetch", async () => Response.json({ content: [{ type: "text", text: "Synthetic reply." }] }));

  assert.equal((await provider.generate({ system: "Synthetic rules.", user: "Synthetic question?" })).text, "Synthetic reply.");
  assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits: 10_000_000 });
});

test("an API timeout or interrupted success costs $1 and a response with usage is priced", async (t) => {
  const file = await spendFile(t);
  const ledger = createSupervisorSpendLedger({ file, capUsd: 5, now: () => LATE });
  const provider = new AnthropicProvider({ model: MODEL, apiKey: "synthetic", requestBudget: ledger });
  const responses = [
    () => Promise.reject(new DOMException("Synthetic timeout", "TimeoutError")),
    () => ({ ok: true, headers: new Headers(), json: async () => { throw new Error("Synthetic response disconnect"); } }),
    () => Response.json({ stop_reason: "refusal", usage: { output_tokens: 25_000 } }),
    () => Response.json({ usage: { output_tokens: 25_000 } }, { status: 400 })
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift()());
  for (const [message, spendUnits] of [[/request failed/u, 10_000_000], [/returned no text/u, 20_000_000], [/refused the request/u, 22_500_000], [/returned HTTP 400/u, 25_000_000]]) {
    await assert.rejects(provider.generate({ system: "Synthetic rules.", user: "Synthetic question?" }), message);
    assert.deepEqual(await read(file), { day: "2026-11-28", spendUnits });
  }
});
