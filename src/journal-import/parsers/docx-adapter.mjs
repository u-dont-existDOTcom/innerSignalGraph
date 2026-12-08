import { createHash } from "node:crypto";
import { readZipEntries } from "../../core/zip.mjs";

const DOCUMENT = "word/document.xml";
const MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const WORD = new Set(["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "http://purl.oclc.org/ooxml/wordprocessingml/main"]);
const COMPATIBILITY = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const OMITTED = new Set(["del", "delText", "moveFrom", "instrText", "delInstrText", "txbxContent", "drawing", "pict", "object", "hdr", "ftr", "comment", "footnote", "endnote"]);
const ENTITIES = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" });
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const invalid = (code = "DOCX_INVALID") => { throw Object.assign(new Error(code), { code }); };

function characters(value) {
  return value.replace(/&(?:([^&;]*);)?/gu, (_, name) => {
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
    const point = /^#x[0-9a-f]+$/iu.test(name) ? Number.parseInt(name.slice(2), 16)
      : /^#[0-9]+$/u.test(name) ? Number(name.slice(1)) : -1;
    if (point === 9 || point === 10 || point === 13 || (point >= 32 && point <= 0xD7FF)
      || (point >= 0xE000 && point <= 0xFFFD) || (point >= 0x10000 && point <= 0x10FFFF)) return String.fromCodePoint(point);
    return invalid("DOCX_XML_DECLARATION");
  });
}

function documentText(xml) {
  const token = /<!--[^]*?-->|<\?[^]*?\?>|<!\[CDATA\[[^]*?\]\]>|<\/[A-Za-z_][\w.:-]*\s*>|<[A-Za-z_][\w.:-]*(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/uy;
  const attribute = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/uy;
  const trailingSpace = /\s*\/?>$/uy;
  const stack = [];
  const parts = [];
  let root = false;
  let body = false;
  let cursor = 0;
  let paragraph = false;
  const write = (text) => {
    if (!text) return;
    if (paragraph && parts.length) parts.push("\n\n");
    paragraph = false;
    parts.push(text);
  };
  const close = () => {
    const frame = stack.pop();
    if (frame.removed) {
      parts.length = frame.partStart;
      paragraph = frame.priorBreak;
    }
    if (!frame.skip && frame.word && ((frame.local === "p" && !frame.joinNext) || frame.local === "tc")) paragraph = true;
  };
  while (cursor < xml.length) {
    token.lastIndex = cursor;
    const match = token.exec(xml);
    if (!match) return invalid(xml.startsWith("<!", cursor) ? "DOCX_XML_DECLARATION" : "DOCX_INVALID");
    cursor = token.lastIndex;
    const [raw] = match;
    const parent = stack.at(-1);
    if (raw.startsWith("<!--") || raw.startsWith("<?")) continue;
    if (raw.startsWith("<![CDATA[") || !raw.startsWith("<")) {
      const cdata = raw.startsWith("<![CDATA[");
      const content = cdata ? raw.slice(9, -3) : characters(raw);
      if (!parent && (cdata || content.trim())) return invalid();
      if (parent?.inText && !parent.skip) write(content);
      continue;
    }
    if (raw.startsWith("</")) {
      if (raw.slice(2, -1).trim() !== parent?.name) return invalid();
      close();
      continue;
    }
    const name = /^<([\w.:-]+)/u.exec(raw)[1];
    const empty = raw.endsWith("/>");
    const end = raw.length - (empty ? 2 : 1);
    const namespaces = new Map();
    const attributes = new Set();
    let at = name.length + 1;
    while (at < end) {
      attribute.lastIndex = at;
      const attr = attribute.exec(raw);
      if (!attr) {
        trailingSpace.lastIndex = at;
        if (trailingSpace.test(raw)) break;
        return invalid();
      }
      if (attribute.lastIndex > end || attributes.has(attr[1])) return invalid();
      at = attribute.lastIndex;
      attributes.add(attr[1]);
      const value = characters(attr[2] ?? attr[3]);
      if (attr[1] === "xmlns") namespaces.set("", value);
      else if (attr[1].startsWith("xmlns:")) namespaces.set(attr[1].slice(6), value);
    }
    const colon = name.indexOf(":");
    const prefix = colon < 0 ? "" : name.slice(0, colon);
    const local = name.slice(colon + 1);
    const uri = namespaces.get(prefix) ?? parent?.namespace(prefix);
    if ((prefix && !uri) || stack.length >= 256) return invalid();
    const word = WORD.has(uri);
    if (!parent) {
      if (root || !word || local !== "document") return invalid();
      root = true;
    }
    const isBody = stack.length === 1 && word && local === "body";
    if (isBody && body) return invalid();
    body ||= isBody;
    const inBody = isBody || parent?.inBody;
    const owner = stack.at(-2);
    if (word && parent?.word && !parent.skip && owner?.word) {
      const deletedRow = owner.local === "tr" && parent.local === "trPr" && (local === "del" || local === "moveFrom");
      const deletedCell = owner.local === "tc" && parent.local === "tcPr" && local === "cellDel";
      if (deletedRow || deletedCell) {
        owner.removed = true;
        owner.skip = true;
      }
      if ((local === "del" || local === "moveFrom") && parent.local === "rPr" && owner.local === "pPr") {
        const para = stack.at(-3);
        if (para?.word && para.local === "p") para.joinNext = true;
      }
    }
    const compatibility = uri === COMPATIBILITY;
    const choice = compatibility && local === "Choice" && parent?.alternateContent;
    const skipChoice = choice && parent.choiceSeen;
    if (choice) parent.choiceSeen = true;
    const skip = parent?.skip || (word && OMITTED.has(local)) || (compatibility && local === "Fallback") || skipChoice;
    const frame = { name, local, word, inBody, inText: inBody && word && local === "t", skip: !inBody && stack.length > 0 || skip,
      alternateContent: compatibility && local === "AlternateContent",
      namespace: (key) => namespaces.get(key) ?? parent?.namespace(key) };
    if (word && (local === "tr" || local === "tc")) {
      frame.partStart = parts.length;
      frame.priorBreak = paragraph;
    }
    if (!frame.skip && inBody && word) {
      if (local === "tab" && parent?.word && parent.local === "r") write("\t");
      if (local === "br" || local === "cr") write("\n");
    }
    stack.push(frame);
    if (empty) close();
  }
  if (stack.length || !body) return invalid();
  return parts.join("");
}

export function parseDocxFile({ inputBytes, byteLimit, representationByteLimit }) {
  const bytes = Buffer.from(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
  if (bytes.byteLength > byteLimit) return invalid("SOURCE_BYTE_LIMIT_EXCEEDED");
  if (bytes.length < 4 || bytes.readUInt32LE() !== 0x04034B50) return invalid("DOCX_KIND_MISMATCH");
  let document;
  try {
    document = readZipEntries(bytes, { maxEntries: 1000, onlyEntry: DOCUMENT }).get(DOCUMENT);
  } catch (error) {
    return invalid(error.cause?.code === "ERR_BUFFER_TOO_LARGE" ? "DOCX_ENTRY_TOO_LARGE" : "DOCX_INVALID");
  }
  if (!document) return invalid("DOCX_KIND_MISMATCH");
  let xml;
  try { xml = new TextDecoder("utf-8", { fatal: true }).decode(document); }
  catch { return invalid(); }
  const text = documentText(xml.replace(/\r\n?/gu, "\n"));
  const textBytes = Buffer.from(text, "utf8");
  if (textBytes.length > representationByteLimit) return invalid("SOURCE_REPRESENTATION_LIMIT_EXCEEDED");
  return {
    protocol_version: "1.0",
    parser: { adapter: "word-document-xml", version: "1.0", build: null },
    source: { format: "docx", mime_type: MIME, byte_length: bytes.length, sha256: digest(bytes) },
    pages: [],
    representations: [{ representation_id: "representation:docx:1", representation_version: 1, kind: "utf8_text",
      page_index: null, text, utf8_byte_length: textBytes.length, sha256: digest(textBytes) }],
    attachments: [],
    visual_pending: [],
    warnings: []
  };
}
