import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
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
import { createJournalAccess } from "../src/runner-trial/journal-access.mjs";
import { RUNNER_SHUTDOWN_WAIT_MS } from "../src/runner-trial/journal-work-status.mjs";
import { validateRunnerTrialSettings } from "../src/runner-trial/settings.mjs";
import { createRunnerEventHub, createRunnerTrialController } from "../src/runner-trial/trial-controller.mjs";
import { createRunnerWorkGate } from "../src/runner-trial/work-gate.mjs";
import { listenInnerSignalLoopback } from "../src/server/listen-loopback.mjs";
import { createPrivateCaseAccessService, loadDevelopmentPrivateCaseProviders } from "../src/storage/private-case-access.mjs";
import { privateJournalCorpusDirectory } from "../src/storage/private-journal-corpus.mjs";

const CASE_A = "case-11111111-1111-4111-8111-111111111111";
const CASE_B = "case-22222222-2222-4222-8222-222222222222";

async function trialFolder(t) {
  const trialDir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-journal-lifecycle-"));
  t.after(() => fs.rm(trialDir, { recursive: true, force: true }));
  return trialDir;
}

for (const clientCount of [0, 1]) test(`the owner's case loads, replies and deletes through a stale trial-folder lock with ${clientCount} clients`, { timeout: 10_000 }, async (t) => {
  const trialDir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-owner-crisis-"));
  let credentials, trial, listener;
  t.after(async () => {
    try {
      await listener?.close();
      await trial?.flushLogs();
    } finally {
      credentials?.close();
      await fs.rm(trialDir, { recursive: true, force: true });
    }
  });
  if (clientCount) {
    await prepareTrialFolder({ home: trialDir, provider: "codex" });
    await addClient({ home: trialDir, label: "Invented granted client" });
  }
  const { caseId, token, credentialsPath, clientTokens } = await prepareTrialFolder({ home: trialDir, provider: "codex" });
  credentials = await loadDevelopmentPrivateCaseProviders(credentialsPath);
  const privateCaseSource = createPrivateCaseAccessService({ rootDir: credentials.rootDir, authorizationProvider: credentials.authorizationProvider,
    keyProvider: credentials.keyProvider, allowDevelopmentFileProvider: true });
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: true,
    runnerTrialCaseId: caseId, runnerTrialDir: trialDir, runnerKeptPlanEnabled: true, responseEvidenceEnforced: false });
  const calls = [];
  trial = createRunnerTrialController({ config, privateCaseSource, clientCaseIds: Object.keys(clientTokens),
    settings: validateRunnerTrialSettings({ writerMode: "whole", checkerMode: "whole" }),
    workerFor: (role) => ({ async call() {
      calls.push(role);
      let value;
      if (role === "R1") value = { level: "acted_or_about_to", wish_or_intent: "not_applicable", pain_linked: false,
        danger_to_others: false, in_danger_from_someone: false, asking_about_someone_else: false, may_be_under_18: false, home_unsafe: false,
        reason: "Invented acted reading.", provisional_reply: null };
      else if (role === "R3") value = { compatibility_assessment: null };
      else throw Object.assign(new Error("Invented worker refusal."), { code: "REFUSED" });
      return { value, receipt: { provider: "fake", model: "fake", session_id: `fake-${role}` } };
    } }) });
  const lockPath = path.join(trialDir, TRIAL_FOLDER_LOCK_FILE);
  const staleLock = "999999999 invented-token\n";
  await fs.writeFile(lockPath, staleLock, { mode: 0o600 });
  listener = await listenInnerSignalLoopback({ config, providers: createProviders(config), port: 0, privateAuthContext: { bearerToken: token },
    privateCaseAuthContexts: new Map(Object.entries(clientTokens).map(([id, bearerToken]) => [id, { bearerToken }])),
    privateCaseAccessService: privateCaseSource, privateTherapyController: trial.controller, runnerTrialEvents: trial.events });
  const base = listener.ipv4Url;
  const owner = { caseId, kind: "own", number: null, label: null, journal: null };
  const get = (route) => fetch(base + route, { headers: { origin: base } });
  const post = (route, input, accept = "application/json") => fetch(base + route, { method: "POST",
    headers: { origin: base, accept, "content-type": "application/json" }, body: JSON.stringify({ caseId, ...input }) });
  const ok = async (response) => {
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    assert.equal(Object.hasOwn(payload, "epoch"), false);
    return payload;
  };
  assert.deepEqual(await ok(await get("/v1/runner/clients")), { cases: [owner], clientsAwaitingRestart: 0 });
  assert.deepEqual((await ok(await post("/v1/runner/reconcile", { conversation: "current" }))).turns, []);
  assert.equal(await trial.controller.caseEpoch(caseId), undefined);
  assert.equal(await trial.controller.withCaseEpoch(caseId, "invented stale epoch", () => "worked"), "worked");
  const sendCrisis = async (exchangeId) => {
    const before = calls.length;
    const response = await post("/v1/therapy/respond", { exchangeId, userMessage: "An invented crisis message." }, "application/x-ndjson");
    assert.equal(response.status, 200);
    const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(calls.slice(before).includes("R1"), "the crisis reader ran");
    assert.ok(events.some(({ type, reason }) => type === "emergency_line" && reason === "no_provisional"));
    assert.equal(events.at(-1).type, "final");
    assert.equal(Object.hasOwn(events.at(-1), "epoch"), false);
  };
  await sendCrisis("invented-owner-crisis");
  assert.equal((await ok(await get(`/v1/runner/log?caseId=${caseId}`))).turns[0].crisis_level, "acted_or_about_to");
  await ok(await get(`/v1/runner/turn-details?caseId=${caseId}&turn=1`));
  assert.deepEqual(await ok(await post("/v1/runner/kept-plan/delete", { confirmed: true })), { caseId, keptPlanRemains: false });
  const deleted = await ok(await post("/v1/case/delete", { confirmation: "DELETE", epoch: "invented old epoch" }));
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.caseFileRemoved, true);
  assert.equal(deleted.cleanupLeft, undefined);
  await fs.access(path.join(trialDir, "case-deletion-generations.json")).then(() => assert.fail("the owner created a deletion fence"),
    (error) => assert.equal(error.code, "ENOENT"));
  await sendCrisis("invented-owner-crisis-after-delete");
  assert.equal(await fs.readFile(lockPath, "utf8"), staleLock);
  await fs.unlink(lockPath);
  const restored = await ok(await get("/v1/runner/clients"));
  assert.deepEqual(restored.cases[0], owner);
  assert.equal(restored.cases.length, clientCount + 1);
  if (clientCount) assert.match(restored.cases[1].epoch, /^[A-Za-z0-9_-]{43}$/u);
});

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
  return { trialDir, caseId, steps, listener, get };
}

test("the conversation-list route falls back to the owner on lock refusal and still rejects an invalid list", { timeout: 10_000 }, async (t) => {
  const { trialDir, caseId, get } = await peopleListener(t);
  const fallback = { cases: [{ caseId, kind: "own", number: null, label: null, journal: null }], clientsAwaitingRestart: 0 };
  const lock = await acquireTrialFolderLock(trialDir);
  try {
    const response = await get("/v1/runner/clients");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), fallback);
  } finally { await lock.release(); }

  const lockPath = path.join(trialDir, TRIAL_FOLDER_LOCK_FILE);
  await fs.writeFile(lockPath, "999999999 invented-token\n", { mode: 0o600 });
  try {
    const response = await get("/v1/runner/clients");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), fallback);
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

test("an injected runner controller without journal steps still lists the configured cases and catches lock refusal", { timeout: 10_000 }, async (t) => {
  const trialDir = await trialFolder(t);
  const { caseId } = await prepareTrialFolder({ home: trialDir, provider: "codex" });
  await addClient({ home: trialDir, label: "Invented granted client" });
  await addClient({ home: trialDir, label: "Invented client awaiting restart" });
  const { case_id: clientId } = (await readRunnerClients(trialDir)).clients[0];
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: true,
    runnerTrialCaseId: caseId, runnerTrialDir: trialDir });
  const listener = await listenInnerSignalLoopback({ config, providers: createProviders(config), port: 0, runnerTrialEvents: createRunnerEventHub(),
    privateCaseAuthContexts: new Map([[clientId, {}]]), privateTherapyController: { authorizeTurn() {}, reconcile() {}, deleteCase() {} } });
  t.after(() => listener.close());
  const get = () => fetch(listener.ipv4Url + "/v1/runner/clients", { headers: { origin: listener.ipv4Url } });
  const good = await get();
  assert.equal(good.status, 200);
  const choices = await good.json();
  assert.equal(Object.hasOwn(choices.cases[0], "epoch"), false);
  assert.match(choices.cases[1].epoch, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual({ ...choices, cases: choices.cases.map(({ epoch, ...row }) => row) }, { cases: [
    { caseId, kind: "own", number: null, label: null, journal: null },
    { caseId: clientId, kind: "client", number: 1, label: "Invented granted client", journal: { consent: "none", copied: false, coldTestPassed: false } }
  ], clientsAwaitingRestart: 1 });
  const lock = path.join(trialDir, TRIAL_FOLDER_LOCK_FILE);
  // The successful list is already sent during the lock hold. Wait for its
  // release before creating a separate stale lock.
  const finished = await acquireTrialFolderLock(trialDir, { waitMs: 1_000 });
  await finished.release();
  await fs.writeFile(lock, "999999999 invented-token\n", { mode: 0o600 });
  try {
    const refused = await get();
    assert.equal(refused.status, 200);
    assert.deepEqual(await refused.json(), { cases: [choices.cases[0]], clientsAwaitingRestart: 0 });
  } finally { await fs.unlink(lock); }
  const restored = await get();
  assert.equal(restored.status, 200);
  assert.deepEqual(await restored.json(), choices);
});

async function trialWithPausedCase(privateCaseSource, trialDir) {
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: true,
    runnerTrialCaseId: CASE_A, ...(trialDir ? { runnerTrialDir: trialDir } : {}) });
  const trial = createRunnerTrialController({ config, privateCaseSource, settings: validateRunnerTrialSettings({}),
    workerFor() { return assert.fail("the fixture should never start a model worker"); } });
  const listener = await listenInnerSignalLoopback({ config, providers: createProviders(config), port: 0,
    privateTherapyController: trial.controller, runnerTrialEvents: trial.events });
  return { ...trial, listener };
}

for (const operation of ["reply", "delete"]) {
  test(`listener shutdown waits for an admitted ${operation} with no subprocess or folder lock`, { timeout: 10_000 }, async (t) => {
    const trialDir = await trialFolder(t);
    const began = Promise.withResolvers(), resume = Promise.withResolvers(), queued = Promise.withResolvers();
    let loads = 0;
    const trial = await trialWithPausedCase({
      async loadPrivateRuntimeCase() {
        if (++loads === 1 && operation === "reply") { began.resolve(); await resume.promise; }
        if (loads === 2) queued.resolve();
        return null;
      },
      async deletePrivateCase() {
        began.resolve();
        await resume.promise;
        return { case_file_removed: false };
      }
    }, trialDir);
    t.after(() => { resume.resolve(); return trial.listener.close(); });
    const held = operation === "reply" ? trial.controller.reconcile({ caseId: CASE_A }) : trial.controller.deleteCase({ caseId: CASE_A });
    await Promise.race([began.promise, held.then(() => assert.fail("the operation did not reach the pause"))]);
    // Reconcile also represents a reply admission queued behind the earlier one.
    const waiting = operation === "reply" ? trial.controller.reconcile({ caseId: CASE_A }) : null;
    assert.deepEqual(trial.workGate.running(), [operation === "reply" ? "reply" : "deletion"]);
    const shutdown = trial.listener.close();
    let stopped = false, drained = false;
    void shutdown.then(() => { stopped = true; }, () => { stopped = true; });
    void trial.controller.shutdown().then(() => { drained = true; }, () => { drained = true; });
    try {
      await setImmediate();
      assert.equal(stopped, false, "shutdown still waits for the admitted work");
      assert.equal(drained, false, "the work barrier waits for the admitted operation");
      await assert.rejects(trial.controller.reconcile({ caseId: CASE_A }), { code: "RUNNER_CLOSING" });
    } finally { resume.resolve(); }
    await held;
    if (waiting) {
      await waiting;
      await queued.promise;
    }
    await shutdown;
    assert.deepEqual(trial.workGate.running(), []);
  });
}

test("a permanently paused reply causes a bounded incomplete shutdown", { timeout: 10_000 }, async (t) => {
  const trialDir = await trialFolder(t);
  const began = Promise.withResolvers(), resume = Promise.withResolvers();
  const trial = await trialWithPausedCase({ async loadPrivateRuntimeCase() {
    began.resolve();
    await resume.promise;
    return null;
  } }, trialDir);
  // Use the real timers with a shorter shutdown budget. Mocked time can also skip
  // the actual child and network event-loop turns used by the listeners.
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (operation, delay, ...args) =>
    schedule(operation, delay === RUNNER_SHUTDOWN_WAIT_MS ? 30 : delay, ...args));
  const held = trial.controller.reconcile({ caseId: CASE_A });
  try {
    await began.promise;
    await assert.rejects(trial.listener.close(), { code: "RUNNER_JOURNAL_SHUTDOWN_INCOMPLETE" });
    await assert.rejects(trial.controller.shutdown(), { code: "RUNNER_JOURNAL_SHUTDOWN_INCOMPLETE" });
  } finally {
    resume.resolve();
    await held;
    await trial.listener.close().catch(() => {});
  }
});

async function pausedResumeRoute(t) {
  const trialDir = await trialFolder(t);
  const { caseId: ownCaseId } = await prepareTrialFolder({ home: trialDir, provider: "codex" });
  await addClient({ home: trialDir, label: "Invented client with a reply" });
  const { case_id: clientId } = (await readRunnerClients(trialDir)).clients[0];
  const { binding, epoch } = await createJournalAccess({ trialDir }).caseEpoch(clientId);
  const atCaseRead = Promise.withResolvers(), resume = Promise.withResolvers();
  let held = false, removed = false, reconciling = false;
  const record = { runtime_turns: [{
    id: "invented-turn", exchange_id: "invented-exchange", state: "DELIVERED",
    user_turn_id: "invented-user", assistant_turn_id: "invented-assistant",
    journal_reply_binding: binding,
    created_at: "2026-11-30T10:00:00.000Z", runner_reading: { conversation_id: "invented-conversation" },
    inbound: { exact_text: "Invented private question." }, delivery: { exact_text: "Invented private reply.", kind: "candidate" }
  }] };
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: true,
    runnerTrialCaseId: ownCaseId, runnerTrialDir: trialDir, runnerKeptPlanEnabled: true });
  const privateCaseSource = {
    async loadPrivateRuntimeCase(caseId) {
      if (caseId !== clientId || removed) return null;
      // Reconcile and resume status share this case read.
      if (reconciling && !held) { held = true; atCaseRead.resolve(); await resume.promise; }
      return record;
    },
    async deletePrivateCase(caseId) {
      assert.equal(caseId, clientId);
      removed = true;
      return { case_file_removed: true };
    }
  };
  const trial = createRunnerTrialController({ config, privateCaseSource, clientCaseIds: [clientId],
    workerFor() { return assert.fail("no worker needed to reopen a delivered reply"); } });
  const listener = await listenInnerSignalLoopback({ config, providers: createProviders(config), port: 0, privateTherapyController: trial.controller,
    privateCaseAuthContexts: new Map([[clientId, {}]]), runnerTrialEvents: trial.events });
  await trial.flushLogs();
  reconciling = true;
  t.after(async () => { resume.resolve(); await listener.close(); await trial.flushLogs(); });
  const post = (route, body) => fetch(listener.ipv4Url + route, {
    method: "POST", headers: { "content-type": "application/json", origin: listener.ipv4Url }, body: JSON.stringify({ caseId: clientId, epoch, ...body })
  });
  const request = post("/v1/runner/reconcile", { conversation: "current" });
  void request.catch(() => {});
  await Promise.race([atCaseRead.promise, request.then(() => assert.fail("reconcile never reached the shared case read"))]);
  return { trialDir, clientId, epoch, post, request, resume, listener, trial };
}

test("Delete wins over an HTTP reconcile paused at the case read shared with kept-plan resume status", { timeout: 10_000 }, async (t) => {
  const { trialDir, clientId, post, request, resume } = await pausedResumeRoute(t);
  const deletionMarked = Promise.withResolvers();
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, "rename", async (from, to) => {
    await rename(from, to);
    if (to === path.join(trialDir, "case-deletion-generations.json")) deletionMarked.resolve();
  });
  const deleteRequest = post("/v1/case/delete", { confirmation: "DELETE" });
  void deleteRequest.catch(() => {});
  try { await Promise.race([deletionMarked.promise, deleteRequest.then(() => assert.fail("Delete did not mark the case"))]); }
  finally { resume.resolve(); }
  const reply = await request;
  assert.equal(reply.status, 409);
  assert.deepEqual(await reply.json(), { code: "RUNNER_JOURNAL_CASE_DELETING", error: "This case is being deleted. Retry Delete to finish it." });
  const deleted = await deleteRequest;
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).caseId, clientId);
});

test("a changed durable deletion generation fences HTTP reconcile even when no local Delete was marked", { timeout: 10_000 }, async (t) => {
  const { trialDir, clientId, request, resume } = await pausedResumeRoute(t);
  const other = createJournalAccess({ trialDir });
  try {
    const generation = await other.beginDeletion(clientId);
    await other.finishDeletion(clientId, generation, (retire) => retire());
  } finally { resume.resolve(); }
  const reply = await request;
  assert.equal(reply.status, 409);
  assert.deepEqual(await reply.json(), { code: "RUNNER_CASE_EPOCH_CHANGED", error: "This conversation changed: reload." });
});

test("HTTP reconcile rechecks the local Delete mark after reading its durable fence under lock", { timeout: 10_000 }, async (t) => {
  const { trialDir, clientId, request, resume, trial } = await pausedResumeRoute(t);
  const opening = Promise.withResolvers(), release = Promise.withResolvers();
  const open = fs.open.bind(fs);
  const generationFile = path.join(trialDir, "case-deletion-generations.json");
  let held = false;
  const openMock = t.mock.method(fs, "open", async (file, ...args) => {
    if (file === generationFile && !held) {
      held = true;
      opening.resolve();
      await release.promise;
    }
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { release.resolve(); openMock.mock.restore(); syncBuiltinESMExports(); });
  resume.resolve();
  await Promise.race([opening.promise, request.then(() => assert.fail("publication did not read the durable fence"))]);
  const deletion = trial.controller.deleteCase({ caseId: clientId });
  void deletion.catch(() => {});
  try {
    assert.equal(trial.journalSteps.deleting(clientId), true, "Delete marked the case before waiting for the folder lock");
  } finally { release.resolve(); }
  const reply = await request;
  const payload = await reply.json();
  assert.equal((await deletion).case_file_removed, true);
  assert.equal(reply.status, 409);
  assert.deepEqual(payload, { code: "RUNNER_JOURNAL_CASE_DELETED", error: "This case was deleted meanwhile: nothing more of it is written." });
});

test("loopback shutdown waits through kept-plan resume and publication of the real HTTP reconcile response", { timeout: 10_000 }, async (t) => {
  const { trial, listener, clientId, epoch, request, resume } = await pausedResumeRoute(t);
  const reply = request.then(async (response) => [response.status, await response.json()]);
  void reply.catch(() => {});
  const shutdown = listener.close();
  let drained = false;
  void trial.controller.shutdown().then(() => { drained = true; }, () => { drained = true; });
  try {
    await setImmediate();
    assert.equal(drained, false, "the admitted HTTP response still has its original work entry");
  } finally { resume.resolve(); }
  const [status, payload] = await reply;
  assert.equal(status, 200);
  assert.equal(payload.caseId, clientId);
  assert.equal(payload.epoch, epoch);
  assert.deepEqual(payload.turns.map((turn) => turn.answer), ["Invented private reply."]);
  assert.equal(payload.resume.hasConversation, true);
  await shutdown;
});

for (const [runnerTrialEnabled, timesOut] of [[true, false], [true, true], [false, false]]) {
  test(`loopback shutdown ${timesOut ? "fails at its deadline" : "waits"} during a supervisor draft submission with the trial ${runnerTrialEnabled ? "on" : "off"}`, { timeout: 10_000 }, async (t) => {
    const trialDir = await trialFolder(t);
    const { caseId } = await prepareTrialFolder({ home: trialDir, provider: "codex" });
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled,
      runnerTrialCaseId: caseId, runnerTrialDir: trialDir });
    const trial = runnerTrialEnabled ? createRunnerTrialController({ config, privateCaseSource: { async loadPrivateRuntimeCase() { return null; } },
      workerFor() { return assert.fail("no worker needed for the shutdown fixture"); } }) : null;
    const listener = await listenInnerSignalLoopback({ config, providers: createProviders(config), port: 0,
      privateTherapyController: trial?.controller, runnerTrialEvents: trial?.events,
      privateSupervisorService: { async submitCandidateForReview() {
        started.resolve();
        await resume.promise;
        return { receipt: "Invented supervisor draft completed." };
      } } });
    if (timesOut || !runnerTrialEnabled) {
      const schedule = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", (operation, delay, ...args) =>
        schedule(operation, delay === RUNNER_SHUTDOWN_WAIT_MS ? 100 : delay, ...args));
    }
    const request = fetch(listener.ipv4Url + "/v1/case/supervisor/submit", {
      method: "POST", headers: { "content-type": "application/json", origin: listener.ipv4Url },
      body: JSON.stringify({ caseId, text: "Invented supervisor draft." })
    });
    void request.catch(() => {});
    t.after(async () => { resume.resolve(); await listener.close().catch(() => {}); });
    await Promise.race([started.promise, request.then(() => assert.fail("the submission did not start"))]);
    const closed = listener.close();
    let settled = false;
    void closed.then(() => { settled = true; }, () => { settled = true; });
    try {
      if (timesOut) {
        await Promise.race([
          assert.rejects(closed, { code: "RUNNER_JOURNAL_SHUTDOWN_INCOMPLETE" }),
          new Promise((resolve) => setTimeout(resolve, 350)).then(() => assert.fail("runner shutdown missed its deadline"))
        ]);
      } else {
        if (runnerTrialEnabled) {
          await trial.controller.shutdown();
          await setImmediate();
          await setImmediate();
        } else {
          // Hold the submission beyond the compressed runner deadline.
          await new Promise((resolve) => setTimeout(resolve, 175));
        }
        assert.equal(settled, false, "runner work finishing does not close the supervisor connection");
      }
    } finally { resume.resolve(); }
    const response = await request;
    assert.deepEqual([response.status, await response.json()], [200, { receipt: "Invented supervisor draft completed." }]);
    if (!timesOut) await closed;
  });
}

test("runner startup sweeps temporary envelopes even after withdrawal or Delete", { timeout: 15_000 }, async (t) => {
  const trialDir = await trialFolder(t);
  await prepareTrialFolder({ home: trialDir, provider: "codex" });
  await addClient({ home: trialDir, label: "Invented withdrawn client" });
  await setJournalConsent({ home: trialDir, number: 1, action: "confirm" });
  await setJournalConsent({ home: trialDir, number: 1, action: "withdraw" });
  const withdrawn = (await readRunnerClients(trialDir)).clients[0].case_id;
  const prepared = await prepareTrialFolder({ home: trialDir, provider: "codex" });
  const deletion = createJournalAccess({ trialDir });
  const generation = await deletion.beginDeletion(CASE_B);
  await deletion.finishDeletion(CASE_B, generation, (retire) => retire());
  const rootDir = path.join(trialDir, "vault");
  const dirFor = (caseId) => privateJournalCorpusDirectory({ rootDir, caseId, corpusId: "invented-orphan" });
  const stagedName = `${"a".repeat(64)}.journal-object.json.12345.${randomUUID()}.tmp`;
  const keptName = `${"b".repeat(64)}.journal-object.json`;
  const paths = [withdrawn, CASE_B].map((caseId) => dirFor(caseId));
  for (const directory of paths) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, stagedName), '{"invented":"temporary envelope"}', { mode: 0o600 });
    await fs.writeFile(path.join(directory, keptName), '{"invented":"published envelope"}', { mode: 0o600 });
  }
  const elsewhere = path.join(trialDir, "elsewhere");
  await fs.mkdir(elsewhere);
  await fs.writeFile(path.join(elsewhere, stagedName), "invented unrelated file");
  await fs.symlink(elsewhere, dirFor(CASE_A));
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli/serve.mjs", import.meta.url))], {
    env: serverEnvironment({ ...prepared, trialDir, provider: "codex", port }), stdio: ["ignore", "pipe", "pipe"]
  });
  const stopped = once(child, "close");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await stopped; });
  const listening = Promise.withResolvers();
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("Inner Signal runtime listening")) listening.resolve();
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  await Promise.race([listening.promise, stopped.then(([code]) => assert.fail(`runner exited ${code} before startup: ${stderr}`))]);
  for (const directory of paths) assert.deepEqual(await fs.readdir(directory), [keptName]);
  assert.equal(await fs.readFile(path.join(elsewhere, stagedName), "utf8"), "invented unrelated file");
  child.kill("SIGTERM");
  assert.deepEqual(await stopped, [0, null], stderr);
});

test("the CLI exits nonzero if shutdown times out waiting for reconcile", { timeout: 15_000 }, async (t) => {
  const trialDir = await trialFolder(t);
  const prepared = await prepareTrialFolder({ home: trialDir, provider: "codex" });
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const controller = new URL("../src/supervisor/private-therapy-turn-controller.mjs", import.meta.url).href;
  const inject = `
    import { registerHooks } from "node:module";
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (operation, delay, ...args) =>
      schedule(operation, delay === ${RUNNER_SHUTDOWN_WAIT_MS} ? 40 : delay, ...args);
    registerHooks({
      load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (url !== ${JSON.stringify(controller)}) return loaded;
        const marker = "let stored = await loadExistingCase(caseId, authContext);";
        const source = loaded.source.toString();
        if (!source.includes(marker)) throw new Error("The reconcile pause fixture could not find the stored case read.");
        return { ...loaded, source: source.replace(marker, marker +
          ' console.log("Invented reconcile paused"); await new Promise(() => {});') };
      }
    });
  `;
  const child = spawn(process.execPath, ["--import", "data:text/javascript;base64," + Buffer.from(inject).toString("base64"),
    fileURLToPath(new URL("../src/cli/serve.mjs", import.meta.url))], {
    env: serverEnvironment({ ...prepared, trialDir, provider: "codex", port }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const exited = once(child, "close");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const ready = Promise.withResolvers(), paused = Promise.withResolvers();
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("Inner Signal runtime listening")) ready.resolve();
    if (stdout.includes("Invented reconcile paused")) paused.resolve();
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const prematureEnd = exited.then(([code]) => assert.fail(`runner exited ${code} before the pause: ${stderr}`));
  await Promise.race([ready.promise, prematureEnd]);
  const base = `http://127.0.0.1:${port}`;
  const reconcile = fetch(base + "/v1/runner/reconcile", {
    method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ caseId: prepared.caseId })
  });
  void reconcile.catch(() => {});
  await Promise.race([paused.promise, prematureEnd, reconcile.then(() => assert.fail("reconcile did not pause"))]);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [1, null], stderr);
  assert.match(stderr, /The runner stopped waiting for journal work to finish/u);
});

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
