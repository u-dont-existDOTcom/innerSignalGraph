import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { addClient, prepareTrialFolder } from "../scripts/runner-trial-start.mjs";
import { loadConfig } from "../src/core/config.mjs";
import { exportJournalCopy } from "../src/journal-import/journal-copy.mjs";
import { createProviders } from "../src/providers/factory.mjs";
import { readRunnerClients } from "../src/runner-trial/clients.mjs";
import { journalStepGrant } from "../src/runner-trial/journal-steps.mjs";
import { SealedClaudeWorker } from "../src/runner-trial/sealed-claude.mjs";
import { SealedCodexWorker } from "../src/runner-trial/sealed-codex.mjs";
import { createInnerSignalServer } from "../src/server/create-server.mjs";
import { createPrivateCaseAccessService, loadDevelopmentPrivateCaseProviders } from "../src/storage/private-case-access.mjs";
import { inventedPages, persistInventedJournal } from "./helpers/invented-journal.mjs";

const localRoutes = new Set([
  "GET /v1/runner/people",
  "POST /v1/runner/people/add",
  "POST /v1/runner/consent",
  "POST /v1/runner/journal/preview",
  "POST /v1/runner/journal/cancel",
  "POST /v1/runner/journal/copy-key"
]);
const parserChild = fileURLToPath(new URL("../src/journal-import/parsers/parser-child.mjs", import.meta.url));

function guardInference(t, providers) {
  const blocked = [];
  const refuse = (boundary) => {
    blocked.push(boundary);
    throw new Error(`Unexpected inference boundary: ${boundary}`);
  };
  const browserFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", () => refuse("server fetch"));
  for (const [name, provider] of Object.entries(providers)) {
    t.mock.method(provider, "generate", () => refuse(`provider ${name}`));
  }
  for (const Worker of [SealedClaudeWorker, SealedCodexWorker]) {
    for (const method of ["capabilities", "call"]) {
      t.mock.method(Worker.prototype, method, () => refuse(`${Worker.name}.${method}`));
    }
  }
  const { fork, spawn } = childProcess;
  let parserRuns = 0;
  t.mock.method(childProcess, "fork", (file, ...args) => {
    if (file !== parserChild) return refuse("non-parser fork");
    parserRuns += 1;
    return fork(file, ...args);
  });
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    if (command !== "flock" || args[0] !== "--exclusive" || args.at(-1) !== "3") return refuse("non-lock subprocess");
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(blocked, [], "no model, sealed worker, network request or inference process was reached");
  });
  return {
    parserRuns: () => parserRuns,
    pageFetch(base, route, options = {}) {
      const request = `${options.method ?? "GET"} ${route}`;
      if (!localRoutes.has(request)) return refuse("unlisted page route");
      return browserFetch(`${base}${route}`, { ...options, headers: { ...options.headers, origin: base }, redirect: "error" });
    }
  };
}

async function fileDigests(home) {
  const files = await fs.readdir(home, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(files.filter((file) => file.isFile()).map(async (file) => {
    const absolute = path.join(file.parentPath, file.name);
    return [path.relative(home, absolute), createHash("sha256").update(await fs.readFile(absolute)).digest("hex")];
  })));
}

async function inventedServerCopy({ access, caseId, authContext, recipientPublicKey }) {
  const corpusId = "invented-no-model";
  await access.createJournalCorpus(caseId, { corpusId, manifestObjectId: "staging" }, authContext);
  const built = await access.withJournalCorpus(caseId, corpusId, { requiredScope: "case:write", requiredPurpose: "archive" },
    ({ corpusStore }) => persistInventedJournal({ corpusStore, caseId, corpusId,
      pages: inventedPages(["An invented journal describes a yellow paper boat."]) }), authContext);
  await access.publishJournalGeneration(caseId, { corpusId, generation: built.generation, manifestObjectId: built.persisted.manifest_object_id }, authContext);
  return exportJournalCopy({ caseAccessService: access, caseId, corpusId, authContext, recipientPublicKey });
}

test("People, Add journal and a ready preview never call a model or a sealed worker", { timeout: 30_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "runner-journal-no-model-"));
  let development, server, dom;
  t.after(async () => {
    dom?.window.close();
    if (server?.listening) await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    development?.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  await prepareTrialFolder({ home, provider: "codex" });
  await addClient({ home, label: "Invented journal client" });
  const prepared = await prepareTrialFolder({ home, provider: "codex" });
  development = await loadDevelopmentPrivateCaseProviders(prepared.credentialsPath);
  const caseAccess = (authorizationProvider) => createPrivateCaseAccessService({
    rootDir: development.rootDir, authorizationProvider, keyProvider: development.keyProvider, allowDevelopmentFileProvider: true
  });
  const config = loadConfig({ mode: "mock", ledgerMode: "off", devAutomationEnabled: false,
    runnerTrialEnabled: true, runnerTrialCaseId: prepared.caseId, runnerTrialDir: home,
    runnerTrialSettingsPath: null, runnerClaudeConfigDir: null, runnerRulesRoot: null, responseEvidenceEnforced: false });
  const providers = createProviders(config);
  const guard = guardInference(t, providers);
  const clientAuth = new Map(Object.entries(prepared.clientTokens).map(([caseId, bearerToken]) => [caseId, { bearerToken }]));
  server = createInnerSignalServer({ config, providers, privateCaseAccessService: caseAccess(development.authorizationProvider),
    privateAuthContext: { bearerToken: prepared.token }, privateCaseAuthContexts: clientAuth, createJournalStepAccess: caseAccess });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  const [html, app] = await Promise.all(["index.html", "app.js"].map((file) => fs.readFile(new URL(`../apps/web/${file}`, import.meta.url), "utf8")));
  dom = new JSDOM(html, { url: base });
  const { document, Event } = dom.window;
  const waitFor = (assertion) => t.waitFor(assertion, { timeout: 5_000 });
  const $ = (selector) => document.querySelector(selector);
  const page = vm.createContext({ $, document, AbortController, crypto, setTimeout, runnerTrial: { launcher: "off" },
    confirm: () => true, fetch: (route, options) => guard.pageFetch(base, route, options) });
  const peopleCode = app.slice(app.indexOf("// runner-people:start"), app.indexOf("// runner-people:end"));
  await vm.runInContext(`${peopleCode}\ninitRunnerPeople(); loadRunnerPeople();`, page);
  const action = (words) => {
    const row = [...document.querySelectorAll("#runner-people li")].find((person) =>
      person.querySelector("h3").textContent.includes("Invented journal client"));
    return [...(row?.querySelectorAll("button") ?? [])].find((button) => button.textContent === words);
  };
  const pick = (file) => {
    action("Add journal").click();
    const input = $("#runner-journal-file");
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change"));
  };

  $("#runner-add-client-label").value = "Invented second client";
  $("#runner-add-client-button").click();
  await waitFor(() => assert.match($("#runner-people").textContent, /Invented second client/u));
  action("Record consent").click();
  const consents = [...document.querySelectorAll("#runner-consent-questions input")];
  assert.equal(consents.length, 2);
  for (const consent of consents) consent.checked = true;
  $("#runner-consent-record").click();
  await waitFor(() => assert.ok(action("Add journal"), "consent saved and upload available"));

  const beforePreview = await fileDigests(home);
  const inventedText = "20 March 2020\n\nThis invented note describes a blue paper boat.";
  pick(new File([inventedText], "invented.md"));
  await waitFor(() => assert.match($("#runner-journal-counts").textContent, /2020-03-20/u));
  assert.match($("#runner-journal-preview").textContent, /next build/iu);
  assert.doesNotMatch($("#runner-journal-preview").textContent, /blue paper boat/u);
  assert.equal(guard.parserRuns(), 1, "the genuine sandboxed parser handled the preview");
  assert.deepEqual(await fileDigests(home), beforePreview, "the file preview left no files or changed content");
  $("#runner-journal-cancel").click();
  await waitFor(() => assert.ok($("#runner-journal-preview").hidden));

  action("Key for a copy from the server").click();
  const key = await waitFor(() => {
    const output = $("#runner-people output:not([hidden])");
    assert.ok(output?.textContent);
    return output.textContent;
  });
  const grant = journalStepGrant(prepared.caseId, "copy");
  const access = caseAccess({ async authorize(input) {
    const result = await grant.authorizationProvider.authorize(input);
    return { ...result, purposes: [...result.purposes, "export"] };
  } });
  const sealed = await inventedServerCopy({ access, caseId: prepared.caseId, authContext: grant.authContext, recipientPublicKey: key });
  pick(new File([JSON.stringify(sealed)], "invented.sealed.json"));
  await waitFor(() => assert.match($("#runner-journal-status").textContent, /Server copy imported/u));
  assert.ok((await readRunnerClients(home)).clients[0].journal.corpus_id);
  assert.equal(guard.parserRuns(), 1, "the sealed copy used the encrypted import path");

  action("Withdraw journal consent").click();
  await waitFor(() => assert.equal(action("Add journal"), undefined));
  const { journal } = (await readRunnerClients(home)).clients[0];
  assert.ok(journal.consent.withdrawn_at);
  assert.equal(journal.tab_consent.withdrawn_at, null);
});
