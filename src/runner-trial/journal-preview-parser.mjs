import { fork } from "node:child_process";
import { addAbortListener } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout, clearTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const childModule = new URL("./journal-preview-child.mjs", import.meta.url);
const zipModule = fileURLToPath(new URL("../core/zip.mjs", import.meta.url));
const contractsModule = new URL("../journal-import/contracts.mjs", import.meta.url);
const schemaDirectory = new URL("../../schemas/journal-import/", import.meta.url);
const readPermissions = Object.freeze([
  "./journal-preview-child.mjs", "./journal-preview-counts.mjs",
  "../journal-import/parsers", "../journal-import/quote-index.mjs", "../journal-import/graph.mjs",
  "../journal-import/contracts.mjs", "../journal-import/anchors.mjs", "../journal-import/lexical.mjs",
  "../core/errors.mjs", "../storage/private-journal-corpus.mjs", "../storage/journal-object-crypto.mjs",
  "../../node_modules"
].map((relative) => `--allow-fs-read=${fileURLToPath(new URL(relative, import.meta.url))}`));

async function schemaReadPermissions(signal) {
  // Read the trusted literal without loading contracts.mjs and compiling schemas on the request thread.
  const { promise: aborted, reject } = Promise.withResolvers();
  const subscription = addAbortListener(signal, () => reject(signal.reason));
  try {
    const source = await Promise.race([readFile(contractsModule, { encoding: "utf8", signal }), aborted]);
    const declaration = /^export const JOURNAL_SCHEMA_NAMES = Object\.freeze\((\[[^\]]*\])\);$/mu.exec(source);
    if (!declaration) throw new Error("Journal schema declaration is missing.");
    const names = JSON.parse(declaration[1]);
    if (!Array.isArray(names) || !names.length || !names.every((name) => typeof name === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name))) {
      throw new Error("Journal schema declaration is invalid.");
    }
    return ["contracts.json", ...names.map((name) => `${name}.schema.json`)]
      .map((name) => `--allow-fs-read=${fileURLToPath(new URL(name, schemaDirectory))}`);
  } finally {
    subscription[Symbol.dispose]();
  }
}

export async function runJournalPreviewChild(inputBytes, format, kind, byteLimit, signal) {
  signal.throwIfAborted();
  const schemaPermissions = await schemaReadPermissions(signal);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(childModule, [], {
      execPath: process.execPath,
      execArgv: [
        "--max-old-space-size=512", "--permission",
        ...(format === "docx" ? [`--allow-fs-read=${zipModule}`] : []),
        ...readPermissions, ...schemaPermissions
      ],
      cwd: projectRoot,
      env: {},
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced"
    });
    let reply;
    let failed = false;
    const stop = () => {
      if (failed) return;
      failed = true;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(stop, 60_000);
    timer.unref();
    signal.addEventListener("abort", stop, { once: true });
    child.once("message", (message) => { reply = message; });
    child.on("error", stop);
    // A message by itself cannot release the request. Wait for the process and its IPC to close.
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      child.removeListener("error", stop);
      const result = reply;
      reply = undefined;
      if (!failed && code === 0 && result) resolve(result);
      else reject(new Error("Preview processing failed."));
    });
    try {
      child.send({ inputBytes, format, kind, byteLimit }, (error) => { if (error) stop(); });
    } catch {
      stop();
    }
  });
}
