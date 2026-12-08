import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JOURNAL_GRAPH_CONTRACT } from "../journal-import/contracts.mjs";

const parserDirectory = fileURLToPath(new URL("../journal-import/parsers", import.meta.url));
const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const childModule = new URL("../journal-import/parsers/parser-child.mjs", import.meta.url);
const zipModule = fileURLToPath(new URL("../core/zip.mjs", import.meta.url));
const dependencies = fileURLToPath(new URL("../../node_modules", import.meta.url));
const defaults = JOURNAL_GRAPH_CONTRACT.source_defaults;

// The route owns the same sandboxed child used by ordinary imports. Its one-use counting thread
// only starts once this child is gone and never has a process of its own to clean up.
export function parseJournalPreview(bytes, format, byteLimit, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(childModule, [], {
      execPath: process.execPath,
      execArgv: [
        "--max-old-space-size=512", "--permission",
        ...(format === "docx" ? [`--allow-fs-read=${zipModule}`] : []),
        `--allow-fs-read=${parserDirectory}`,
        `--allow-fs-read=${dependencies}`
      ],
      cwd: projectRoot,
      env: { NODE_NO_WARNINGS: "1" },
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
    const timer = setTimeout(stop, 30_000);
    timer.unref();
    signal.addEventListener("abort", stop, { once: true });
    child.once("message", (message) => { reply = message; });
    child.on("error", stop);
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      child.removeListener("error", stop);
      const result = reply;
      reply = undefined;
      if (!failed && code === 0 && result) {
        if (result.ok && result.result) {
          const { representations, pages } = result.result;
          resolve({ parsed: { representations, pages } });
        }
        else resolve({ kindMismatch: result.error?.code === "DOCX_KIND_MISMATCH" });
      } else {
        reject(new Error("Preview parsing failed."));
      }
    });
    try {
      child.send({
        inputPath: null, inputBytes: bytes, format, byteLimit,
        pageLimit: defaults.file_max_pages, imageLimit: 100_000,
        representationByteLimit: defaults.file_max_bytes * 2
      }, (error) => { if (error) stop(); });
    } catch {
      stop();
    }
  });
}
