import "./network-guard.mjs";

process.report.reportOnSignal = false;
process.report.reportOnFatalError = false;
process.report.reportOnUncaughtException = false;
process.report.directory = "";

let handled = false;
let terminating = false;

function failure(error) {
  return { ok: false, error: { code: typeof error?.code === "string" ? error.code : "PARSER_FAILED" } };
}

function deliver(message) {
  if (typeof process.send !== "function" || !process.connected) return Promise.reject(new Error("PARSER_IPC_UNAVAILABLE"));
  return new Promise((resolve, reject) => {
    process.send(message, (error) => error ? reject(error) : resolve());
  });
}

function finish(exitCode = 0) {
  terminating = true;
  process.exitCode = exitCode;
  if (process.connected) process.disconnect();
}

process.on("message", async (message) => {
  if (handled) return;
  handled = true;
  try {
    if (!message || typeof message !== "object") throw Object.assign(new Error("PARSER_REQUEST_INVALID"), { code: "PARSER_REQUEST_INVALID" });
    let result;
    switch (message.format) {
      case "pdf": result = await (await import("./pdfjs-adapter.mjs")).parsePdfFile(message); break;
      case "docx": result = await (await import("./docx-adapter.mjs")).parseDocxFile(message); break;
      case "text": result = await (await import("./text-adapter.mjs")).parseUtf8File(message); break;
      case "sealed_copy_preflight": {
        const { parseJournalCopyPlaintext, dryRunJournalCopy } = await import("../journal-copy.mjs");
        const bundle = parseJournalCopyPlaintext(message.inputBytes);
        try { result = { bundle, shardTargetBytes: await dryRunJournalCopy(bundle, message.caseId) }; }
        catch { throw Object.assign(new Error("The journal copy cannot be built."), { code: "JOURNAL_COPY_BUILD_INVALID" }); }
        break;
      }
      default: throw Object.assign(new Error("SOURCE_FORMAT_UNSUPPORTED"), { code: "SOURCE_FORMAT_UNSUPPORTED" });
    }
    await deliver({ ok: true, result });
  } catch (error) {
    try { await deliver(failure(error)); }
    catch { process.exitCode = 1; }
  } finally { finish(process.exitCode ?? 0); }
});

async function fatal(error) {
  if (terminating) return;
  try { await deliver(failure(error)); }
  catch { /* The parent will observe the non-zero exit. */ }
  finally { finish(1); }
}

process.on("uncaughtException", (error) => {
  void fatal(error);
});
process.on("unhandledRejection", (error) => {
  void fatal(error);
});
