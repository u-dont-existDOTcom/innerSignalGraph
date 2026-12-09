import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { runSubprocess } from "../src/core/subprocess.mjs";
import { SealedCodexWorker } from "../src/runner-trial/sealed-codex.mjs";
import { runJournalReading } from "../src/runner-trial/journal-reading.mjs";

async function sleepingWorker(t, { sleepOnHelp = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "r1-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(os, "tmpdir", () => dir);
  const command = path.join(dir, "fake-codex");
  const pidFile = path.join(dir, "started");
  // The grandchild inherits the output pipes. Killing only the leader would keep the
  // call open until the grandchild exits ten seconds later.
  await writeFile(command, [
    "#!" + process.execPath,
    'const fs = require("node:fs");',
    'if (process.argv.includes("--help") && !' + sleepOnHelp + ') {',
    '  console.log("--ephemeral --json --sandbox --skip-git-repo-check -c --output-schema --ignore-user-config --ignore-rules");',
    '} else {',
    '  require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "inherit" });',
    '  fs.writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid));',
    '  setTimeout(() => {}, 10000);',
    '}'
  ].join("\n"), { mode: 0o700 });
  const signaler = new AbortController();
  const worker = new SealedCodexWorker({ command, model: "invented", environment: { PATH: process.env.PATH, CODEX_HOME: dir } });
  async function abortStarted() {
    for (let i = 0; i < 400; i++) {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid > 0) { signaler.abort(new Error("caller-specific reason")); return pid; }
      await delay(10);
    }
    assert.fail("fake command did not start");
  }
  return { dir, worker, signaler, abortStarted };
}

for (const phase of ["capability check", "sealed page call", "whole reading"]) {
  test("abort ends the process group and rejects the " + phase + " with ABORTED", { timeout: 8000 }, async (t) => {
    const { dir, worker, signaler, abortStarted } = await sleepingWorker(t, { sleepOnHelp: phase === "capability check" });
    const signal = signaler.signal;
    const saved = [];
    const text = "An invented page.";
    const waiting = phase === "whole reading" ? runJournalReading({
      worker, signal, attestationKey: Buffer.alloc(32, 1), readingToken: "reading-" + "0".repeat(32),
      pages: [1, 2].map((page) => ({ page, text, source_page_sha256: createHash("sha256").update(text).digest("hex"), required_modalities: "text" })),
      persistEvidence: (record) => saved.push(record)
    }) : worker.call({ system: "Synthetic test.", user: "{}", schema: { type: "object" }, timeoutMs: 12_000, stage: "fake", signal });
    const rejected = assert.rejects(waiting, { code: "ABORTED" });
    const pid = await abortStarted();
    await rejected;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(saved, []);
    assert.deepEqual((await readdir(dir)).sort(), ["fake-codex", "started"]);
  });
}

test("an already aborted signal never starts a command or enters worker preparation", async (t) => {
  const { worker, dir } = await sleepingWorker(t);
  const signal = AbortSignal.abort("other reason");
  const marker = path.join(dir, "should-never-start");
  const script = 'require("node:fs").writeFileSync(process.argv[1], "ran"); setTimeout(() => {}, 50);';
  await assert.rejects(runSubprocess({ command: process.execPath, args: ["-e", script, marker], signal }), { code: "ABORTED" });
  assert.ok(!(await readdir(dir)).includes("should-never-start"));
  const probe = t.mock.method(worker, "capabilities");
  await assert.rejects(worker.call({ signal }), { code: "ABORTED" });
  assert.equal(probe.mock.callCount(), 0);
});

test("a cancelled cold probe leaves the cache usable for a later ordinary call", async (t) => {
  const { worker, signaler, abortStarted } = await sleepingWorker(t, { sleepOnHelp: true });
  const args = { system: "Synthetic.", user: "{}", schema: { type: "object" }, stage: "fixture" };
  const cancelled = assert.rejects(worker.call({ ...args, signal: signaler.signal }), { code: "ABORTED" });
  await abortStarted();
  await cancelled;
  await writeFile(worker.command, [
    "#!" + process.execPath,
    'if (process.argv.includes("--help")) console.log("--ephemeral --json --sandbox --skip-git-repo-check -c --output-schema --ignore-user-config --ignore-rules");',
    'else for (const event of [{ type: "thread.started", thread_id: "fresh-thread" }, { type: "item.completed", item: { type: "agent_message", text: "{}" } }, { type: "turn.completed" }]) console.log(JSON.stringify(event));'
  ].join("\n"));
  const reply = await worker.call(args);
  assert.equal(reply.receipt.session_id, "fresh-thread");
  assert.deepEqual(reply.value, {});
});

test("an escaped grandchild holding the pipes cannot keep an aborted run pending", { timeout: 8000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "r1-abort-pipes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "pids");
  const script = [
    'const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { detached: true, stdio: "inherit" });',
    'require("node:fs").writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));',
    'setTimeout(() => {}, 12000);'
  ].join("\n");
  const controller = new AbortController();
  const call = runSubprocess({ command: process.execPath, args: ["-e", script, pidFile], signal: controller.signal });
  const rejected = assert.rejects(call, { code: "ABORTED" });
  let pids;
  for (let i = 0; i < 300 && !pids; i++) {
    const contents = await readFile(pidFile, "utf8").catch(() => "");
    if (contents) pids = JSON.parse(contents);
    else await delay(10);
  }
  assert.ok(pids, "both test processes started");
  t.after(() => { try { process.kill(pids[1], "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; } });
  const start = performance.now();
  controller.abort();
  await rejected;
  assert.ok(performance.now() - start < 4000);
  assert.throws(() => process.kill(pids[0], 0), { code: "ESRCH" });
});
