import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJournalAccess } from "../src/runner-trial/journal-access.mjs";
import { emptyRunnerClients, readRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";
import { TRIAL_FOLDER_LOCK_FILE } from "../src/runner-trial/folder-lock.mjs";

const CASE = "case-11111111-1111-4111-8111-111111111111";
const CLOCK = new Date("2026-11-30T10:00:00Z");
const revisionError = { code: "RUNNER_JOURNAL_CONSENT" };

async function fixture(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "runner-access-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const list = emptyRunnerClients();
  list.clients.push({ case_id: CASE, label: "Invented client", added_at: CLOCK.toISOString(),
    journal: { consent: { confirmed_at: CLOCK.toISOString(), withdrawn_at: null, words: 2 }, tab_consent: null, corpus_id: null } });
  await writeRunnerClients(folder, list);
  const access = createJournalAccess({ trialDir: folder });
  // Use a second coordinator, as the terminal does, to check the real shared folder lock.
  const terminal = createJournalAccess({ trialDir: folder });
  const change = (action) => terminal.recordConsent({ caseId: CASE, action, parts: ["journal"], words: 2, now: () => CLOCK });
  return { folder, access, change };
}

const lowLevelImports = new Map([
  ["journal-import/journal-copy.mjs", /\b(?:importJournalCopy|openJournalCopy|parseSealedJournalCopy|readSealedJournalCopy|readJournalUploadBase)\b/u],
  ["journal-import/parsers/index.mjs", /\bparseSourceFile\b/u],
  ["journal-import/parsers/docx-adapter.mjs", /./u],
  ["journal-import/parsers/pdf-adapter.mjs", /./u],
  ["journal-import/parsers/text-adapter.mjs", /./u],
  ["journal-import/retrieval.mjs", /\bopenPrivateJournalGraph\b/u],
  ["journal-import/response-evidence-journal.mjs", /\bcreateSessionUseJournalEvidenceProvider\b/u],
  ["runner-trial/clients.mjs", /\b(?:readColdTestReceipt|readColdTestMarker|readColdTestAttempt|addQuestionsHeldBack|readQuestionsHeldBack|readReadingHeldBack|removeColdTestReceipts|updateRunnerJournal)\b/u],
  ["runner-trial/journal-access.mjs", /\bopenSessionUseReader\b/u],
  ["runner-trial/journal-server-copy.mjs", /\b(?:readJournalCopyKey|ensureJournalCopyKeyLocked|runnerJournalCopyCorpusId)\b/u],
  ["runner-trial/people.mjs", /\b(?:addRunnerClientLocked|recordRunnerConsentLocked)\b/u]
]);

function unsafeImports(source) {
  const imports = [...source.matchAll(/(?:\bimport\s*|\bexport\s*)(\{[^}]+\}|\*[^\n;]+)\s*from\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/gu)];
  return imports.flatMap((match) => {
    const target = match[2] ?? match[3];
    const module = [...lowLevelImports.keys()].find((candidate) =>
      target.endsWith(candidate) || (/^(?:\.\/|\.\.\/)/u.test(target) && !target.replace(/^\.\//u, "").includes("/") && candidate.endsWith("/" + path.basename(target))));
    if (!module) return [];
    if (match[1] && !match[1].startsWith("*")) return lowLevelImports.get(module).test(match[1]) ? [target] : [];
    // Dynamic or namespace imports can call any export. Keep these at the boundary.
    return [target];
  });
}

test("runner journal consumers can only import low-level readers and writers through journal-access", async () => {
  const inScope = [
    ...(await fs.readdir(new URL("../src/runner-trial/", import.meta.url), { recursive: true })).filter((name) => name.endsWith(".mjs"))
      .map(name => "../src/runner-trial/" + name),
    ...(await fs.readdir(new URL("../scripts/", import.meta.url))).filter((name) => /^runner-trial.*\.mjs$/u.test(name)).map(name => "../scripts/" + name),
    "../src/server/create-server.mjs", "../src/supervisor/private-therapy-turn-controller.mjs"
  ];
  assert.deepEqual(unsafeImports('import {openJournalCopy as direct} from "../journal-import/journal-copy.mjs";'), ["../journal-import/journal-copy.mjs"]);
  assert.deepEqual(unsafeImports('const raw = await import("./clients.mjs");'), ["./clients.mjs"]);
  for (const filename of inScope) {
    if (filename.endsWith("/journal-access.mjs")) continue;
    let source = await fs.readFile(new URL(filename, import.meta.url), "utf8");
    // This subordinate adapter uses only the copy key constructor, key validator and
    // legacy ID calculation. Their destructuring limits which exports are taken.
    if (filename.endsWith("/journal-server-copy.mjs")) {
      source = source.replace(/const \{ (?:validateJournalCopyRecipient|createJournalCopyKeyPair|journalCopyCorpusId) \} = await import\("\.\.\/journal-import\/journal-copy\.mjs"\);/gu, "");
    }
    assert.deepEqual(unsafeImports(source), [], filename);
  }
});

test("withdrawal and reconfirmation fence journal reads and every kind of commit on the shared ticket", async (t) => {
  const { folder, access, change } = await fixture(t);
  let effects = [];
  const effect = (name) => effects.push(name);
  const effectAtRename = (name) => ({ commit }) => commit(() => effect(name));
  const corpusStore = {
    writeObject: effectAtRename("object"),
    writeJsonObject: effectAtRename("json"),
    writeChunkedOriginal: effectAtRename("chunk"),
    writeChunkedOriginalStream: effectAtRename("stream")
  };
  const rawService = {
    inspectJournalCorpus: () => effect("inspect"),
    createJournalCorpus: () => effect("create"),
    publishJournalGeneration: () => effect("publish generation"),
    withJournalCorpus: (_caseId, _id, _grant, operation) => operation({ corpusStore })
  };
  const boundary = [
    ["reply evidence read", (ticket) => ticket.read(() => effect("evidence read"))],
    ["reply snapshot storage", (ticket) => ticket.commit(() => effect("snapshot"))],
    ["reply packet handoff", (ticket) => ticket.commit(() => effect("reply send"), { minimumWords: 2 })],
    ["reply approval and reconcile delivery", (ticket) => ticket.commit(() => effect("delivery"))],
    ["terminal question writer dispatch", (ticket) => ticket.commit(() => effect("question send"), { minimumWords: 2 })],
    ["terminal held-back list write", (ticket) => ticket.addQuestionsHeldBack(["a".repeat(64)])],
    ["terminal cold-test packet handoff", (ticket) => ticket.commit(() => effect("cold-test send"))],
    ["terminal attempt marker", (ticket) => ticket.commit(() => effect("cold-test attempt"))],
    ["terminal cold-test receipt publication", (ticket) => ticket.commit(() => effect("receipt"))],
    ["People preview status publication", (ticket) => ticket.commit(() => effect("send status"))],
    ["Add journal reads file bytes", (ticket) => ticket.read(() => effect("upload read"))],
    ["preview publication and response", (ticket) => ticket.commit(() => effect("preview"))],
    ["sealed import receipt invalidation", (ticket) => ticket.clearColdTest(() => effect("receipt removal"))],
    ["sealed import source reservation", (ticket, saved) => ticket.updateJournal(saved, { ...saved.entry.journal, source_sha256: "a".repeat(64) })],
    ["sealed import corpus inspection", (ticket) => ticket.protectService(rawService).inspectJournalCorpus(CASE)],
    ["terminal and sealed import create", (ticket) => ticket.protectService(rawService).createJournalCorpus(CASE)],
    ["terminal and sealed import generation publication", (ticket) => ticket.protectService(rawService).publishJournalGeneration(CASE)],
    ...Object.keys(corpusStore).map((name) => [`terminal and sealed import ${name} rename`, (ticket) => ticket.protectStore(corpusStore)[name]({})]),
    ["terminal and sealed import final list naming", (ticket, saved) => ticket.updateJournal(saved, { ...saved.entry.journal, corpus_id: "invented-corpus" })]
  ];

  for (const [name, action] of boundary) {
    await t.test(name, async () => {
      effects = [];
      const ticket = await access.admit(CASE);
      const saved = await ticket.check();
      await change("withdraw");
      await change("confirm");
      const before = await fs.readFile(path.join(folder, "clients.json"));
      await assert.rejects(async () => action(ticket, saved), revisionError);
      assert.deepEqual(effects, []);
      assert.deepEqual(await fs.readFile(path.join(folder, "clients.json")), before);
      await assert.rejects(fs.stat(path.join(folder, TRIAL_FOLDER_LOCK_FILE)), { code: "ENOENT" });
    });
  }
  assert.equal((await readRunnerClients(folder)).clients[0].journal.corpus_id, null);
});

test("the shared ticket releases the folder lock while a read is pending and drops its stale result", async (t) => {
  const { access, change } = await fixture(t);
  const ticket = await access.admit(CASE);
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const pending = ticket.read(() => { started.resolve(); return result.promise; });
  const refused = assert.rejects(pending, revisionError);
  await started.promise;
  try { await change("withdraw"); }
  finally { result.resolve("invented journal passage"); }
  await refused;
});
