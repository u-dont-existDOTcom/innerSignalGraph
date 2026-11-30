import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { addClient, prepareTrialFolder, serverEnvironment, setJournalConsent } from "../scripts/runner-trial-start.mjs";
import { loadConfig } from "../src/core/config.mjs";
import { createSubprocessRegistry } from "../src/core/subprocess.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { consentRevision, journalConsentCurrent, readRunnerClients, runnerClientsPath } from "../src/runner-trial/clients.mjs";
import { acquireTrialFolderLock, TRIAL_FOLDER_LOCK_FILE } from "../src/runner-trial/folder-lock.mjs";
import { createRunnerJournalSteps } from "../src/runner-trial/journal-steps.mjs";
import { createRunnerEventHub } from "../src/runner-trial/trial-controller.mjs";
import { createRunnerWorkGate } from "../src/runner-trial/work-gate.mjs";
import { listenInnerSignalLoopback } from "../src/server/listen-loopback.mjs";

const CASE_A = "case-11111111-1111-4111-8111-111111111111";
const CASE_B = "case-22222222-2222-4222-8222-222222222222";

async function trialFolder(t) {
  const trialDir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-journal-lifecycle-"));
  t.after(() => fs.rm(trialDir, { recursive: true, force: true }));
  return trialDir;
}

async function peopleListener(t) {
  const trialDir = await trialFolder(t);
  const { caseId } = await prepareTrialFolder({ home: trialDir, provider: "codex" });
  await addClient({ home: trialDir, label: "Invented client" });
  const steps = createRunnerJournalSteps({ trialDir, ownCaseId: caseId, inCaseQueue: (_caseId, operation) => operation(), lockWaitMs: 30 });
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: true,
    runnerTrialCaseId: caseId, runnerTrialDir: trialDir });
  const listener = await listenInnerSignalLoopback({ config, providers: createProviders(config), port: 0, runnerTrialEvents: createRunnerEventHub(),
    privateTherapyController: { journalSteps: steps, workGate: createRunnerWorkGate(), authorizeTurn() {}, reconcile() {}, deleteCase() {}, shutdown: steps.shutdown } });
  t.after(() => listener.close());
  const get = (route) => fetch(listener.ipv4Url + route, { headers: { origin: listener.ipv4Url } });
  return { trialDir, steps, listener, get };
}

test("the conversation-list route catches a lock refusal or invalid list and keeps the server running", { timeout: 10_000 }, async (t) => {
  const { trialDir, get } = await peopleListener(t);
  const lock = await acquireTrialFolderLock(trialDir);
  try {
    const response = await get("/v1/runner/clients");
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "RUNNER_FOLDER_BUSY");
  } finally { await lock.release(); }

  const lockPath = path.join(trialDir, TRIAL_FOLDER_LOCK_FILE);
  await fs.writeFile(lockPath, "999999999 invented-token\n", { mode: 0o600 });
  try {
    const response = await get("/v1/runner/clients");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: "RUNNER_FOLDER_LOCK_LEFT", error: "The trial-folder lock was left behind." });
  } finally { await fs.unlink(lockPath); }

  const list = runnerClientsPath(trialDir);
  const saved = await fs.readFile(list);
  await fs.writeFile(list, "invented invalid list");
  try {
    const response = await get("/v1/runner/clients");
    assert.equal(response.status, 500);
    assert.equal((await response.json()).code, "RUNNER_CLIENTS_INVALID");
  } finally { await fs.writeFile(list, saved); }

  const response = await get("/v1/runner/clients");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).clientsAwaitingRestart, 1);
});

for (const route of ["/v1/runner/people", "/v1/runner/clients"]) {
  test(`listener shutdown waits through folder-lock release for GET ${route}`, { timeout: 10_000 }, async (t) => {
    const { trialDir, listener, steps, get } = await peopleListener(t);
    const lock = path.join(trialDir, TRIAL_FOLDER_LOCK_FILE);
    const { promise: releasing, resolve: releaseStarted } = Promise.withResolvers();
    const { promise: mayRelease, resolve: release } = Promise.withResolvers();
    const rm = fs.rm.bind(fs);
    t.mock.method(fs, "rm", async (file, ...options) => {
      if (file === lock) { releaseStarted(); await mayRelease; }
      return rm(file, ...options);
    });
    const request = get(route);
    void request.catch(() => {});
    await Promise.race([releasing, request.then(async (response) => {
      // The conversation-list can publish its response before the lock is released.
      if (route === "/v1/runner/clients" && response.ok) return releasing;
      assert.fail("the route never took the folder lock");
    })]);
    const closed = listener.close();
    void closed.catch(() => {});
    let drained = false;
    void steps.shutdown().then(() => { drained = true; });
    try {
      await setImmediate();
      assert.equal(drained, false, "the folder lock is still being released");
    } finally { release(); }
    const response = await request;
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    await closed;
    await assert.rejects(fs.access(lock), { code: "ENOENT" });
  });
}

test("the CLI exits nonzero after a finished People write fails to release its lock", { timeout: 15_000 }, async (t) => {
  const trialDir = await trialFolder(t);
  const prepared = await prepareTrialFolder({ home: trialDir, provider: "codex" });
  const free = net.createServer();
  free.listen(0, "127.0.0.1");
  await once(free, "listening");
  const { port } = free.address();
  await new Promise((resolve) => free.close(resolve));
  const lock = path.join(trialDir, TRIAL_FOLDER_LOCK_FILE);
  const inject = `
    import fs from "node:fs/promises";
    const rm = fs.rm.bind(fs);
    fs.rm = async (file, ...options) => {
      if (file === ${JSON.stringify(lock)}) throw Object.assign(new Error("Invented failed lock release"), { code: "EACCES" });
      return rm(file, ...options);
    };
  `;
  const child = spawn(process.execPath, ["--import", "data:text/javascript;base64," + Buffer.from(inject).toString("base64"),
    fileURLToPath(new URL("../src/cli/serve.mjs", import.meta.url))], {
    env: serverEnvironment({ ...prepared, trialDir, provider: "codex", port }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const exited = once(child, "close");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const { promise: ready, resolve: serverReady } = Promise.withResolvers();
  let stderr = "", stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("Inner Signal runtime listening")) serverReady();
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  await Promise.race([ready, exited.then(([code]) => assert.fail(`runner exited ${code} before listening: ${stderr}`))]);
  const base = `http://127.0.0.1:${port}`;
  const response = await fetch(base + "/v1/runner/people/add", {
    method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ label: "Invented client" })
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "RUNNER_FOLDER_LOCK_LEFT");
  assert.equal((await readRunnerClients(trialDir)).clients[0].label, "Invented client");
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [2, null], stderr);
  assert.match(stderr, /The trial-folder lock was left behind/u);
  await fs.access(lock);
});

test("a failed Delete drain leaves only that case fenced until Delete can retry", async (t) => {
  const trialDir = await trialFolder(t);
  let failDrain = true;
  const registry = createSubprocessRegistry();
  const steps = createRunnerJournalSteps({ trialDir, inCaseQueue: (_caseId, operation) => operation(), subprocesses: {
    ...registry,
    async drain(scope) {
      if (failDrain) throw Object.assign(new Error("Invented process group still running"), { code: "SUBPROCESS_GROUP_STILL_RUNNING" });
      return registry.drain(scope);
    }
  } });
  const old = steps.admit(CASE_A);
  await assert.rejects(steps.stopForDeletion(CASE_A), { code: "SUBPROCESS_GROUP_STILL_RUNNING" });
  assert.equal(steps.deleting(CASE_A), true);
  assert.throws(() => steps.admit(CASE_A), { code: "RUNNER_JOURNAL_CASE_DELETING" });
  assert.throws(() => steps.check(old), { code: "RUNNER_JOURNAL_CASE_DELETED" });
  assert.doesNotThrow(() => steps.admit(CASE_B));

  failDrain = false;
  const release = await steps.stopForDeletion(CASE_A);
  assert.equal(steps.deleting(CASE_A), true);
  release();
  assert.equal(steps.deleting(CASE_A), false);
  assert.doesNotThrow(() => steps.check(steps.admit(CASE_A)));
  assert.throws(() => steps.check(old), { code: "RUNNER_JOURNAL_CASE_DELETED" });
});

for (const action of ["add", "confirm", "withdraw"]) {
  test(`listener shutdown lets the People ${action} finish and releases the folder lock`, { timeout: 10_000 }, async (t) => {
    const trialDir = await trialFolder(t);
    const prepared = await prepareTrialFolder({ home: trialDir, provider: "codex" });
    if (action !== "add") await addClient({ home: trialDir, label: "Invented client" });
    if (action === "withdraw") await setJournalConsent({ home: trialDir, number: 1, action: "confirm" });
    const before = (await readRunnerClients(trialDir)).clients[0];
    const workGate = createRunnerWorkGate();
    const steps = createRunnerJournalSteps({ trialDir, ownCaseId: prepared.caseId,
      grantedCaseIds: before ? [before.case_id] : [], inCaseQueue: (_caseId, operation) => operation(),
      isClosing: () => workGate.state() !== "open" });
    const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false,
      runnerTrialEnabled: true, runnerTrialCaseId: prepared.caseId, runnerTrialDir: trialDir });
    const listener = await listenInnerSignalLoopback({ config, providers: createProviders(config),
      privateTherapyController: { journalSteps: steps, workGate, authorizeTurn() {}, shutdown: steps.shutdown },
      runnerTrialEvents: createRunnerEventHub(), port: 0,
      ...(action === "withdraw" ? { runnerLauncher: { ask: async () => {} } } : {}) });
    const { promise: atWrite, resolve: writing } = Promise.withResolvers();
    const { promise: canContinue, resolve: continueWrite } = Promise.withResolvers();
    t.after(async () => { continueWrite(); await listener.close(); });
    const rename = fs.rename.bind(fs);
    t.mock.method(fs, "rename", async (from, to) => {
      if (to === runnerClientsPath(trialDir)) {
        writing();
        await canContinue;
      }
      return rename(from, to);
    });
    const post = (route, body) => fetch(listener.ipv4Url + route, {
      method: "POST", headers: { "content-type": "application/json", origin: listener.ipv4Url }, body: JSON.stringify(body)
    });
    if (action === "withdraw") {
      const accepted = await post("/v1/runner/restart", { confirmed: true });
      assert.equal(accepted.status, 202);
      await accepted.arrayBuffer();
    }
    const request = action === "add" ? post("/v1/runner/people/add", { label: "Invented client" })
      : post("/v1/runner/consent", { caseId: before.case_id, action, parts: ["journal"], words: 2, revision: consentRevision(before) });
    void request.catch(() => {});
    await Promise.race([atWrite, request.then(() => assert.fail("the People write did not start"))]);
    const lock = path.join(trialDir, TRIAL_FOLDER_LOCK_FILE);
    assert.ok((await fs.stat(lock)).isFile());

    const closed = listener.close();
    void closed.catch(() => {});
    let drained = false;
    void steps.shutdown().then(() => { drained = true; });
    try {
      await setImmediate();
      assert.equal(drained, false, "server shutdown is still waiting for the People write");
    } finally {
      continueWrite();
    }
    const response = await request;
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    await closed;
    await assert.rejects(fs.stat(lock), { code: "ENOENT" });
    const after = (await readRunnerClients(trialDir)).clients[0];
    assert.equal(after.label, "Invented client");
    assert.equal(journalConsentCurrent(after), action === "confirm");
  });
}
