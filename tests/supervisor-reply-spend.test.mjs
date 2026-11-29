import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AnthropicProvider } from "../src/providers/anthropic.mjs";
import { createSupervisorSpendLedger, readSupervisorDailyCap, readSupervisorMonthlyCap } from "../src/supervisor/supervisor-spend.mjs";

const MODEL = "claude-sonnet-5-5";
const DAILY = { code: "SUPERVISOR_DAILY_CAP_REACHED" };
const MONTHLY = { code: "SUPERVISOR_MONTHLY_CAP_REACHED" };
const UNREADABLE = { code: "SUPERVISOR_SPEND_LEDGER_UNREADABLE" };
const ABOVE_HOLD = { code: "SUPERVISOR_SPEND_ABOVE_HOLD" };
const UNAVAILABLE = { code: "SUPERVISOR_REVIEW_UNAVAILABLE" };
const LATE = Date.parse("2026-11-29T23:59:59Z");
const MIDNIGHT = Date.parse("2026-11-30T00:00:00Z");
const NEXT_MONTH = Date.parse("2026-12-01T00:00:00Z");
const read = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const row = (day, spendUnits, monthSpendUnits = spendUnits) => ({ day, spendUnits, month: day.slice(0, 7), monthSpendUnits });
const charge = (output_tokens) => (record) => record({ usage: { input_tokens: 0, output_tokens } });
const invoke = (ledger, limit, request = charge(limit)) => ledger(MODEL, "", limit, request);
const mustNotDispatch = () => assert.fail("a refused call must not dispatch");

async function beforeRelease(result) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      result,
      delay(5_000, undefined, { signal: timer.signal }).then(() => assert.fail("the second call waited for the first to finish"))
    ]);
  } finally {
    timer.abort();
  }
}

async function spendFile(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "supervisor-spend-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, "spend.json");
}

function budget(file, options = {}) {
  return createSupervisorSpendLedger({ file, dailyCapUsd: 5, monthlyCapUsd: 150, now: () => LATE, ...options }).requestBudget;
}

for (const [period, readCap, setting, fallback, max] of [
  ["daily", readSupervisorDailyCap, "INNER_SIGNAL_SUPERVISOR_DAILY_CAP_USD", 5, 50],
  ["monthly", readSupervisorMonthlyCap, "INNER_SIGNAL_SUPERVISOR_MONTHLY_CAP_USD", 150, 190]
]) {
  test(`the ${period} cap defaults to ${fallback} and accepts only numbers from zero through ${max}`, () => {
    assert.equal(readCap({}), fallback);
    for (const [raw, expected] of [["0", 0], ["0.125", 0.125], [String(max), max], ["5e-2", 0.05]]) {
      assert.equal(readCap({ [setting]: raw }), expected);
    }
    for (const raw of ["", " ", "-0.01", String(max + 0.01), "Infinity", "0x10", "5 USD", "synthetic-secret"]) {
      assert.throws(() => readCap({ [setting]: raw }), { message: `${setting} must be a number from 0 to ${max}.` });
    }
  });
}

test("a hold prices the actual UTF-8 request body and max_tokens and must fit the daily balance before dispatch", async (t) => {
  const file = await spendFile(t);
  const request = { system: "Synthetic rules.", user: "Synthetic question 🧪" };
  const body = '{"model":"claude-sonnet-5-5","max_tokens":120000,"system":"Synthetic rules.","messages":[{"role":"user","content":"Synthetic question 🧪"}]}';
  const hold = Buffer.byteLength(body) * 40 + 120_000 * 100;
  const fetch = t.mock.method(globalThis, "fetch", async (_, options) => {
    assert.equal(options.body, body);
    assert.deepEqual(await read(file), row("2026-11-29", hold));
    return Response.json({ content: [{ type: "text", text: "Synthetic reply." }], usage: { input_tokens: 50, output_tokens: 400 } });
  });
  const makeProvider = (dailyCapUsd) => new AnthropicProvider({ model: MODEL, maxOutputTokens: 120_000, requestBudget: budget(file, { dailyCapUsd }) });

  await assert.rejects(makeProvider((hold - 1) / 10_000_000).generate(request), DAILY);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
  assert.equal((await makeProvider(hold / 10_000_000).generate(request)).text, "Synthetic reply.");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await read(file), row("2026-11-29", 41_000));
});

test("the daily balance resets at UTC midnight and the monthly balance survives UTC days and restart", async (t) => {
  const file = await spendFile(t);
  let time = LATE;
  const options = { dailyCapUsd: 0.5, monthlyCapUsd: 0.65, now: () => time };
  await invoke(budget(file, options), 50_000);
  const restarted = budget(file, options);
  await assert.rejects(invoke(restarted, 1, mustNotDispatch), DAILY);
  time = MIDNIGHT;
  await assert.rejects(invoke(restarted, 15_001, mustNotDispatch), MONTHLY);
  await invoke(restarted, 15_000);
  assert.deepEqual(await read(file), row("2026-11-30", 1_500_000, 6_500_000));
  await assert.rejects(invoke(budget(file, options), 1, mustNotDispatch), MONTHLY);
  time = NEXT_MONTH;
  await invoke(restarted, 50_000);
  assert.deepEqual(await read(file), row("2026-12-01", 5_000_000));
});

test("a daily-only ledger carries its recorded day into the monthly balance", async (t) => {
  const file = await spendFile(t);
  await fs.writeFile(file, JSON.stringify({ day: "2026-11-29", spendUnits: 4_000_000 }));
  const ledger = budget(file, { monthlyCapUsd: 0.5, now: () => MIDNIGHT });
  await assert.rejects(invoke(ledger, 10_001, mustNotDispatch), MONTHLY);
  await invoke(ledger, 10_000);
  assert.deepEqual(await read(file), row("2026-11-30", 1_000_000, 5_000_000));
});

test("the ledger rebases an undispatched hold if the date changes during the write", async (t) => {
  const file = await spendFile(t);
  let time = NEXT_MONTH - 1;
  const ledger = budget(file, { now: () => time });
  await invoke(ledger, 10_000);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (...args) => {
    await rename(...args);
    time = NEXT_MONTH;
  });
  await invoke(ledger, 25_000, async (record) => {
    assert.deepEqual(await read(file), row("2026-12-01", 2_500_000), "the hold is on disk for the dispatch month");
    charge(5_000)(record);
  });
  assert.deepEqual(await read(file), row("2026-12-01", 500_000));
});

test("a hold moved at midnight in the same month is counted once", async (t) => {
  const file = await spendFile(t);
  let time = LATE;
  const ledger = budget(file, { monthlyCapUsd: 0.2, now: () => time });
  await invoke(ledger, 10_000);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (...args) => {
    await rename(...args);
    time = MIDNIGHT;
  });
  await invoke(ledger, 10_000);
  assert.deepEqual(await read(file), row("2026-11-30", 1_000_000, 2_000_000));
});

test("the hold is fsynced before rename and the renamed entry is fsynced before dispatch", async (t) => {
  const file = await spendFile(t);
  const ledger = budget(file);
  await invoke(ledger, 25_000);
  const previous = await fs.open(file, "r");
  t.after(() => previous.close());
  const events = [];
  const open = fs.open;
  t.mock.method(fs, "open", async (filename, ...args) => {
    const handle = await open(filename, ...args);
    const sync = handle.sync.bind(handle);
    t.mock.method(handle, "sync", async () => {
      const dir = filename === path.dirname(file);
      assert.deepEqual(await read(dir ? file : filename), row("2026-11-29", 5_000_000));
      await sync();
      events.push(dir ? "directory fsynced" : "file fsynced");
    });
    return handle;
  });
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (...args) => {
    await rename(...args);
    events.push("renamed");
  });
  await invoke(ledger, 25_000, (record) => {
    assert.deepEqual(events, ["file fsynced", "renamed", "directory fsynced"]);
    charge(25_000)(record);
  });
  assert.deepEqual(JSON.parse(await previous.readFile("utf8")), row("2026-11-29", 2_500_000));
  assert.deepEqual(await read(file), row("2026-11-29", 5_000_000));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.notEqual((await previous.stat()).ino, (await fs.stat(file)).ino);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ["spend.json"]);
});

test("an unreadable, corrupt or invalid ledger refuses a call without replacing the file", async (t) => {
  for (const bad of ["{broken", '{"day":"2026-11-29","spendUnits":-1}', '{"day":"2026-11-31","spendUnits":0}',
    JSON.stringify(row("2026-11-29", 1, 0)), ...[
      {}, [null], [{ day: "2026-11-29", units: 100 }], [{ day: "2026-11-31", units: 100 }],
      [{ day: "2026-11-28", units: -1 }], [{ day: "2026-11-28", units: "100" }]
    ].map((earlierHolds) => JSON.stringify({ ...row("2026-11-29", 0), earlierHolds })), null]) {
    const file = await spendFile(t);
    if (bad === null) await fs.mkdir(file);
    else await fs.writeFile(file, bad);
    await assert.rejects(invoke(budget(file), 1, mustNotDispatch), UNREADABLE);
    if (bad === null) assert.ok((await fs.stat(file)).isDirectory());
    else assert.equal(await fs.readFile(file, "utf8"), bad);
  }
});

test("a valid date in the future refuses a call without overwriting the ledger", async (t) => {
  const file = await spendFile(t);
  const future = row("2026-11-30", 100);
  await fs.writeFile(file, JSON.stringify(future));
  await assert.rejects(invoke(budget(file), 1, mustNotDispatch), UNREADABLE);
  assert.deepEqual(await read(file), future);
});

test("deleting or lowering the file cannot reduce this process's current day or month spend", async (t) => {
  const file = await spendFile(t);
  let time = LATE;
  const ledger = budget(file, { dailyCapUsd: 0.5, monthlyCapUsd: 0.6, now: () => time });
  await invoke(ledger, 50_000, charge(49_999));
  await fs.unlink(file);
  await assert.rejects(invoke(ledger, 2, mustNotDispatch), DAILY);
  await fs.writeFile(file, JSON.stringify(row("2026-11-29", 0)));
  await invoke(ledger, 1);
  await fs.writeFile(file, JSON.stringify(row("2026-11-29", 100)));
  time = MIDNIGHT;
  await assert.rejects(invoke(ledger, 10_001, mustNotDispatch), MONTHLY);
  await invoke(ledger, 10_000);
  assert.deepEqual(await read(file), row("2026-11-30", 1_000_000, 6_000_000));
});

test("shutdown waits for both overlapping calls to settle in either order", async (t) => {
  for (const firstToSettle of [0, 1]) {
    const file = await spendFile(t);
    const ledger = createSupervisorSpendLedger({ file, dailyCapUsd: 1.5, monthlyCapUsd: 150, now: () => LATE });
    const entered = [Promise.withResolvers(), Promise.withResolvers()];
    const held = [Promise.withResolvers(), Promise.withResolvers()];
    const requests = [100_000, 50_000].map((limit, index) => invoke(ledger.requestBudget, limit, async (record) => {
      entered[index].resolve();
      await held[index].promise;
      charge(limit / 2)(record);
    }));
    try {
      await beforeRelease(Promise.all(entered.map(({ promise }) => promise)));
      assert.deepEqual(await read(file), row("2026-11-29", 15_000_000));
      let closed = false;
      const closing = ledger.close().then(() => { closed = true; });
      held[firstToSettle].resolve();
      await requests[firstToSettle];
      await new Promise(setImmediate);
      assert.equal(closed, false, "shutdown still waits for the other request's settlement");
      assert.deepEqual(await read(file), row("2026-11-29", firstToSettle === 0 ? 10_000_000 : 12_500_000));
      held[1 - firstToSettle].resolve();
      await Promise.all([...requests, closing]);
      assert.deepEqual(await read(file), row("2026-11-29", 7_500_000));
    } finally {
      for (const gate of held) gate.resolve();
      await Promise.allSettled(requests);
      await ledger.close();
    }
  }
});

for (const [period, limit, options, finishDate, expectedMonth] of [
  ["daily", DAILY, { dailyCapUsd: 1 }, MIDNIGHT, 6_000_000],
  ["monthly", MONTHLY, { monthlyCapUsd: 1 }, NEXT_MONTH, 2_000_000]
]) {
  test(`concurrent holds cannot jointly exceed the ${period} cap, even over UTC rollover`, async (t) => {
    const file = await spendFile(t);
    let time = LATE;
    const ledger = budget(file, { ...options, now: () => time });
    const { promise: entered, resolve: markEntered } = Promise.withResolvers();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const first = invoke(ledger, 60_000, async (record) => {
      markEntered();
      await held;
      charge(40_000)(record);
    });
    try {
      await beforeRelease(assert.rejects(invoke(ledger, 60_000, mustNotDispatch), limit));
      await entered;
      time = finishDate;
      await beforeRelease(assert.rejects(invoke(ledger, 60_000, mustNotDispatch), limit));
      const day = new Date(time).toISOString().slice(0, 10);
      await beforeRelease(invoke(ledger, 40_000, async (record) => {
        const monthly = finishDate === MIDNIGHT ? 10_000_000 : 4_000_000;
        assert.deepEqual(await read(file), {
          ...row(day, 4_000_000, monthly),
          earlierHolds: [{ day: "2026-11-29", units: 6_000_000 }]
        });
        charge(20_000)(record);
      }));
      release();
      await first;
      assert.deepEqual(await read(file), row(day, 2_000_000, expectedMonth));
    } finally {
      release();
      await first;
    }
  });

  test(`a rollover hold without a receipt counts toward the ${period} cap after restart and after an uncertain outcome`, async (t) => {
    const file = await spendFile(t);
    let time = finishDate - 1;
    const settings = { file, dailyCapUsd: 5, monthlyCapUsd: 150, ...options, now: () => time };
    const ledger = createSupervisorSpendLedger(settings);
    await ledger.initialize();
    const entered = Promise.withResolvers();
    const held = Promise.withResolvers();
    const first = assert.rejects(invoke(ledger.requestBudget, 60_000, async () => {
      entered.resolve();
      await held.promise;
      throw new Error("synthetic timeout without a receipt");
    }), /synthetic timeout/u);
    try {
      await beforeRelease(entered.promise);
      const dispatchDay = new Date(time).toISOString().slice(0, 10);
      time = finishDate;
      await beforeRelease(invoke(ledger.requestBudget, 40_000));
      const day = new Date(time).toISOString().slice(0, 10);
      const full = {
        ...row(day, 4_000_000, finishDate === MIDNIGHT ? 10_000_000 : 4_000_000),
        earlierHolds: [{ day: dispatchDay, units: 6_000_000 }]
      };
      assert.deepEqual(await read(file), full);

      // A fresh ledger has only the file available while the first call still lacks a receipt.
      const restarted = createSupervisorSpendLedger(settings);
      await restarted.initialize();
      await assert.rejects(invoke(restarted.requestBudget, 1, mustNotDispatch), limit);
      await restarted.close();

      held.resolve();
      await first;
      assert.deepEqual(await read(file), full);
      await assert.rejects(invoke(ledger.requestBudget, 1, mustNotDispatch), limit);
    } finally {
      held.resolve();
      await first;
      await ledger.close();
    }
  });
}

test("a request cannot dispatch without a writable ledger and a restart retains an unsettled hold", async (t) => {
  const file = await spendFile(t);
  const options = { dailyCapUsd: 1 };
  await assert.rejects(invoke(budget(path.join(file, "missing-parent.json"), options), 1, mustNotDispatch), UNREADABLE);

  await invoke(budget(file, options), 100_000, async () => {
    await assert.rejects(invoke(budget(file, options), 1, mustNotDispatch), DAILY);
  });
  assert.deepEqual(await read(file), row("2026-11-29", 10_000_000));
});

test("a failed settlement write keeps the hold and blocks a same-day call that would still fit", async (t) => {
  const file = await spendFile(t);
  let time = LATE;
  const ledger = budget(file, { now: () => time });
  const rename = fs.rename;
  let renames = 0;
  t.mock.method(fs, "rename", async (...args) => {
    if (++renames === 2) throw new Error("synthetic settlement write failure");
    return rename(...args);
  });
  await assert.rejects(invoke(ledger, 25_000, charge(1)), UNREADABLE);
  assert.deepEqual(await read(file), row("2026-11-29", 2_500_000));
  await assert.rejects(invoke(ledger, 1, mustNotDispatch), UNREADABLE);
  time = MIDNIGHT;
  await invoke(ledger, 1);
  assert.deepEqual(await read(file), row("2026-11-30", 100, 2_500_100));
});

test("shutdown reverses an undispatched hold and refuses queued and later reservations", async (t) => {
  const file = await spendFile(t);
  const ledger = createSupervisorSpendLedger({ file, dailyCapUsd: 5, monthlyCapUsd: 150, now: () => LATE });
  const holdWriting = Promise.withResolvers();
  const finishHold = Promise.withResolvers();
  const rename = fs.rename;
  let renames = 0;
  t.mock.method(fs, "rename", async (...args) => {
    if (++renames === 1) {
      holdWriting.resolve();
      await finishHold.promise;
    }
    return rename(...args);
  });
  const first = assert.rejects(invoke(ledger.requestBudget, 1, mustNotDispatch), UNAVAILABLE);
  await holdWriting.promise;
  const queued = assert.rejects(invoke(ledger.requestBudget, 1, mustNotDispatch), UNAVAILABLE);
  const closing = ledger.close();
  const late = assert.rejects(invoke(ledger.requestBudget, 1, mustNotDispatch), UNAVAILABLE);
  finishHold.resolve();
  await Promise.all([first, queued, closing, late]);
  assert.equal(renames, 2, "only the first hold and its reversal were written");
  assert.deepEqual(await read(file), row("2026-11-29", 0));
});

test("a failed above-hold settlement keeps the process blocked on the next UTC day of the same month", async (t) => {
  const file = await spendFile(t);
  let time = LATE;
  const ledger = budget(file, { now: () => time });
  const rename = fs.rename;
  let renames = 0;
  t.mock.method(fs, "rename", async (...args) => {
    if (++renames === 2) throw new Error("synthetic settlement write failure");
    return rename(...args);
  });
  await assert.rejects(invoke(ledger, 1, charge(2)), ABOVE_HOLD);
  assert.deepEqual(await read(file), row("2026-11-29", 100));
  time = MIDNIGHT;
  await assert.rejects(invoke(ledger, 1, mustNotDispatch), ABOVE_HOLD);
  assert.equal(renames, 2, "no reservation was attempted on the next UTC day");
});

test("settlement charges an above-hold receipt and blocks the rest of its UTC month in this process", async (t) => {
  const file = await spendFile(t);
  let time = LATE;
  const options = { now: () => time };
  const ledger = budget(file, options);
  const writing = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  const rename = fs.rename;
  let renames = 0;
  t.mock.method(fs, "rename", async (...args) => {
    if (++renames === 2) {
      writing.resolve();
      await finishWrite.promise;
    }
    return rename(...args);
  });
  const { promise: entered, resolve: markEntered } = Promise.withResolvers();
  const { promise: held, resolve: release } = Promise.withResolvers();
  const first = invoke(ledger, 1, async (record) => {
    markEntered();
    await held;
    charge(2)(record);
  });
  await entered;
  const firstRefusal = assert.rejects(first, ABOVE_HOLD);
  const secondRefusal = assert.rejects(invoke(ledger, 1, mustNotDispatch), ABOVE_HOLD);
  try {
    await beforeRelease(writing.promise);
    release();
    // The first receipt arrives while the second hold is still being written.
    await new Promise(setImmediate);
  } finally {
    release();
    finishWrite.resolve();
    await Promise.all([firstRefusal, secondRefusal]);
  }
  await assert.rejects(invoke(ledger, 1, mustNotDispatch), ABOVE_HOLD);
  assert.deepEqual(await read(file), row("2026-11-29", 200));

  time = MIDNIGHT;
  await assert.rejects(invoke(ledger, 1, mustNotDispatch), ABOVE_HOLD);
  await invoke(budget(file, options), 1);
  assert.deepEqual(await read(file), row("2026-11-30", 100, 300));

  time = NEXT_MONTH;
  await invoke(ledger, 1);
  assert.deepEqual(await read(file), row("2026-12-01", 100));
});

const ERRORS = [
  [400, "invalid_request_error"], [401, "authentication_error"], [403, "permission_error"], [404, "not_found_error"],
  [413, "request_too_large"], [429, "rate_limit_error"], [529, "overloaded_error"]
];
const REQUEST = { system: "Synthetic rules.", user: "Synthetic question?" };
const ERROR = { type: "error", error: { type: "overloaded_error" } };

function stubResponse(t, file, response, { timeoutMs } = {}) {
  const provider = new AnthropicProvider({ model: MODEL, apiKey: "synthetic", timeoutMs, requestBudget: budget(file) });
  let hold;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { body } = options;
    hold = Buffer.byteLength(body) * 40 + JSON.parse(body).max_tokens * 100;
    assert.deepEqual(await read(file), row("2026-11-29", hold));
    return response(url, options);
  });
  return { generate: () => provider.generate(REQUEST), hold: () => hold };
}

for (const [status, type] of ERRORS) {
  test(`a whole Anthropic HTTP ${status} error settles at $0`, async (t) => {
    const file = await spendFile(t);
    const stub = stubResponse(t, file, () => Response.json({ type: "error", error: { type } }, { status }));
    await assert.rejects(stub.generate(), { message: `Anthropic returned HTTP ${status}.` });
    assert.deepEqual(await read(file), row("2026-11-29", 0));
  });
}

for (const [name, response, message] of [
  ["a different HTTP status with an Anthropic error type", () => Response.json(ERROR, { status: 500 }), /HTTP 500/u],
  ["an allowed status with an unknown error type", () => Response.json({ type: "error", error: { type: "synthetic_gateway_error" } }, { status: 529 }), /HTTP 529/u],
  ["HTTP 429 with a mismatched timeout error type", () => Response.json({ type: "error", error: { type: "timeout_error" } }, { status: 429 }), /HTTP 429/u],
  ["HTTP 429 with the matching error type but no error envelope", () => Response.json({ error: { type: "rate_limit_error" } }, { status: 429 }), /HTTP 429/u],
  ["an allowed status with unparseable JSON", () => new Response("truncated {", { status: 529 }), /HTTP 529/u],
  ["an allowed status with an unreadable body", () => ({ status: 529, headers: new Headers(), ok: false, json: async () => { throw new Error("synthetic disconnect"); } }), /HTTP 529/u],
  ["no response", async () => { throw new TypeError("synthetic network failure"); }, /request failed/u],
  ["an abort", async () => { throw new DOMException("synthetic abort", "AbortError"); }, /request failed/u],
  ["a success without usage", () => Response.json({ content: [{ type: "text", text: "Synthetic reply." }] }), null],
  ["a success with only output usage", () => Response.json({ content: [{ type: "text", text: "Synthetic reply." }], usage: { output_tokens: 0 } }), null]
]) {
  test(`${name} keeps the full hold`, async (t) => {
    const file = await spendFile(t);
    const stub = stubResponse(t, file, response);
    if (message) await assert.rejects(stub.generate(), message);
    else assert.equal((await stub.generate()).text, "Synthetic reply.");
    assert.deepEqual(await read(file), row("2026-11-29", stub.hold()));
  });
}

test("the Anthropic request deadline aborts fetch and keeps the full hold", async (t) => {
  const file = await spendFile(t);
  let requestSignal;
  const stub = stubResponse(t, file, async (_, { signal }) => {
    requestSignal = signal;
    await delay(500, undefined, { signal });
    assert.fail("the request deadline should abort fetch");
  }, { timeoutMs: 25 });
  await assert.rejects(stub.generate(), (error) => {
    assert.equal(error.message, "Anthropic request failed during generation.");
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(requestSignal.reason?.name, "TimeoutError");
  assert.deepEqual(await read(file), row("2026-11-29", stub.hold()));
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

for (const status of [307, 308]) {
  test(`Anthropic HTTP ${status} keeps the hold and never sends the key to the redirect destination`, async (t) => {
    const file = await spendFile(t);
    const targetKeys = [];
    const target = await listen(t, (request, response) => {
      targetKeys.push(request.headers["x-api-key"]);
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ content: [{ type: "text", text: "Synthetic reply." }], usage: { input_tokens: 0, output_tokens: 0 } }));
    });
    const originRequests = [];
    const origin = await listen(t, (request, response) => {
      originRequests.push({ method: request.method, key: request.headers["x-api-key"] });
      request.resume();
      response.writeHead(status, { location: `${target}/redirect-target` });
      response.end();
    });
    const realFetch = globalThis.fetch;
    const stub = stubResponse(t, file, (url, options) => {
      assert.equal(url, "https://api.anthropic.com/v1/messages");
      return realFetch(`${origin}/v1/messages`, options);
    });
    try {
      await assert.rejects(stub.generate(), { message: "Anthropic request failed during generation." });
    } finally {
      assert.deepEqual(targetKeys, [], "no request or API key reached the other origin");
    }
    assert.deepEqual(originRequests, [{ method: "POST", key: "synthetic" }]);
    assert.deepEqual(await read(file), row("2026-11-29", stub.hold()));
  });
}

test("a call finishing after month rollover settles against its UTC dispatch date", async (t) => {
  const file = await spendFile(t);
  let time = NEXT_MONTH - 1;
  const ledger = budget(file, { now: () => time });
  await invoke(ledger, 10_000, (record) => {
    time = NEXT_MONTH;
    charge(5_000)(record);
  });
  assert.deepEqual(await read(file), row("2026-11-30", 500_000));
  await invoke(ledger, 2_000);
  assert.deepEqual(await read(file), row("2026-12-01", 200_000));
});
