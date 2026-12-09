import { fork } from "node:child_process";
import { setTimeout, clearTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const childModule = new URL("./journal-preview-child.mjs", import.meta.url);
const zipModule = fileURLToPath(new URL("../core/zip.mjs", import.meta.url));
const readPermissions = Object.freeze([
  "./journal-preview-child.mjs", "./journal-preview-counts.mjs",
  "../journal-import/parsers", "../journal-import/quote-index.mjs", "../journal-import/graph.mjs",
  "../journal-import/contracts.mjs", "../journal-import/anchors.mjs", "../journal-import/lexical.mjs",
  "../core/errors.mjs", "../storage/private-journal-corpus.mjs", "../storage/journal-object-crypto.mjs",
  "../../schemas/journal-import", "../../node_modules"
].map((relative) => `--allow-fs-read=${fileURLToPath(new URL(relative, import.meta.url))}`));

export function runJournalPreviewChild(inputBytes, format, kind, byteLimit, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(childModule, [], {
      execPath: process.execPath,
      execArgv: [
        "--max-old-space-size=512", "--permission",
        ...(format === "docx" ? [`--allow-fs-read=${zipModule}`] : []),
        ...readPermissions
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
