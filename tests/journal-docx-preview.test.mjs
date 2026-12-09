import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { crc32, createStoredZip, readZipEntries } from "../src/core/zip.mjs";
import { parseSourceFile, sourceFormatForPath, sourceParserCapabilities } from "../src/journal-import/parsers/index.mjs";
import { splitQuoteUnits } from "../src/journal-import/quote-index.mjs";

const main = "word/document.xml";
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const compatibility = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const document = (body) => `<w:document xmlns:w="${word}" xmlns:mc="${compatibility}"><w:body>${body}</w:body></w:document>`;
const run = (text) => `<w:r><w:t>${text}</w:t></w:r>`;
const paragraph = (text) => `<w:p>${run(text)}</w:p>`;
const zip = (xml, entries = []) => createStoredZip([{ name: main, data: xml }, ...entries]);
const parse = (inputBytes, options = {}) => parseSourceFile({ inputBytes, format: "docx", ...options });

function deflatedDocument(xml, advertisedSize = Buffer.byteLength(xml)) {
  const plain = Buffer.from(xml);
  const archive = zip(deflateRawSync(plain));
  const central = archive.readUInt32LE(archive.length - 6);
  // The test archive has a single record. Supply the CRC, method and size fields of a deflated entry.
  archive.writeUInt16LE(8, 8);
  archive.writeUInt16LE(8, central + 10);
  archive.writeUInt32LE(crc32(plain), 14);
  archive.writeUInt32LE(crc32(plain), central + 16);
  archive.writeUInt32LE(advertisedSize, 22);
  archive.writeUInt32LE(advertisedSize, central + 24);
  return archive;
}

function documentWithDataDescriptor(xml) {
  const archive = zip(xml);
  const central = archive.readUInt32LE(archive.length - 6);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  archive.copy(descriptor, 4, 14, 26);
  archive.fill(0, 14, 26);
  archive.writeUInt16LE(archive.readUInt16LE(6) | 0x0008, 6);
  archive.writeUInt16LE(archive.readUInt16LE(central + 8) | 0x0008, central + 8);
  archive.writeUInt32LE(central + descriptor.length, archive.length - 6);
  return Buffer.concat([archive.subarray(0, central), descriptor, archive.subarray(central)]);
}

test("the permission-restricted Word parser returns only the body text in reading order", async () => {
  const xml = document(`
    ${paragraph("Date: 4 April 2020")}
    <w:p>
      ${run("Kept &amp; ")}
      <w:del>${run("DELETED")}<w:r><w:delText>DELETED_FIELD</w:delText></w:r></w:del>
      <w:r><w:delText>STANDALONE_DELETION</w:delText><w:instrText>FIELD_INSTRUCTION</w:instrText></w:r>
      <w:moveFrom>${run("MOVED_AWAY")}</w:moveFrom>
      <w:ins>${run("inserted")}</w:ins>
      <w:r><w:tab/><w:t>tabbed</w:t><w:br/><w:t>break</w:t><w:cr/><w:t>return</w:t></w:r>
      <w:moveTo>${run(" moved in")}</w:moveTo>
      <w:r><w:drawing><w:txbxContent>${paragraph("DRAWING_BOX")}</w:txbxContent></w:drawing></w:r>
      <w:txbxContent>${paragraph("STANDALONE_BOX")}</w:txbxContent>
      <mc:AlternateContent><mc:Fallback>${run("FALLBACK")}</mc:Fallback></mc:AlternateContent>
      <w:footnoteReference w:id="1"/><w:commentReference w:id="1"/>
    </w:p>
    <w:tbl><w:tr><w:tc>${paragraph("Cell one")}</w:tc><w:tc>${paragraph("Cell two")}</w:tc></w:tr></w:tbl>
  `);
  const result = await parse(zip(xml, [
    { name: "word/header1.xml", data: paragraph("HEADER") },
    { name: "word/footer1.xml", data: paragraph("FOOTER") },
    { name: "word/footnotes.xml", data: paragraph("FOOTNOTE") },
    { name: "word/comments.xml", data: paragraph("COMMENT") },
    { name: "word/media/photo.png", data: "PICTURE" }
  ]));
  assert.equal(result.parser.isolation.node_permission_model, true);
  assert.equal(result.parser.isolation.network_modules_blocked, true);
  assert.equal(result.source.mime_type, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(result.representations.length, 1);
  assert.equal(result.representations[0].text,
    "Date: 4 April 2020\n\nKept & inserted\ttabbed\nbreak\nreturn moved in\n\nCell one\n\nCell two");
  assert.deepEqual(result.pages, []);
});

test("Word preview opens only word/document.xml", async () => {
  const ignored = "CONTENT_NOT_TO_OPEN";
  const archive = zip(document(paragraph("Journal body")), [{ name: "word/header1.xml", data: ignored }]);
  // Make the ignored entry's CRC invalid. Inspecting its contents would make the entire read fail.
  archive[archive.indexOf(ignored)] ^= 0x01;
  const result = await parse(archive);
  assert.equal(result.representations[0].text, "Journal body");
  await assert.rejects(parse(createStoredZip([{ name: "word/header1.xml", data: ignored }])), {
    code: "DOCX_KIND_MISMATCH"
  });
});

test("Word reads only the first choice in each alternate rendering", async () => {
  const alternate = (first, second) => `
    <mc:AlternateContent>
      <mc:Choice Requires="w">${first}</mc:Choice>
      <mc:Choice Requires="w">${second}</mc:Choice>
      <mc:Fallback>${paragraph("Fallback text")}</mc:Fallback>
    </mc:AlternateContent>`;
  const firstDay = paragraph("Date: 4 April 2020");
  const nextDay = paragraph("Date: 5 April 2020");
  const xml = document(alternate(
    firstDay + paragraph("A single rendering") + alternate(nextDay, nextDay + paragraph("Nested duplicate")),
    firstDay + paragraph("Alternate duplicate")
  ));
  const result = await parse(zip(xml));
  const representation = result.representations[0];
  assert.equal(representation.text, "Date: 4 April 2020\n\nA single rendering\n\nDate: 5 April 2020");
  const units = splitQuoteUnits({ representationId: representation.representation_id, text: representation.text });
  assert.equal(units.filter((unit) => unit.entry_line).length, 2);
});

test("Word preview refuses document type and entity declarations in the real child", async () => {
  const xml = document(paragraph("Journal body"));
  await assert.rejects(parse(zip(`<!DOCTYPE w:document>${xml}`)), { code: "DOCX_XML_DECLARATION" });
  await assert.rejects(parse(zip(`<!ENTITY local 'journal'>${xml}`)), { code: "DOCX_XML_DECLARATION" });
  await assert.rejects(parse(zip(document(paragraph("&custom;")))), { code: "DOCX_XML_DECLARATION" });
});

test("Word preview admits 1,000 ZIP entries and refuses 1,001", async () => {
  const parts = Array.from({ length: 999 }, (_, index) => ({ name: `word/part${index}.xml`, data: "" }));
  const xml = document(paragraph("Journal body"));
  const result = await parse(zip(xml, parts));
  assert.equal(result.representations[0].text, "Journal body");
  await assert.rejects(parse(zip(xml, [...parts, { name: "one-too-many.xml", data: "" }])), { code: "DOCX_INVALID" });
});

test("Word preview bounds the advertised entry size and stops inflation at the claimed length", async () => {
  const xml = document(paragraph("Journal body"));
  const result = await parse(deflatedDocument(xml));
  assert.equal(result.representations[0].text, "Journal body");
  await assert.rejects(parse(deflatedDocument(xml, 32 * 1024 * 1024 + 1)), { code: "DOCX_INVALID" });
  await assert.rejects(parse(deflatedDocument(xml, 1)), { code: "DOCX_ENTRY_TOO_LARGE" });
});

test("Word preview checks local ZIP CRC, sizes and descriptor flag against the directory", async () => {
  const xml = document(paragraph("Journal body"));
  for (const offset of [14, 18, 22]) {
    const archive = zip(xml);
    archive.writeUInt32LE(archive.readUInt32LE(offset) === 0 ? 1 : 0, offset);
    await assert.rejects(parse(archive), { code: "DOCX_INVALID" });
    assert.equal(readZipEntries(archive).get(main).toString(), xml);
  }

  const archive = documentWithDataDescriptor(xml);
  const result = await parse(archive);
  assert.equal(result.representations[0].text, "Journal body");
  const central = archive.readUInt32LE(archive.length - 6);
  archive.writeUInt16LE(archive.readUInt16LE(central + 8) & ~0x0008, central + 8);
  await assert.rejects(parse(archive), { code: "DOCX_INVALID" });
  assert.equal(readZipEntries(archive).get(main).toString(), xml);
});

test("Word preview keeps the ordinary file import formats and is available only for bytes", async () => {
  assert.equal(sourceFormatForPath("journal.docx"), "text");
  assert.deepEqual(Object.keys(sourceParserCapabilities().formats).sort(), ["pdf", "text"]);
  await assert.rejects(parseSourceFile({ inputPath: fileURLToPath(import.meta.url), format: "docx" }), {
    code: "SOURCE_FORMAT_UNSUPPORTED"
  });
});

test("the real Word parser child adds exactly one file permission to the bytes parser", async (t) => {
  const { fork } = childProcess;
  const flags = [];
  const spy = t.mock.method(childProcess, "fork", (module, args, options) => {
    flags.push(options.execArgv);
    return fork(module, args, options);
  });
  syncBuiltinESMExports();
  try {
    await parseSourceFile({ inputBytes: Buffer.from("Journal body"), format: "text" });
    await parse(zip(document(paragraph("Journal body"))));
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  const [text, word] = flags;
  const zipRead = `--allow-fs-read=${fileURLToPath(new URL("../src/core/zip.mjs", import.meta.url))}`;
  assert.ok(text.includes("--permission"));
  assert.ok(!text.includes(zipRead));
  assert.deepEqual(word.filter((flag) => !text.includes(flag)), [zipRead]);
  assert.deepEqual(word.filter((flag) => flag !== zipRead), text);
});
