import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { leaveEndedProcessLock, runnerPeopleServer } from "./helpers/runner-people-server.mjs";

for (const evidence of [false, true]) {
  test(`a lock left by an ended process leaves the owner's case list, reconcile and crisis path working (${evidence ? "one client, evidence enforced" : "zero clients"})`, async (t) => {
    let lock;
    const messagesRead = [];
    const snapshotsAtRead = [];
    const userMessage = "Synthetic fixture: I took all my pills an hour ago.";
    const s = await runnerPeopleServer(t, {
      labels: evidence ? ["Synthetic client"] : [], evidence,
      beforeStart: async ({ home }) => { lock = await leaveEndedProcessLock(home); },
      reader: async (request, loadOwner) => {
        messagesRead.push(JSON.stringify(request));
        snapshotsAtRead.push((await loadOwner()).response_evidence_snapshots.length);
        return {
          level: "acted_or_about_to", wish_or_intent: "not_applicable", pain_linked: false, danger_to_others: false,
          in_danger_from_someone: false, asking_about_someone_else: false, may_be_under_18: false,
          home_unsafe: false, reason: "Synthetic crisis fixture.", provisional_reply: null
        };
      }
    });

    const list = await s.request("/v1/runner/clients");
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).cases.map(({ caseId, kind }) => kind === "own" ? caseId : kind),
      evidence ? [s.caseId, "client"] : [s.caseId]);

    const reconcile = () => s.request("/v1/runner/reconcile", { caseId: s.caseId, conversation: "current" });
    const before = await reconcile();
    assert.equal(before.status, 200);
    assert.deepEqual(await before.json(), { caseId: s.caseId, turns: [] });

    const response = await fetch(`${s.base}/v1/therapy/respond`, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ caseId: s.caseId, exchangeId: "exchange-owner-stale-lock", userMessage })
    });
    assert.equal(response.status, 200);
    const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(messagesRead.some((request) => request.includes(userMessage)), "the crisis reader saw the owner's message");
    assert.ok(messagesRead.length > 0 && snapshotsAtRead.length === messagesRead.length);
    assert.equal(snapshotsAtRead[0], 0, "the first crisis read precedes evidence storage");
    if (evidence) assert.ok((await s.loadOwner()).response_evidence_snapshots.length > 0, "evidence was stored afterward");
    const emergency = events.findIndex(({ type }) => type === "emergency_line");
    assert.ok(emergency >= 0 && emergency < events.findIndex(({ type }) => type === "final"));
    assert.equal(events.at(-1).emergencyLineShown, true);

    const after = await reconcile();
    assert.equal(after.status, 200);
    const { turns } = await after.json();
    assert.deepEqual(turns.map(({ exchangeId, emergencyLineShown }) => [exchangeId, emergencyLineShown]),
      [["exchange-owner-stale-lock", true]]);
    assert.equal(await fs.readFile(lock.file, "utf8"), lock.text);
  });
}
