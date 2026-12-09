import "../journal-import/parsers/network-guard.mjs";

process.once("message", async ({ inputBytes, format, kind, byteLimit }) => {
  let reply;
  try {
    const { JOURNAL_GRAPH_CONTRACT: { source_defaults: limits } } = await import("../journal-import/contracts.mjs");
    const parse = format === "pdf"
      ? (await import("../journal-import/parsers/pdfjs-adapter.mjs")).parsePdfFile
      : format === "docx"
        ? (await import("../journal-import/parsers/docx-adapter.mjs")).parseDocxFile
        : (await import("../journal-import/parsers/text-adapter.mjs")).parseUtf8File;
    const parsed = await parse({
      inputBytes, byteLimit, pageLimit: limits.file_max_pages,
      imageLimit: 100_000, representationByteLimit: limits.file_max_bytes * 2
    });
    const { previewCounts } = await import("./journal-preview-counts.mjs");
    reply = { counts: previewCounts(parsed, kind, inputBytes.byteLength) };
  } catch (error) {
    reply = { code: error?.code === "DOCX_KIND_MISMATCH" ? "DOCX_KIND_MISMATCH" : "PREVIEW_FAILED" };
  }
  process.send(reply, (error) => {
    if (error) process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
});
