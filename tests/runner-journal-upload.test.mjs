import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { deflateRawSync } from "node:zlib";
import { createSubprocessRegistry } from "../src/core/subprocess.mjs";
import { createStoredZip, readZipEntries } from "../src/core/zip.mjs";
import { inventoryJournalUpload, readingPageHoldDigests } from "../src/journal-import/journal-upload.mjs";
import { timeOrderRun } from "../src/journal-import/quote-index.mjs";
import { parseSourceFile, sourceFormatForPath } from "../src/journal-import/parsers/index.mjs";
import { inventedParagraphs } from "./helpers/invented-journal.mjs";

const DOC = "word/document.xml";
const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const wordXml = (body) => `<w:document xmlns:w="${WORD}" xmlns:mc="${MC}"><w:body>${body}</w:body></w:document>`;
const entry = (name, text) => ({ name, data: Buffer.from(text) });
const wordZip = (body, ...other) => createStoredZip([entry(DOC, body), ...other]);
const parse = (inputBytes, format, options = {}) => parseSourceFile({ inputBytes, format, ...options });
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

test("the permission-restricted Word child reads the main document paragraphs, visible revisions and table cells only", async () => {
  const bytes = wordZip(wordXml(`
    <w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/><w:tab w:val="right" w:pos="1440"/></w:tabs></w:pPr>
      <w:r><w:t xml:space="preserve">Alpha &amp; </w:t><w:tab/><w:t>Bravo</w:t><w:br/><w:t>Charlie</w:t><w:cr/><w:t>Delta</w:t></w:r></w:p>
    <w:p><w:del><w:r><w:delText>DeletedPlanted</w:delText><w:t>DeletedRun</w:t></w:r></w:del>
      <w:moveFrom><w:r><w:t>MovedAwayPlanted</w:t></w:r></w:moveFrom>
      <w:ins><w:r><w:t>Inserted </w:t></w:r></w:ins><w:moveTo><w:r><w:t>moved in</w:t></w:r></w:moveTo>
      <w:r><w:instrText>FieldPlanted</w:instrText><w:t> &#x1F680;</w:t></w:r>
      <w:txbxContent><w:p><w:r><w:t>TextboxPlanted</w:t></w:r></w:p></w:txbxContent>
      <mc:Fallback><w:p><w:r><w:t>FallbackPlanted</w:t></w:r></w:p></mc:Fallback>
    </w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell One</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Cell Two</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:drawing><w:t>DrawingPlanted</w:t></w:drawing></w:p>
  `), entry("word/header1.xml", "<!DOCTYPE unread>HeaderPlanted"), entry("word/footer1.xml", "FooterPlanted"),
  entry("word/footnotes.xml", "FootnotePlanted"), entry("word/comments.xml", "CommentPlanted"));
  const parsed = await parse(bytes, "docx");
  const text = "Alpha & \tBravo\nCharlie\nDelta\n\nInserted moved in 🚀\n\nCell One\n\nCell Two";
  assert.equal(parsed.source.mime_type, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(parsed.source.sha256, sha256(bytes));
  assert.equal(parsed.representations[0].text, text);
  assert.equal(parsed.representations[0].sha256, sha256(text));
  assert.equal(parsed.parser.isolation.node_permission_model, true);
  assert.doesNotMatch(JSON.stringify(parsed), /Planted/u);

  // Namespace resolution also accepts a Word document whose generator uses another prefix.
  const renamed = await parse(wordZip(wordXml("<w:p><w:t>Invented</w:t></w:p>").replaceAll("w:", "different:").replace("xmlns:w=", "xmlns:different=")), "docx");
  assert.equal(renamed.representations[0].text, "Invented");
});

test("Word previews keep the journal command's existing PDF and text format routing", () => {
  assert.equal(sourceFormatForPath("/invented/Sample.PDF"), "pdf");
  assert.equal(sourceFormatForPath("/invented/Sample.DOCX"), "text");
});

const wordCell = (content) => `<w:tc><w:p>${content}</w:p></w:tc>`;
const wordRun = (content) => `<w:r><w:t>${content}</w:t></w:r>`;
for (const [name, rows, visible] of [
  ["a deleted row", `<w:tr><w:trPr><w:del/></w:trPr>${wordCell(wordRun("hidden"))}</w:tr>`, ""],
  ["a moved-from row", `<w:tr>${wordCell(wordRun("hidden"))}<w:trPr><w:moveFrom/></w:trPr></w:tr>`, ""],
  ["a wrapped moved-from row", `<w:moveFrom><w:tr>${wordCell(wordRun("hidden"))}</w:tr></w:moveFrom>`, ""],
  ["a deleted cell property", `<w:tr>${wordCell(wordRun("left"))}<w:tc><w:tcPr><w:cellDel/></w:tcPr>
    <w:p>${wordRun("hidden")}</w:p></w:tc>${wordCell(wordRun("right"))}</w:tr>`, "\n\nleft\n\nright"],
  ["a deleted cell property after its text", `<w:tr><w:tc><w:p>${wordRun("hidden")}</w:p>
    <w:tcPr><w:cellDel/></w:tcPr></w:tc>${wordCell(wordRun("right"))}</w:tr>`, "\n\nright"],
  ["an inserted cell property", `<w:tr><w:tc><w:tcPr><w:cellIns/></w:tcPr>
    <w:p>${wordRun("inserted cell")}</w:p></w:tc></w:tr>`, "\n\ninserted cell"],
  ["deleted cell content", `<w:tr>${wordCell(`<w:del>${wordRun("hidden")}</w:del>${wordRun("visible")}`)}</w:tr>`, "\n\nvisible"],
  ["moved-from cell content", `<w:tr>${wordCell(`<w:moveFrom>${wordRun("hidden")}</w:moveFrom>${wordRun("visible")}`)}</w:tr>`, "\n\nvisible"],
  ["inserted and moved-in rows", `<w:tr><w:trPr><w:ins/></w:trPr>${wordCell(wordRun("inserted"))}</w:tr>
    <w:moveTo><w:tr><w:trPr><w:moveTo/></w:trPr>${wordCell(wordRun("moved in"))}</w:tr></w:moveTo>`, "\n\ninserted\n\nmoved in"]
]) {
  test(`Word's table shows the correct text for ${name}`, async () => {
    const parsed = await parse(wordZip(wordXml(`<w:p>${wordRun("Before")}</w:p><w:tbl>${rows}</w:tbl><w:p>${wordRun("After")}</w:p>`)), "docx");
    assert.equal(parsed.representations[0].text, `Before${visible}\n\nAfter`);
  });
}

for (const [mark, separator] of [["del", ""], ["moveFrom", ""], ["ins", "\n\n"], ["moveTo", "\n\n"]]) {
  test(`Word keeps paragraph text and applies its ${mark} paragraph mark`, async () => {
    const parsed = await parse(wordZip(wordXml(`<w:p>${wordRun("Before")}</w:p>
      <w:p><w:pPr><w:rPr><w:${mark}/></w:rPr></w:pPr>${wordRun("First")}</w:p>
      <w:p>${wordRun("Second")}</w:p><w:p>${wordRun("After")}</w:p>`)), "docx");
    assert.equal(parsed.representations[0].text, `Before\n\nFirst${separator}Second\n\nAfter`);
  });
}

test("ZIP checks local names and methods even for entries skipped during selective extraction", async () => {
  const xml = wordXml("<w:p><w:t>Invented words.</w:t></w:p>");
  const makeZip = () => wordZip(xml, entry("word/comments.xml", "Ancillary"));
  const unrelated = 30 + DOC.length + Buffer.byteLength(xml);
  for (const [offset, value, error] of [
    [30, 0x78, /local file name/u],
    [8, 8, /local compression method/u],
    [unrelated + 30, 0x78, /local file name/u],
    [unrelated + 8, 8, /local compression method/u]
  ]) {
    const bytes = makeZip();
    bytes[offset] = value;
    assert.throws(() => readZipEntries(bytes, { includeEntry: (name) => name === DOC }), error);
    await assert.rejects(parse(bytes, "docx"), { code: "DOCX_INVALID" });
  }
});

test("the running Word and text children restrict reads, reject writes, and block network loaders and globals", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "journal-parser-probe-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const fork = childProcess.fork;
  let format;
  childProcess.fork = (module, args, options) => {
    const probe = path.join(directory, `${format}.mjs`);
    return fork(probe, args, { ...options, execArgv: [...options.execArgv, `--allow-fs-read=${probe}`,
      "--report-on-signal", "--report-on-fatalerror", "--report-uncaught-exception", `--report-directory=${directory}`,
      "--report-filename=parser-report.json"] });
  };
  syncBuiltinESMExports();
  try {
    for (format of ["docx", "text"]) {
      const parsers = new URL("../src/journal-import/parsers/", import.meta.url);
      const file = (name) => JSON.stringify(new URL(name, parsers).href);
      await fs.writeFile(path.join(directory, `${format}.mjs`), `
        import ${file("parser-child.mjs")};
        import { readFileSync, writeFileSync } from "node:fs";
        import { createRequire } from "node:module";
        import assert from "node:assert/strict";
        try {
          const read = (url) => readFileSync(new URL(url));
          assert.equal(process.report.reportOnSignal, false);
          assert.equal(process.report.reportOnFatalError, false);
          assert.equal(process.report.reportOnUncaughtException, false);
          assert.equal(process.report.directory, "");
          assert.ok(read(${file(`${format}-adapter.mjs`)}).length);
          assert.ok(read(${file("network-guard.mjs")}).length);
          for (const denied of [${file("pdfjs-adapter.mjs")}, ${file("../../../node_modules/pdfjs-dist/package.json")},
              ${file("../../../package.json")}${format === "text" ? `, ${file("../../core/zip.mjs")}` : ""}]) {
            assert.throws(() => read(denied), { code: "ERR_ACCESS_DENIED" });
          }
          ${format === "docx" ? `assert.ok(read(${file("../../core/zip.mjs")}).length);` : ""}
          assert.throws(() => writeFileSync(${JSON.stringify(path.join(directory, "denied-write"))}, "Invented"), { code: "ERR_ACCESS_DENIED" });
          const require = createRequire(import.meta.url);
          for (const name of ["net", "tls", "http", "https", "http2", "dgram", "dns", "dns/promises",
              "_http_client", "_http_agent", "_http_common", "_http_incoming", "_http_outgoing", "_http_server"]) {
            for (const specifier of [name, "node:" + name]) {
              await assert.rejects(import(specifier), /PARSER_NETWORK_MODULE_BLOCKED/, specifier);
              assert.throws(() => require(specifier), /PARSER_NETWORK_MODULE_BLOCKED/, specifier);
              assert.throws(() => process.getBuiltinModule(specifier), /PARSER_NETWORK_MODULE_BLOCKED/, specifier);
            }
          }
          assert.equal(process.getBuiltinModule("node:fs").readFileSync, readFileSync);
          assert.throws(() => process.binding("tcp_wrap"), { code: "ERR_ACCESS_DENIED" });
          assert.throws(() => fetch(), /PARSER_NETWORK_ACCESS_BLOCKED/);
          assert.throws(() => new WebSocket("ws://127.0.0.1"), /PARSER_NETWORK_ACCESS_BLOCKED/);
          const signalSeen = new Promise((resolve) => process.once("SIGUSR2", resolve));
          process.kill(process.pid, "SIGUSR2");
          await signalSeen;
        } catch (error) {
          await process.send({ ok: false, error: { code: "SANDBOX_PROBE_FAILED" } });
          process.exit(1);
        }
      `);
      const input = format === "docx" ? wordZip(wordXml(`<w:p>${wordRun("Invented")}</w:p>`)) : Buffer.from("Invented");
      assert.equal((await parse(input, format)).representations[0].text, "Invented");
    }
    await assert.rejects(fs.stat(path.join(directory, "denied-write")), { code: "ENOENT" });
    await assert.rejects(fs.stat(path.join(directory, "parser-report.json")), { code: "ENOENT" });
  } finally {
    childProcess.fork = fork;
    syncBuiltinESMExports();
  }
});

function deflatedDocument(text, declaredSize = Buffer.byteLength(text)) {
  const data = Buffer.from(text);
  const stored = createStoredZip([entry(DOC, text)]);
  const compressed = deflateRawSync(data);
  const local = Buffer.from(stored.subarray(0, 30 + DOC.length));
  const central = Buffer.from(stored.subarray(local.length + data.length, -22));
  const end = Buffer.from(stored.subarray(-22));
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(declaredSize, 22);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(declaredSize, 24);
  end.writeUInt32LE(local.length + compressed.length, 16);
  return Buffer.concat([local, compressed, central, end]);
}

test("Word rejects DTDs, custom entities, encryption, invalid packages, a thousand and one entries and inflated size lies", async () => {
  const xml = wordXml("<w:p><w:t>Invented words.</w:t></w:p>");
  const encrypted = wordZip(xml);
  const central = encrypted.readUInt32LE(encrypted.length - 6);
  encrypted.writeUInt16LE(1, central + 8);
  const compressed = deflatedDocument(xml);
  assert.equal((await parse(compressed, "docx")).representations[0].text, "Invented words.");
  const unrelated = wordZip(xml, entry("word/comments.xml", "Discarded"));
  // The checksum of the second entry is wrong, so extracting that entry would be observable.
  unrelated[30 + DOC.length + Buffer.byteLength(xml) + 30 + "word/comments.xml".length] ^= 1;
  assert.equal((await parse(unrelated, "docx")).representations[0].text, "Invented words.");
  const falselySmall = deflatedDocument(xml, 1);
  // The inflation fails at its output cap, before the post-inflation size comparison.
  assert.throws(() => readZipEntries(falselySmall), /cannot inflate/u);
  const extras = Array.from({ length: 1000 }, (_, index) => entry(`word/extra-${index}.xml`, ""));
  for (const [bytes, code] of [
    [wordZip("<!DOCTYPE x [<!ENTITY placeholder 'No'>]>" + xml), "DOCX_XML_DECLARATION"],
    [wordZip("<!ENTITY placeholder 'No'>" + xml), "DOCX_XML_DECLARATION"],
    [wordZip(wordXml("<w:p><w:t>&placeholder;</w:t></w:p>")), "DOCX_XML_DECLARATION"],
    [wordZip(wordXml("<w:p><w:t>Out of order</w:p></w:t>")), "DOCX_INVALID"],
    [createStoredZip([entry("word/header1.xml", xml)]), "DOCX_KIND_MISMATCH"],
    [encrypted, "DOCX_INVALID"],
    [falselySmall, "DOCX_INVALID"],
    [wordZip(xml, ...extras), "DOCX_INVALID"]
  ]) await assert.rejects(parse(bytes, "docx"), { code });
  assert.equal((await parse(wordZip(xml, ...extras.slice(1)), "docx")).representations[0].text, "Invented words.");
  await assert.rejects(parse(wordZip(xml), "docx", { representationByteLimit: 4 }), { code: "SOURCE_REPRESENTATION_LIMIT_EXCEEDED" });
});

function syntheticPdf() {
  const stream = (bytes, extra = "") => `<< /Length ${Buffer.byteLength(bytes)} ${extra} >>\nstream\n${bytes}\nendstream`;
  const page = (contents, extra = "") => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> ${extra} >> /Contents ${contents} 0 R >>`;
  const lines = (text, y = 600) => `BT /F1 12 Tf 20 ${y} Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 4 /Kids [4 0 R 6 0 R 8 0 R 11 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    page(5), stream(lines("March 20, 2020") + "\n" + lines("Invented continuation.", 580)),
    page(7), stream(""),
    page(9, "/XObject << /Img 10 0 R >>"), stream(lines("Invented next.") + "\nq 5 0 0 5 20 20 cm /Img Do Q"),
    stream("010203>", "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode"),
    page(12), stream(lines("Invented lower first.", 100) + "\n" + lines("Invented upper second.", 700))
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(text);
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

test("PDF keeps each native page once and counts empty, pictured and uncertain pages without carrying dates across them", async () => {
  const parsed = await parse(syntheticPdf(), "pdf");
  const { summary, readings } = await inventoryJournalUpload(parsed);
  assert.deepEqual(summary.pdf, { pages: 4, pagesWithoutText: 1, pagesWithPictures: 1, uncertainOrderPages: 1 });
  assert.deepEqual(readings.month_first.map((page) => [page.pageNumber, page.unavailable, page.uncertain]), [
    [1, null, false], [2, "source_unavailable", false], [3, "visual_pending", false], [4, null, true]
  ]);
  assert.equal(summary.dateOrders.month_first.entries, 3);
  assert.equal(summary.dateOrders.month_first.undatedEntries, 2);
  assert.deepEqual(summary.dateOrders.month_first.reading, { pages: 4, unreadablePages: 2, heldBackPages: 0, calls: 2, minimumSeconds: 60, maximumSeconds: 180 });
});

test("preview counts a page's Unicode code points and sizes text cuts in UTF-8 bytes", async () => {
  const text = "🌳".repeat(60_000);
  const parsed = { source: { format: "pdf", byte_length: 500 },
    representations: [text, `${text}🌿`].map((page, index) => ({ representation_id: `invented:unicode:${index}`, text: page })),
    pages: [{ image_inventory: [] }, { image_inventory: [] }] };
  const { readings } = await inventoryJournalUpload(parsed);
  assert.deepEqual(readings.month_first.map((page) => page.unavailable), [null, "reader_unavailable"]);

  const paragraphs = ["🌳", "🌿", "🌱"].map((character) => character.repeat(350));
  const utf8Text = paragraphs.join("\n\n");
  const upload = await inventoryJournalUpload(await parse(Buffer.from(utf8Text), "text"));
  const resultPages = upload.readings.month_first.map(({ text: page }) => page);
  assert.equal(upload.summary.bytes, 4204);
  assert.deepEqual(resultPages.map((page) => Buffer.byteLength(page)), [2802, 1400]);
  assert.equal(resultPages.join("\n\n") === utf8Text, true);
});

test("preview call estimates include each synthesis level only when every page can be read", async () => {
  const pages = Array.from({ length: 5 }, () => ({ image_inventory: [] }));
  const representations = pages.map((_, index) => ({ representation_id: `invented:estimate:${index}`, text: "Invented words." }));
  const parsed = { source: { format: "pdf", byte_length: 500 }, representations, pages };
  const { summary } = await inventoryJournalUpload(parsed);
  assert.deepEqual(summary.dateOrders.month_first.reading, { pages: 5, unreadablePages: 0, heldBackPages: 0, calls: 11, minimumSeconds: 180, maximumSeconds: 990 });
});

test("text reading cuts only between passages, respects bytes, passage and last-quarter limits, retains the BOM, and tallies held-back pages and question floor", async () => {
  const paragraphs = inventedParagraphs({ size: 26 }).map((paragraph) => `${paragraph} This invented passage ends after a marker visible only in its source text.`);
  const text = "\uFEFF" + paragraphs.join("\n\n");
  const parsed = await parse(Buffer.from(text), "text");
  const refusal = readingPageHoldDigests(paragraphs[0], [paragraphs[0]])[0];
  const { summary, readings } = await inventoryJournalUpload(parsed, { heldBack: new Map([[refusal, "tool_refused"]]) });
  const pages = readings.month_first;
  assert.equal(pages[0].text.startsWith("\uFEFF"), true);
  assert.ok(pages.length > 1);
  assert.ok(pages.every((page) => Buffer.byteLength(page.text) <= 4096 && sha256(page.text) === page.sha256));
  assert.equal(pages.map((page) => page.text).join("\n\n"), text);
  assert.equal(pages[0].heldBack, "tool_refused");
  assert.equal(summary.dateOrders.month_first.questionFloorMet, true);
  assert.deepEqual(summary.dateOrders.month_first.reading, { pages: pages.length, unreadablePages: 0, heldBackPages: 1,
    calls: pages.length - 1, minimumSeconds: (pages.length - 1) * 30, maximumSeconds: (pages.length - 1) * 90 });
  const short = await inventoryJournalUpload(await parse(Buffer.from("A tiny invented journal."), "text"));
  assert.equal(short.summary.dateOrders.month_first.questionFloorMet, false);

  const headings = Array.from({ length: 65 }, (_, index) => `## 2020-01-${String(index % 28 + 1).padStart(2, "0")}`);
  const headingPages = (await inventoryJournalUpload(await parse(Buffer.from(headings.join("\n\n")), "text"))).readings.month_first;
  assert.ok(headingPages.length >= 2);
  assert.ok(headingPages.every((page) => page.text.split("\n\n").length <= 40));
  assert.ok(headingPages[0].text.split("\n\n").length < 40, "a date in the last quarter causes an earlier cut");
  assert.equal(headingPages.map(({ text }) => text).join("\n\n"), headings.join("\n\n"));
});

test("preview recognizes a keyed holdback without exposing its fingerprint", async () => {
  const text = "Invented words that were held back.";
  const keyed = (digest) => createHmac("sha256", "invented-key").update(digest).digest("hex");
  const refusal = keyed(readingPageHoldDigests(text, [text])[0]);
  const input = await parse(Buffer.from(text), "text");
  const { summary } = await inventoryJournalUpload(input, { heldBack: new Map([[refusal, "tool_refused"]]),
    holdCandidates: (digest) => [keyed(digest), digest] });
  assert.equal(summary.dateOrders.month_first.reading.heldBackPages, 1);
  assert.ok(!JSON.stringify(summary).includes(refusal));
});

test("Add more counts whole entries across pages, compares normalized copies, and sends only the new entries to the reading inventory", async () => {
  const base = { sources: [
    { representation_id: "x:first", text: "Date: January 1, 2020\n\nInvented café" },
    { representation_id: "x:second", text: "continued.\n\nDate: May 4, 2020\n\nInvented May." }
  ] };
  const text = "Date: January 1, 2020\n\nInvented cafe\u0301   continued.\n\nDate: February 5, 2020\n\nNew early text.\n\nDate: June 1, 2020\n\nNew late text.";
  const parsed = await parse(Buffer.from(text), "text");
  const { summary, readings } = await inventoryJournalUpload(parsed, { base });
  assert.deepEqual(summary.dateOrders.month_first.addMore, { existingEntries: 1, newEntries: 2, earlyEntries: 1 });
  assert.doesNotMatch(readings.month_first[0].text, /cafe|continued/u);
  assert.match(readings.month_first[0].text, /New early text[\s\S]+New late text/u);
});

test("the second date reading yields to scheduled server work even for a small preview", async () => {
  const parsed = await parse(Buffer.from("3/4/2020\n\nAn invented passage."), "text");
  let otherWork = false;
  const scheduled = new Promise((resolve) => setImmediate(() => { otherWork = true; resolve(); }));
  try {
    const inventory = await inventoryJournalUpload(parsed);
    assert.equal(otherWork, true);
    assert.equal(inventory.summary.dateOrders.month_first.firstDate, "2020-03-04");
    assert.equal(inventory.summary.dateOrders.day_first.firstDate, "2020-04-03");
  } finally { await scheduled; }
});

test("segmentation yields more than once per date order for short undated paragraphs below the limit", async () => {
  const parsed = await parse(Buffer.from("Invented.\n\n".repeat(10_000)), "text");
  let turns = 0;
  let pending;
  const count = () => { turns += 1; pending = setImmediate(count); };
  pending = setImmediate(count);
  try {
    const inventory = await inventoryJournalUpload(parsed);
    assert.equal(inventory.summary.dateOrders.month_first.entries, 1);
    assert.ok(inventory.summary.dateOrders.month_first.passages > 1);
    assert.ok(turns >= 4, `only ${turns} event loop turns ran during both date orders`);
  } finally {
    clearImmediate(pending);
  }
});
test("long spacing in a source line cannot stall the preview's date reader", () => {
  const result = childProcess.spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { inventoryJournalUpload } from "./src/journal-import/journal-upload.mjs";
    const padding = " ".repeat(40_000);
    const text = padding + "Invented prologue.\\n\\n" + padding + "3/4/2020\\n\\nInvented dated passage.";
    const parsed = { source: { format: "text", byte_length: Buffer.byteLength(text) },
      representations: [{ representation_id: "invented:spacing", text }], pages: [] };
    const { summary } = await inventoryJournalUpload(parsed);
    assert.equal(summary.dateOrders.month_first.firstDate, "2020-03-04");
    assert.equal(summary.dateOrders.month_first.entries, 2);
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

test("the date reader reconstructs its retained run without inserting at the front of an array", () => {
  const front = Array.prototype.unshift;
  Array.prototype.unshift = () => assert.fail("rebuilding the date run must not shift its suffix");
  let result;
  try {
    result = timeOrderRun(Array.from({ length: 1_000 }, () => ({ day: "2020-04-03", written: { precision: "day" } })));
  } finally { Array.prototype.unshift = front; }
  assert.equal(result.kept.size, 1_000);
  assert.deepEqual([...result.kept].slice(0, 3), [0, 1, 2]);
});

test("the real parser child is killed on abort and its invocation allows no write", async () => {
  const fork = childProcess.fork;
  let exit;
  childProcess.fork = (...args) => {
    const options = args[2];
    assert.ok(options.execArgv.includes("--permission"));
    assert.ok(options.execArgv.every((arg) => !arg.startsWith("--allow-fs-write")));
    const child = fork(...args);
    exit = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
    return child;
  };
  syncBuiltinESMExports();
  try {
    const controller = new AbortController();
    const reason = new Error("Synthetic stop");
    const run = parse(Buffer.from("Invented parser input."), "text", { signal: controller.signal });
    controller.abort(reason);
    await assert.rejects(run, (error) => error === reason);
    assert.equal(await exit, "SIGKILL");
  } finally {
    childProcess.fork = fork;
    syncBuiltinESMExports();
  }
});

test("a parser that replies but stays alive is reaped before the parent returns its result", { timeout: 5000 }, async () => {
  const fork = childProcess.fork;
  let child;
  childProcess.fork = (module, args, options) => {
    child = fork(module, args, {
      ...options,
      execArgv: ["--eval", "process.on('message', () => { process.send({ok:true,result:{parser:{}, marker:'invented'}}); setInterval(() => {}, 1000); });"]
    });
    return child;
  };
  syncBuiltinESMExports();
  try {
    const parsed = await parse(Buffer.from("Invented parser input."), "text", { timeoutMs: 1500 });
    assert.equal(parsed.marker, "invented");
    assert.equal(child.signalCode, "SIGKILL");
    assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
  } finally {
    child?.kill("SIGKILL");
    childProcess.fork = fork;
    syncBuiltinESMExports();
  }
});


test("the shared registry drains a case's real parser child before returning", { timeout: 5000 }, async () => {
  const registry = createSubprocessRegistry();
  const fork = childProcess.fork;
  const parsers = [];
  childProcess.fork = (...args) => {
    const child = fork(...args);
    const send = child.send.bind(child);
    const parser = { child };
    // Keep the real sandboxed process waiting for its input until the drain has run.
    child.send = (...message) => { parser.resume = () => send(...message); };
    parsers.push(parser);
    return child;
  };
  syncBuiltinESMExports();
  const run = (caseId) => registry.run({ caseId, kind: "preview" },
    () => parse(Buffer.from("Invented parser input."), "text"));
  const stopped = run("case-a");
  const continuing = run("case-b");
  void stopped.catch(() => {});
  void continuing.catch(() => {});
  try {
    assert.equal(parsers.length, 2);
    await registry.drain({ caseId: "case-a" });
    assert.equal(parsers[0].child.signalCode, "SIGKILL");
    assert.equal(parsers[1].child.signalCode, null);
    await assert.rejects(stopped, { code: "RUNNER_SUBPROCESS_STOPPED" });
    parsers[1].resume();
    assert.equal((await continuing).representations[0].text, "Invented parser input.");
  } finally {
    childProcess.fork = fork;
    syncBuiltinESMExports();
    await registry.drain();
  }
});

test("file preview inventory works with generation, graph and word-list builders replaced by throwing functions", () => {
  // A fresh module graph lets the test guard each builder without replacing the segmentation functions.
  const result = childProcess.spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { registerHooks } from "node:module";
    const guarded = new Map([
      [new URL("./src/journal-import/quote-index.mjs", import.meta.url).href, ["buildQuoteGeneration"]],
      [new URL("./src/journal-import/graph.mjs", import.meta.url).href, ["adaptExtractionToGraph", "buildGraphIndexes", "persistGraphGeneration"]],
      [new URL("./src/journal-import/word-forms.mjs", import.meta.url).href, ["formsReadingTokens"]]
    ]);
    const prefix = "guarded-builder:";
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        const url = prefix + result.url;
        return guarded.has(result.url) && context.parentURL !== url ? { url, shortCircuit: true } : result;
      },
      load(url, context, nextLoad) {
        if (!url.startsWith(prefix)) return nextLoad(url, context);
        const original = url.slice(prefix.length);
        const denied = guarded.get(original).map((name) => "export function " + name + "() { throw Error('Preview tried to build an index'); }");
        return { format: "module", source: ["export * from " + JSON.stringify(original) + ";", ...denied].join(" "), shortCircuit: true };
      }
    });
    const { inventoryJournalUpload } = await import("./src/journal-import/journal-upload.mjs");
    const text = "Date: 17 May 2020\\n\\nAn invented passage in a local preview.";
    const parsed = { source: { format: "text", byte_length: Buffer.byteLength(text) },
      representations: [{ representation_id: "invented:preview", text }], pages: [] };
    const inventory = await inventoryJournalUpload(parsed);
    if (inventory.summary.dateOrders.month_first.entries !== 1) throw Error("Preview didn't run");
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});
