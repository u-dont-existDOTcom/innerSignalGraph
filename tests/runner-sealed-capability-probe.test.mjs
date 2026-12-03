import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createSubprocessRegistry, manageSubprocess, runSubprocess } from "../src/core/subprocess.mjs";
import { TRIAL_FOLDER_LOCK_FILE, withTrialFolderLock } from "../src/runner-trial/folder-lock.mjs";
import { SealedClaudeWorker } from "../src/runner-trial/sealed-claude.mjs";
import { SealedCodexWorker } from "../src/runner-trial/sealed-codex.mjs";

test("an unscoped subprocess settles on ordinary close without probing or killing a surviving group", async (t) => {
  const calls = [];
  const realKill = process.kill;
  const child = { pid: 2_143_921_259, exitCode: 0, signalCode: null, kill: () => assert.fail("the closed child was killed") };
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid !== -child.pid) return realKill(pid, signal);
    calls.push(signal);
    if (signal === 0 && calls.includes("SIGKILL")) throw Object.assign(new Error("Invented gone group"), { code: "ESRCH" });
  });
  const { result, settle } = manageSubprocess(child);
  await settle("ordinary close");
  assert.equal(await result, "ordinary close");
  assert.deepEqual(calls, []);
});

test("unscoped timeouts reject immediately like main while runner timeouts verify group exit", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX process group probes");
  const realKill = process.kill;
  const kills = [];
  const probes = [];
  let pretendGroupAlive = true;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid >= 0) return realKill(pid, signal);
    if (signal === 0 && pretendGroupAlive) { probes.push(pid); return; }
    if (signal === "SIGKILL") kills.push({ pid, at: performance.now() });
    return realKill(pid, signal);
  });
  const registry = createSubprocessRegistry();
  t.after(async () => { pretendGroupAlive = false; await registry.drain(); });
  const options = { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], timeoutMs: 30, label: "Synthetic CLI" };
  await assert.rejects(runSubprocess(options), { code: "PROVIDER_ERROR", message: "Synthetic CLI timed out after 30 ms." });
  assert.ok(kills.length === 1 && performance.now() - kills[0].at < 100, "the timeout settles before the runner's 100 ms grace");
  assert.deepEqual(probes, []);

  await assert.rejects(registry.run({ kind: "reply" }, () => runSubprocess(options)), { code: "SUBPROCESS_GROUP_STILL_RUNNING" });
  assert.ok(probes.length > 1, "runner timeout waits and probes for the scoped group to exit");
});

const WORKERS = [
  {
    name: "Claude", Worker: SealedClaudeWorker,
    help: "-p --output-format --json-schema --tools --no-session-persistence --permission-mode --no-chrome --safe-mode --strict-mcp-config --system-prompt-file",
    answer: { structured_output: { answer: "synthetic" } }
  },
  {
    name: "Codex", Worker: SealedCodexWorker,
    help: "--ephemeral --json --sandbox --skip-git-repo-check -c --output-schema --ignore-user-config --ignore-rules",
    answer: [
      { type: "item.completed", item: { type: "agent_message", text: '{"answer":"synthetic"}' } },
      { type: "turn.completed" }
    ]
  }
];

async function readLines(file) {
  try { return (await fs.readFile(file, "utf8")).trim().split("\n").filter(Boolean); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

async function fixture(t, { Worker, help, answer }) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "runner-capability-test-"));
  const command = path.join(folder, "stand-in.mjs");
  const probes = path.join(folder, "probes");
  const release = path.join(folder, "release");
  const packets = path.join(folder, "packets");
  const pauseResult = path.join(folder, "pause-result");
  const registry = createSubprocessRegistry();

  t.after(async () => {
    try {
      await registry.drain();
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  const output = Array.isArray(answer) ? answer.map((line) => JSON.stringify(line)).join("\n") : JSON.stringify(answer);
  await fs.writeFile(command, `#!${process.execPath}
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
if (process.argv.includes("--help")) {
  fs.appendFileSync(${JSON.stringify(probes)}, process.pid + "\\n");
  while (fs.existsSync(${JSON.stringify(folder)}) && !fs.existsSync(${JSON.stringify(release)})) await delay(10);
  console.log(${JSON.stringify(help)});
} else {
  const packet = fs.readFileSync(0, "utf8").trim();
  fs.appendFileSync(${JSON.stringify(packets)}, packet + "\\n");
  while (fs.existsSync(${JSON.stringify(pauseResult)})) await delay(10);
  console.log(${JSON.stringify(output)});
}
`, { mode: 0o700 });
  const worker = new Worker({ command, model: "synthetic-model", environment: { CODEX_HOME: folder } });
  return {
    registry,
    command,
    folder,
    async waitForProbe() {
      while (true) {
        const [pid] = await readLines(probes);
        if (pid) return Number(pid);
        await delay(10, undefined, { signal: t.signal });
      }
    },
    probeCount: async () => (await readLines(probes)).length,
    release: () => fs.writeFile(release, ""),
    packets: () => readLines(packets),
    holdResult: () => fs.writeFile(pauseResult, ""),
    releaseResult: () => fs.rm(pauseResult, { force: true }),
    reply: (caseId, hooks) => registry.run({ caseId, kind: "reply" }, () => worker.call({
      system: "Synthetic instructions", user: caseId, schema: { type: "object" }, timeoutMs: 5_000, stage: "test", ...hooks
    }))
  };
}

for (const spec of WORKERS) {
  test(`${spec.name}: deleting the first case releases its wait and leaves a shared CLI help probe for the other case`,
    { timeout: 15_000 }, async (t) => {
      const cli = await fixture(t, spec);
      const stopped = assert.rejects(cli.reply("synthetic-first-case"), { code: "RUNNER_SUBPROCESS_STOPPED" });
      const pid = await cli.waitForProbe();
      const other = cli.reply("synthetic-other-case");
      other.catch(() => {});
      await cli.registry.drain({ caseId: "synthetic-first-case" });
      await stopped;
      assert.doesNotThrow(() => process.kill(pid, 0), "the probe is still running for the other case");
      await cli.release();
      assert.deepEqual((await other).value, { answer: "synthetic" });
      assert.equal(await cli.probeCount(), 1, "both workers waited for the same probe");
      assert.deepEqual(await cli.packets(), ["synthetic-other-case"]);
    });

  test(`${spec.name}: runner shutdown stops and reaps a shared CLI help probe`, { timeout: 15_000 }, async (t) => {
    const cli = await fixture(t, spec);
    const stopped = assert.rejects(cli.reply("synthetic-first-case"), { code: "RUNNER_SUBPROCESS_STOPPED" });
    const pid = await cli.waitForProbe();
    await cli.registry.drain();
    await stopped;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(await cli.packets(), []);
  });
  test(`${spec.name}: the send guard admits the spawn and stdin handoff, then releases before the answer`,
    { timeout: 15_000 }, async (t) => {
      const cli = await fixture(t, spec);
      await cli.release();
      const lockPath = path.join(cli.folder, TRIAL_FOLDER_LOCK_FILE);
      const spawn = childProcess.spawn;
      let handoffs = 0;
      const observed = t.mock.method(childProcess, "spawn", (command, args, options) => {
        if (command !== cli.command || args.includes("--help")) return spawn(command, args, options);
        assert.equal(existsSync(lockPath), true, "the send lock is held at spawn");
        const child = spawn(command, args, options);
        const end = child.stdin.end.bind(child.stdin);
        child.stdin.end = (...params) => {
          assert.equal(existsSync(lockPath), true, "the send lock is held at stdin handoff");
          handoffs += 1;
          return end(...params);
        };
        return child;
      });
      syncBuiltinESMExports();
      t.after(() => { observed.mock.restore(); syncBuiltinESMExports(); });

      const refusal = Object.assign(new Error("Journal consent ended"), { code: "JOURNAL_GATE_CLOSED" });
      await assert.rejects(cli.reply("refused-case", {
        withSend: () => withTrialFolderLock(cli.folder, () => { throw refusal; })
      }), (error) => error === refusal);
      assert.equal(handoffs, 0);

      await cli.holdResult();
      const sent = Promise.withResolvers();
      const answer = cli.reply("admitted-case", {
        beforeSend: () => assert.fail("withSend is the complete guard"),
        withSend: (launch) => withTrialFolderLock(cli.folder, () => {
          const started = launch();
          assert.equal(typeof started.then, "undefined");
          sent.resolve();
          return started;
        })
      });
      answer.catch(sent.reject);
      try {
        await sent.promise;
        await withTrialFolderLock(cli.folder, () => {}, { waitMs: 1_000 });
        assert.equal(handoffs, 1);
      } finally {
        await cli.releaseResult();
      }
      assert.deepEqual((await answer).value, { answer: "synthetic" });
      assert.deepEqual(await cli.packets(), ["admitted-case"]);
    });

}
