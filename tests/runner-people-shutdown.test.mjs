import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { prepareTrialFolder, serverEnvironment } from "../scripts/runner-trial-start.mjs";
import { readRunnerClients } from "../src/runner-trial/clients.mjs";
import { TRIAL_FOLDER_LOCK_FILE } from "../src/runner-trial/folder-lock.mjs";

const serveEntry = fileURLToPath(new URL("../src/cli/serve.mjs", import.meta.url));
const add = "/v1/runner/people/add";
const warning = "A People change may not have finished and the trial folder's lock may have been left.";
const exists = (file) => fs.access(file).then(() => true, () => false);

async function waitFor(check, description) {
  const stop = performance.now() + 5000;
  while (performance.now() < stop) {
    if (await check()) return;
    await delay(15);
  }
  assert.fail(description);
}

async function startServe(t, { launcher }) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "inner-signal-people-shutdown-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const prepared = await prepareTrialFolder({ home, provider: "codex" });
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const entered = path.join(home, "test-writing");
  const leave = path.join(home, "test-resume");
  const closing = path.join(home, "test-closing");
  const stops = path.join(home, "test-stop-requests");
  const preload = `
    import fs from "node:fs/promises";
    import { appendFileSync, writeFileSync } from "node:fs";
    import http from "node:http";
    import { setTimeout as delay } from "node:timers/promises";
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === ${JSON.stringify(path.join(home, "clients.json"))}) {
        await fs.writeFile(${JSON.stringify(entered)}, "");
        while (!(await fs.access(${JSON.stringify(leave)}).then(() => true, () => false))) await delay(15);
      }
      return rename(from, to);
    };
    const emit = process.emit;
    process.emit = function (event, ...args) {
      const handled = emit.call(this, event, ...args);
      if (["SIGINT", "SIGTERM", "disconnect"].includes(event)) appendFileSync(${JSON.stringify(stops)}, event + "\\n");
      return handled;
    };
    const close = http.Server.prototype.close;
    http.Server.prototype.close = function (...args) {
      writeFileSync(${JSON.stringify(closing)}, "");
      return close.apply(this, args);
    };
  `;
  const env = serverEnvironment({ ...prepared, base: { PATH: process.env.PATH, HOME: home }, provider: "codex",
    port, trialDir: home, launcher });
  const stdio = ["ignore", "pipe", "pipe", ...(launcher ? ["ipc"] : [])];
  const child = spawn(process.execPath, ["--import", "data:text/javascript;base64," + Buffer.from(preload).toString("base64"), serveEntry], { env, stdio });
  const exited = Promise.all([once(child, "exit"), finished(child.stdout), finished(child.stderr)])
    .then(([result]) => result);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  await Promise.race([
    waitFor(() => stdout.includes("IPv4 fallback:"), "serve.mjs did not listen"),
    exited.then(() => assert.fail(stderr))
  ]);
  return { child, exited, home, entered, leave, closing, stops, stderr: () => stderr,
    base: `http://127.0.0.1:${port}`, ipv6: stdout.includes("IPv6 localhost enabled") ? `http://[::1]:${port}` : null };
}

function postRequest(t, base, route, input, { split = false } = {}) {
  const payload = JSON.stringify(input);
  const request = http.request(base + route, { method: "POST", headers: {
    origin: base, "content-type": "application/json", "content-length": Buffer.byteLength(payload), connection: "close",
    ...(split ? { expect: "100-continue" } : {})
  } });
  t.after(() => request.destroy());
  const result = once(request, "response").then(async ([response]) => {
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) };
  }, (error) => error);
  const continued = split ? once(request, "continue") : null;
  if (split) request.write(payload.slice(0, 1));
  else request.end(payload);
  return { request, result, continued, complete: () => request.end(payload.slice(1)) };
}

const addRequest = (t, base, label, options) => postRequest(t, base, add, { label }, options);

for (const launcher of [false, true]) {
  test(`serve.mjs waits for a disconnected People write after ${launcher ? "its launcher channel closes" : "SIGINT and a second signal"}`, { timeout: 24_000 }, async (t) => {
    const s = await startServe(t, { launcher });
    const writing = addRequest(t, s.ipv6 ?? s.base, "Saved during shutdown");
    await waitFor(() => exists(s.entered), "the write did not reach the client list rename");
    const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
    assert.match(await fs.readFile(lock, "utf8"), new RegExp(`^${s.child.pid} `));
    writing.request.destroy();
    assert.equal((await writing.result).code, "ECONNRESET");

    // This request is already connected when shutdown closes the listener, but hasn't started a write.
    const late = addRequest(t, s.base, "Refused during shutdown", { split: true });
    await late.continued;
    if (launcher) s.child.disconnect();
    else assert.equal(s.child.kill("SIGINT"), true);
    await waitFor(() => exists(s.closing), "the real server did not start closing");
    late.complete();
    assert.deepEqual(await late.result, {
      status: 503, body: { error: "The runner is stopping.", code: "RUNNER_CLOSING" }
    });
    if (!launcher) {
      await Promise.race([s.exited.then(() => assert.fail("the first signal cut the write short")), delay(3000)]);
      assert.equal(s.child.kill("SIGTERM"), true);
    }
    await Promise.race([s.exited.then(() => assert.fail("shutdown cut the write short")), delay(150)]);
    assert.equal(await exists(lock), true);
    await fs.writeFile(s.leave, "");
    assert.deepEqual(await s.exited, [0, null], s.stderr());
    assert.equal(await exists(lock), false);
    assert.deepEqual((await readRunnerClients(s.home)).clients.map(({ label }) => label), ["Saved during shutdown"]);
    assert.equal(s.stderr().includes(warning), false);
  });
}

test("serve.mjs exits after a second stop and a ten-second wait if a connected People write never ends", { timeout: 24_000 }, async (t) => {
  const s = await startServe(t, { launcher: false });
  const pending = addRequest(t, s.base, "Stalled write");
  await waitFor(() => exists(s.entered), "the write did not stall");
  assert.equal(s.child.kill("SIGINT"), true);
  await waitFor(() => exists(s.closing), "the real server did not start closing");
  // An early timer started at SIGINT will expire too soon after SIGTERM.
  await delay(2000);
  const start = performance.now();
  assert.equal(s.child.kill("SIGTERM"), true);
  const ended = await Promise.race([s.exited, delay(14_000, null, { ref: false })]);
  assert.deepEqual(ended, [0, null], s.stderr());
  assert.ok(performance.now() - start >= 9800, "the bound started at the second stop");
  assert.equal(s.stderr().split("\n").filter((line) => line === warning).length, 1);
  assert.ok(await exists(path.join(s.home, TRIAL_FOLDER_LOCK_FILE)));
  assert.ok((await pending.result) instanceof Error);
});

test("the first SIGTERM lets an active request finish before starting the People wait", { timeout: 34_000 }, async (t) => {
  const s = await startServe(t, { launcher: false });
  const pending = addRequest(t, s.ipv6 ?? s.base, "Stalled write");
  await waitFor(() => exists(s.entered), "the write did not stall");
  pending.request.destroy();
  assert.equal((await pending.result).code, "ECONNRESET");

  const active = postRequest(t, s.base, "/v1/runner/stop", { confirmed: true }, { split: true });
  await active.continued;
  assert.equal(s.child.kill("SIGTERM"), true);
  await waitFor(() => exists(s.closing), "the server did not start closing");
  await Promise.race([s.exited.then(() => assert.fail("the People timeout cut off an active request")), delay(10_250)]);
  const finishedAt = performance.now();
  active.complete();
  assert.deepEqual(await active.result, {
    status: 409, body: { error: "This runner was started from a terminal: restart or stop it there.", code: "RUNNER_STARTED_FROM_TERMINAL" }
  });
  assert.deepEqual(await Promise.race([s.exited, delay(14_000, null, { ref: false })]), [0, null], s.stderr());
  assert.ok(performance.now() - finishedAt >= 9800, "the People bound started after the active request finished");
  assert.equal(s.stderr().split("\n").filter((line) => line === warning).length, 1);
});

test("two SIGINTs wait for the People write, then end serve.mjs by SIGINT", { timeout: 24_000 }, async (t) => {
  const s = await startServe(t, { launcher: false });
  const pending = addRequest(t, s.base, "Saved before SIGINT");
  await waitFor(() => exists(s.entered), "the write did not stall");
  const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
  pending.request.destroy();
  assert.equal((await pending.result).code, "ECONNRESET");
  assert.equal(s.child.kill("SIGINT"), true);
  await waitFor(() => exists(s.closing), "the server did not start closing");
  assert.equal(s.child.kill("SIGINT"), true);
  await Promise.race([s.exited.then(() => assert.fail("the second SIGINT cut the write short")), delay(150)]);
  assert.equal(await exists(lock), true);
  await fs.writeFile(s.leave, "");
  assert.deepEqual(await s.exited, [null, "SIGINT"], s.stderr());
  assert.equal(await exists(lock), false);
  assert.deepEqual((await readRunnerClients(s.home)).clients.map(({ label }) => label), ["Saved before SIGINT"]);
});

const regression = " (regression check: already right before the second-stop fix)";
for (const [requests, outcome, titleSuffix] of [
  [["SIGINT", "SIGTERM", "SIGINT"], [0, null], ""],
  [["SIGINT", "SIGINT", "SIGTERM"], [null, "SIGINT"], regression],
  [["disconnect", "SIGINT"], [0, null], regression]
]) {
  test(`the second stop determines the exit for ${requests.join(", ")}${titleSuffix}`, { timeout: 24_000 }, async (t) => {
    const s = await startServe(t, { launcher: requests[0] === "disconnect" });
    const pending = addRequest(t, s.base, "Saved before exit");
    await waitFor(() => exists(s.entered), "the write did not stall");
    pending.request.destroy();
    assert.equal((await pending.result).code, "ECONNRESET");
    const delivered = [];
    for (const request of requests) {
      if (request === "disconnect") s.child.disconnect();
      else assert.equal(s.child.kill(request), true);
      delivered.push(request);
      await waitFor(async () => (await fs.readFile(s.stops, "utf8").catch(() => "")) === delivered.join("\n") + "\n",
        `serve.mjs did not handle ${delivered.join(", ")}`);
    }
    assert.equal(s.child.exitCode, null);
    assert.equal(s.child.signalCode, null);
    const lock = path.join(s.home, TRIAL_FOLDER_LOCK_FILE);
    assert.equal(await exists(lock), true);
    await fs.writeFile(s.leave, "");
    assert.deepEqual(await s.exited, outcome, s.stderr());
    assert.equal(await exists(lock), false);
  });
}
