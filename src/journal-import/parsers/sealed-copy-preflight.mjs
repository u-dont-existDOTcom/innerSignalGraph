import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSandboxedParser } from "./sandbox.mjs";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const readPaths = [
  ...["journal-copy", "sealed-copy-format", "contracts", "graph", "anchors", "lexical", "retrieval", "quote-index", "pointer-tags", "word-forms"]
    .map((name) => `src/journal-import/${name}.mjs`),
  "src/storage/private-journal-corpus.mjs", "src/storage/journal-object-crypto.mjs", "src/core/errors.mjs", "schemas/journal-import",
  ...["ajv", "fast-uri", "fast-deep-equal", "require-from-string", "json-schema-traverse"].map((name) => `node_modules/${name}`)
].map((file) => path.join(projectRoot, file));

export function runSealedCopyPreflight({ inputBytes, caseId, signal, commitHandoff }) {
  return runSandboxedParser({ input: { format: "sealed_copy_preflight", inputBytes, caseId },
    readPaths, timeoutMs: 30_000, memoryLimitMb: 512, signal, commitHandoff });
}
