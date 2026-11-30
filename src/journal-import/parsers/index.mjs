import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ValidationError } from "../../core/errors.mjs";
import { JOURNAL_GRAPH_CONTRACT } from "../contracts.mjs";
import { runSandboxedParser } from "./sandbox.mjs";

const parserDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(parserDirectory, "../../..");
const defaults = JOURNAL_GRAPH_CONTRACT.source_defaults;
const pdfjsPackage = JSON.parse(readFileSync(path.join(projectRoot, "node_modules/pdfjs-dist/package.json"), "utf8"));
const SUPPORTED = Object.freeze({
  pdf: Object.freeze({
    mime_types: ["application/pdf"],
    adapter: "pdfjs-dist",
    installed_version: pdfjsPackage.version,
    license: pdfjsPackage.license,
    node_engines: pdfjsPackage.engines?.node ?? null,
    production_adapter: true
  }),
  docx: Object.freeze({ mime_types: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"], adapter: "word-document-xml", production_adapter: true }),
  text: Object.freeze({ mime_types: ["text/plain", "text/plain; charset=utf-8"], adapter: "node-utf8", installed_version: process.versions.node, production_adapter: true })
});

function invariant(condition, code) {
  if (!condition) throw new ValidationError(code, { code });
}

// The journal command uses PDF by extension and UTF-8 text for other files. The People page
// supplies the format explicitly for its Word preview.
export function sourceFormatForPath(filePath) {
  return path.extname(filePath).toLowerCase() === ".pdf" ? "pdf" : "text";
}

export function sourceParserCapabilities() {
  return structuredClone({ protocol_version: "1.0", formats: SUPPORTED });
}

// Parses either a file (inputPath) or bytes already held and verified by the caller (inputBytes),
// such as an authenticated archive. Bytes reach the parser process over IPC, and it may read no file.
export async function parseSourceFile({
  inputPath = null,
  inputBytes = null,
  format,
  timeoutMs = 30_000,
  byteLimit = defaults.file_max_bytes,
  pageLimit = defaults.file_max_pages,
  imageLimit = 100_000,
  representationByteLimit = defaults.file_max_bytes * 2,
  memoryLimitMb = 512,
  signal,
  commitHandoff
} = {}) {
  invariant((inputPath === null) !== (inputBytes === null), "SOURCE_INPUT_INVALID");
  if (inputBytes === null) invariant(typeof inputPath === "string" && path.isAbsolute(inputPath), "SOURCE_PATH_MUST_BE_ABSOLUTE");
  else invariant(inputBytes instanceof Uint8Array, "SOURCE_INPUT_INVALID");
  invariant(Object.hasOwn(SUPPORTED, format), "SOURCE_FORMAT_UNSUPPORTED");
  invariant(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, "PARSER_TIMEOUT_INVALID");
  invariant(Number.isSafeInteger(byteLimit) && byteLimit > 0, "SOURCE_BYTE_LIMIT_INVALID");
  invariant(Number.isSafeInteger(pageLimit) && pageLimit > 0, "SOURCE_PAGE_LIMIT_INVALID");
  if (inputBytes === null) {
    const information = await fs.lstat(inputPath);
    invariant(information.isFile() && !information.isSymbolicLink(), "SOURCE_NOT_REGULAR_FILE");
    if (information.size > byteLimit) throw new ValidationError("SOURCE_BYTE_LIMIT_EXCEEDED", { code: "SOURCE_BYTE_LIMIT_EXCEEDED" });
  } else if (inputBytes.byteLength > byteLimit) throw new ValidationError("SOURCE_BYTE_LIMIT_EXCEEDED", { code: "SOURCE_BYTE_LIMIT_EXCEEDED" });

  const adapter = { pdf: "pdfjs-adapter.mjs", docx: "docx-adapter.mjs", text: "text-adapter.mjs" }[format];
  const readPaths = [path.join(parserDirectory, adapter)];
  if (format === "docx") readPaths.push(path.join(projectRoot, "src/core/zip.mjs"));
  if (format === "pdf") readPaths.push(path.join(projectRoot, "node_modules"));
  if (inputPath !== null) readPaths.push(inputPath);
  const parsed = await runSandboxedParser({
    input: { inputPath, inputBytes, format, byteLimit, pageLimit, imageLimit, representationByteLimit },
    readPaths, timeoutMs, memoryLimitMb, signal, commitHandoff
  });
  return Object.freeze({
    ...parsed,
    parser: {
      ...parsed.parser,
      runtime: `node-${process.versions.node}`,
      isolation: {
        process_boundary: true,
        node_permission_model: true,
        network_modules_blocked: true,
        external_urls_followed: false,
        timeout_ms: timeoutMs,
        memory_limit_mb: memoryLimitMb,
        byte_limit: byteLimit,
        page_limit: pageLimit,
        image_limit: imageLimit
      }
    }
  });
}
