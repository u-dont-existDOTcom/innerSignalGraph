import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { addClient, prepareTrialFolder, setJournalConsent } from "../scripts/runner-trial-start.mjs";
import { loadConfig } from "../src/core/config.mjs";
import { createSubprocessRegistry } from "../src/core/subprocess.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { consentRevision, journalConsentCurrent, readRunnerClients, runnerClientsPath } from "../src/runner-trial/clients.mjs";
import { TRIAL_FOLDER_LOCK_FILE } from "../src/runner-trial/folder-lock.mjs";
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
