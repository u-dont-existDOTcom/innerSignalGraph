import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "rolldown/utils";
import { createJournalAccess } from "../src/runner-trial/journal-access.mjs";
import { emptyRunnerClients, writeRunnerClients } from "../src/runner-trial/clients.mjs";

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
  return { access, change };
}

// Journal I/O capabilities belong to the runner's ticket coordinator. This list
// also records individual exceptions for the separate vault operator, its
// underlying primitives, and benchmark scripts.
const journalAccessSource = "src/runner-trial/journal-access.mjs";
const journalImportSource = "src/journal-import/";
const parserSource = journalImportSource + "parsers/";
const benchmarkScripts = ["scripts/journal-capacity.mjs", "scripts/journal-quote-benchmark.mjs", "scripts/journal-varied-capacity.mjs"];
const readerWriterImports = {
  [journalImportSource + "journal-copy.mjs"]: {
    symbols: ["decryptJournalCopy", "dryRunJournalCopy", "exportJournalCopy", "importJournalCopy", "journalCopyCorpusId",
      "journalCopySourceDigest", "openJournalCopy", "parseJournalCopyPlaintext", "parseSealedJournalCopy", "preflightServerJournalCopy",
      "readJournalUploadBase", "readSealedJournalCopy", "sealJournalCopy", "writeSealedJournalCopy"],
    allow: {
      [parserSource + "parser-child.mjs"]: ["dryRunJournalCopy", "parseJournalCopyPlaintext"],
      "src/cli/journal-import.mjs": ["exportJournalCopy", "writeSealedJournalCopy"],
      "src/runner-trial/journal-server-copy.mjs": ["journalCopyCorpusId"]
    }
  },
  [journalImportSource + "parsers/index.mjs"]: {
    symbols: ["parseSourceFile"],
    allow: { [journalImportSource + "private-runtime.mjs"]: ["parseSourceFile"] }
  },
  [parserSource + "parser-child.mjs"]: { symbols: ["*"], allow: { [parserSource + "sandbox.mjs"]: ["*"] } },
  [parserSource + "sandbox.mjs"]: {
    symbols: ["runSandboxedParser"],
    allow: { [parserSource + "index.mjs"]: ["runSandboxedParser"], [parserSource + "sealed-copy-preflight.mjs"]: ["runSandboxedParser"] }
  },
  [parserSource + "sealed-copy-preflight.mjs"]: {
    symbols: ["runSealedCopyPreflight"],
    allow: { [journalImportSource + "journal-copy.mjs"]: ["runSealedCopyPreflight"] }
  },
  [parserSource + "docx-adapter.mjs"]: { symbols: ["*"], allow: { [parserSource + "parser-child.mjs"]: ["parseDocxFile"] } },
  [parserSource + "pdfjs-adapter.mjs"]: { symbols: ["*"], allow: { [parserSource + "parser-child.mjs"]: ["parsePdfFile"] } },
  [parserSource + "text-adapter.mjs"]: { symbols: ["*"], allow: { [parserSource + "parser-child.mjs"]: ["parseUtf8File"] } },
  "pdfjs-dist": { symbols: ["*"], allow: { [parserSource + "pdfjs-adapter.mjs"]: ["getDocument", "OPS", "version", "build"] } },
  [journalImportSource + "retrieval.mjs"]: {
    symbols: ["openPrivateJournalGraph"],
    allow: Object.fromEntries([...benchmarkScripts, ...["cold-profile-runner", "http", "journal-copy", "private-runtime", "response-evidence-journal"]
      .map((file) => journalImportSource + file + ".mjs")].map((file) => [file, ["openPrivateJournalGraph"]]))
  },
  [journalImportSource + "graph.mjs"]: {
    symbols: ["persistGraphGeneration", "readGenerationDirectory"],
    allow: {
      ...Object.fromEntries(benchmarkScripts.map((file) => [file, ["persistGraphGeneration"]])),
      [journalImportSource + "generation-transfer.mjs"]: ["readGenerationDirectory"],
      [journalImportSource + "journal-copy.mjs"]: ["persistGraphGeneration", "readGenerationDirectory"],
      [journalImportSource + "private-runtime.mjs"]: ["persistGraphGeneration"],
      [journalImportSource + "retrieval.mjs"]: ["readGenerationDirectory"]
    }
  },
  [journalImportSource + "response-evidence-journal.mjs"]: { symbols: ["createSessionUseJournalEvidenceProvider"] },
  [journalImportSource + "generation-transfer.mjs"]: {
    symbols: ["transferJournalGeneration"],
    allow: { [journalImportSource + "publication.mjs"]: ["transferJournalGeneration"] }
  },
  [journalImportSource + "publication.mjs"]: {
    symbols: ["publishJournalGenerationFromStaging"],
    allow: { [journalImportSource + "private-runtime.mjs"]: ["publishJournalGenerationFromStaging"] }
  },
  [journalImportSource + "cold-profile-runner.mjs"]: { symbols: ["runSavedProfileColdConsumer"] },
  [journalImportSource + "private-runtime.mjs"]: {
    symbols: ["openJournalExecutionRuntime", "renderJournalPdfPage"],
    allow: { "src/cli/journal-import.mjs": ["openJournalExecutionRuntime"] }
  },
  [journalImportSource + "http.mjs"]: {
    symbols: ["createJournalPrivateApi"],
    allow: {
      "src/cli/private-case-mcp.mjs": ["createJournalPrivateApi"],
      "src/supervisor/private-case-orchestration.mjs": ["createJournalPrivateApi"]
    }
  },
  "src/storage/private-journal-corpus.mjs": {
    symbols: ["createPrivateJournalCorpusStore", "privateJournalCorpusDirectory"],
    allow: {
      ...Object.fromEntries(benchmarkScripts.map((file) => [file, ["createPrivateJournalCorpusStore"]])),
      [journalImportSource + "private-runtime.mjs"]: ["createPrivateJournalCorpusStore"],
      "src/storage/private-case-access.mjs": ["createPrivateJournalCorpusStore"],
      "src/storage/private-case-store.mjs": ["privateJournalCorpusDirectory"]
    }
  },
  "src/storage/journal-object-crypto.mjs": {
    symbols: ["decryptJournalObject", "encryptJournalObject"],
    allow: { "src/storage/private-journal-corpus.mjs": ["decryptJournalObject", "encryptJournalObject"] }
  },
  "src/storage/private-case-store.mjs": {
    symbols: ["withPrivateCaseReadGuard", "withoutPrivateCaseReadGuard"],
    allow: { "src/runner-trial/runtime.mjs": ["withoutPrivateCaseReadGuard"] }
  },
  "src/runner-trial/clients.mjs": {
    symbols: ["addQuestionsHeldBack", "forgetClientCopy", "readColdTestAttempt", "readColdTestMarker", "readColdTestReceipt",
      "readPrivateFile", "readQuestionsHeldBack", "readReadingHeldBack", "removeClientJournalFolder", "removeColdTestReceipts",
      "updateRunnerJournal", "writeRunnerClients"],
    allow: {
      "src/runner-trial/journal-fingerprints.mjs": ["readPrivateFile"],
      "src/runner-trial/people.mjs": ["writeRunnerClients"],
      "src/runner-trial/trial-controller.mjs": ["forgetClientCopy", "removeClientJournalFolder"]
    }
  },
  "src/runner-trial/cold-questions.mjs": { symbols: ["readQuestionPassages"] },
  [journalAccessSource]: { symbols: ["openSessionUseReader"] },
  "src/runner-trial/journal-fingerprints.mjs": {
    symbols: ["assertUniqueUpload", "ensureJournalFingerprintKey", "withJournalFingerprintKey"],
    allow: {
      "src/runner-trial/clients.mjs": ["ensureJournalFingerprintKey", "withJournalFingerprintKey"],
      "src/runner-trial/journal-server-copy.mjs": ["ensureJournalFingerprintKey", "withJournalFingerprintKey"]
    }
  },
  "src/runner-trial/journal-server-copy.mjs": { symbols: ["ensureJournalCopyKeyLocked", "readJournalCopyKey", "runnerJournalCopyCorpusId"] },
  "src/runner-trial/people.mjs": { symbols: ["addRunnerClientLocked", "recordRunnerConsentLocked"] }
};

// Calls through service objects cannot be identified by their imports. The
// generic ports and existing runner adapters below receive their scoped services
// from their callers. Integration tests check the runner's ticket is used there.
const corpusMemberAccess = {
  "scripts/journal-capacity.mjs": ["iterateOriginal", "writeChunkedOriginalStream"],
  "scripts/journal-varied-capacity.mjs": ["writeChunkedOriginal"],
  [journalImportSource + "cold-profile-runner.mjs"]: ["inspectJournalCorpus", "withJournalCorpus"],
  [journalImportSource + "controller.mjs"]: ["readJsonObject", "writeJsonObject"],
  [journalImportSource + "durable-inference.mjs"]: ["readJsonObject", "writeJsonObject"],
  [journalImportSource + "generation-transfer.mjs"]: ["iterateOriginal", "readJsonObject", "readObject", "writeObject"],
  [journalImportSource + "graph.mjs"]: ["reassembleOriginal", "writeChunkedOriginal", "writeJsonObject"],
  [journalImportSource + "http.mjs"]: ["getJournalCorpus", "incrementJournalVisibilityEpoch", "publishJournalGeneration", "readJsonObject", "rollbackJournalGeneration", "withJournalCorpus"],
  [journalImportSource + "journal-copy.mjs"]: ["createJournalCorpus", "inspectJournalCorpus", "publishJournalGeneration", "readJsonObject", "reassembleOriginal", "withJournalCorpus"],
  [journalImportSource + "private-runtime.mjs"]: ["iterateOriginal", "readJsonObject", "reassembleOriginal", "withJournalCorpus",
    "writeChunkedOriginal", "writeChunkedOriginalStream", "writeJsonObject"],
  [journalImportSource + "publication.mjs"]: ["createJournalCorpus", "inspectJournalCorpus", "publishJournalGeneration", "withJournalCorpus"],
  [journalImportSource + "response-evidence-journal.mjs"]: ["inspectJournalCorpus", "withJournalCorpus"],
  [journalImportSource + "retrieval.mjs"]: ["readJsonObject", "readObject", "reassembleOriginal"],
  "src/runner-trial/cold-questions.mjs": ["readJsonObject", "withJournalCorpus"],
  "src/runner-trial/cold-test-job.mjs": ["inspectJournalCorpus"],
  "src/runner-trial/journal-cold-test.mjs": ["inspectJournalCorpus", "readJsonObject", "withJournalCorpus"],
  "src/runner-trial/journal-gate.mjs": ["inspectJournalCorpus"],
  "src/runner-trial/journal-previews.mjs": ["inspectJournalCorpus"],
  "src/runner-trial/journal-server-copy.mjs": ["inspectJournalCorpus"],
  "src/runner-trial/trial-controller.mjs": ["inspectJournalCorpus"],
  "src/storage/private-case-access.mjs": ["createJournalCorpus", "discardUnnamedJournalCopy", "getJournalCorpus", "getJournalCorpusKey",
    "incrementJournalVisibilityEpoch", "publishJournalGeneration", "readJsonObject", "rollbackJournalGeneration", "tombstoneJournalCorpus"],
  "src/supervisor/private-case-orchestration.mjs": ["createJournalCorpus", "incrementJournalVisibilityEpoch", "rollbackJournalGeneration"]
};
const guardedMembers = new Set([...Object.values(corpusMemberAccess).flat(), "readChunkedOriginal", "readChunkedOriginalStream"]);

const evaluatorImports = {
  "src/evals/protocol-application.mjs": [
    'pathToFileURL(path.join(root, "src/server/private-case-mcp.mjs")).href',
    'pathToFileURL(path.join(root, "src/protocol/therapy-protocol.mjs")).href',
    'pathToFileURL(path.join(root, "src/storage/private-case-store.mjs")).href'
  ]
};

const repositoryRoot = new URL("../", import.meta.url);

function moduleName(importer, specifier) {
  if (/^pdfjs-dist(?:\/|$)/u.test(specifier)) return "pdfjs-dist";
  if (!/^(?:\.{1,2}\/|file:|\/)/u.test(specifier)) return specifier;
  const target = new URL(specifier, new URL(importer, repositoryRoot));
  return path.relative(fileURLToPath(repositoryRoot), fileURLToPath(target)).split(path.sep).join("/");
}

function literalString(node) {
  if (node?.type === "Literal") return typeof node.value === "string" ? node.value : null;
  if (node?.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0].value.cooked;
  return null;
}

const propertyName = (node, computed) => !computed && node.type === "Identifier" ? node.name : literalString(node);

function dynamicSymbols(node, ancestors) {
  let index = ancestors.length - 1;
  let parent = ancestors[index];
  while (["AwaitExpression", "ParenthesizedExpression"].includes(parent?.type)) {
    node = parent;
    parent = ancestors[--index];
  }
  if (parent?.type === "MemberExpression" && parent.object === node) return [propertyName(parent.property, parent.computed) ?? "*"];
  if (parent?.type === "VariableDeclarator" && parent.id.type === "ObjectPattern") {
    return parent.id.properties.map((property) => property.type === "RestElement" ? "*" : propertyName(property.key, property.computed) ?? "*");
  }
  return ["*"];
}

function unauthorizedJournalAccess(importer, source) {
  const { program, errors } = parseSync(importer, source);
  assert.deepEqual(errors, [], `could not parse ${importer}`);
  const violations = [];
  function checkImport(specifier, symbols) {
    const target = moduleName(importer, specifier);
    if (!Object.hasOwn(readerWriterImports, target)) return;
    const guarded = readerWriterImports[target];
    const allowed = guarded.allow?.[importer] ?? [];
    for (const symbol of symbols) {
      const restricted = symbol === "*" || guarded.symbols.includes("*") || guarded.symbols.includes(symbol);
      if (restricted && !allowed.includes(symbol)) violations.push(`${importer} → ${target}#${symbol}`);
    }
  }
  function walk(node, ancestors) {
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source && node.importKind !== "type") {
      const symbols = node.specifiers?.filter((spec) => spec.importKind !== "type").map((spec) => {
        if (spec.type === "ImportDefaultSpecifier") return "default";
        if (spec.type === "ImportNamespaceSpecifier") return "*";
        return propertyName(spec.imported ?? spec.local ?? { type: "Unknown" }, false) ?? "*";
      });
      checkImport(node.source.value, symbols?.length ? symbols : ["*"]);
    }
    const requireCall = node.type === "CallExpression" && (node.callee.type === "Identifier" && node.callee.name === "require" ||
      node.callee.type === "MemberExpression" && propertyName(node.callee.property, node.callee.computed) === "require");
    if (node.type === "ImportExpression" || requireCall) {
      const specifier = requireCall ? node.arguments[0] : node.source;
      const target = literalString(specifier);
      if (target === null) {
        const expression = specifier && source.slice(specifier.start, specifier.end);
        if (!evaluatorImports[importer]?.includes(expression)) violations.push(`${importer} → computed module path ${expression ?? ""}`);
      } else checkImport(target, dynamicSymbols(node, ancestors));
    }
    const members = node.type === "MemberExpression" ? [propertyName(node.property, node.computed)]
      : node.type === "ObjectPattern" ? node.properties.filter((property) => property.type === "Property")
        .map((property) => propertyName(property.key, property.computed)) : [];
    for (const name of members) {
      if (guardedMembers.has(name) && !corpusMemberAccess[importer]?.includes(name)) violations.push(`${importer} → journal corpus method ${name}`);
    }
    for (const child of Object.values(node).flat()) {
      if (child && typeof child.type === "string") walk(child, [...ancestors, node]);
    }
  }
  if (importer !== journalAccessSource) walk(program, []);
  return [...new Set(violations)];
}

test("runner journal consumers can only import low-level readers and writers through journal-access", async () => {
  const sourceFiles = (await Promise.all(["src", "scripts"].map(async (directory) =>
    (await fs.readdir(new URL(directory + "/", repositoryRoot), { recursive: true }))
      .filter((filename) => /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(filename))
      .map((filename) => directory + "/" + filename.split(path.sep).join("/"))))).flat().sort();

  const declaredFiles = new Set([...Object.keys(readerWriterImports).filter((file) => file.startsWith("src/")),
    ...Object.values(readerWriterImports).flatMap((entry) => Object.keys(entry.allow ?? {})),
    ...Object.keys(corpusMemberAccess), ...Object.keys(evaluatorImports), journalAccessSource]);
  for (const filename of declaredFiles) {
    assert.ok(sourceFiles.includes(filename), `declared journal boundary source missing: ${filename}`);
  }

  const violations = await Promise.all(sourceFiles.map(async (filename) =>
    unauthorizedJournalAccess(filename, await fs.readFile(new URL(filename, repositoryRoot), "utf8"))));
  assert.deepEqual(violations.flat(), []);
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
