import { createHash } from "node:crypto";
import { QUOTE_DATE_DEFAULTS, QUOTE_NUMERIC_DATE_ORDERS, firstDayOf, resolveEntryDate, splitQuoteUnits, timeOrderRun } from "./quote-index.mjs";

const PAGE_BYTES = 4096;
const PAGE_PASSAGES = 40;
const READER_CHARACTERS = 60_000;
const SUMMARY_BUNDLE = 12;
const digest = (text) => createHash("sha256").update(text).digest("hex");

export function readingPageHoldDigests(text, passages) {
  const normalized = (value) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" }).segment(text);
  const digests = passages.map((passage) => digest(normalized(passage)));
  for (const { segment } of sentences) {
    const sentence = normalized(segment);
    if ((sentence.match(/[\p{L}\p{N}]+(?:[’'-][\p{L}\p{N}]+)*/gu)?.length ?? 0) >= 4) digests.push(digest(sentence));
  }
  return digests;
}

function passageGroups(units, bytes) {
  const groups = [];
  const hasBom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
  const firstByte = (start) => start === 0 && hasBom ? 0 : units[start].start_byte;
  const size = (start, end) => units[end - 1].end_byte - firstByte(start);
  for (let start = 0; start < units.length;) {
    let end = start + 1;
    while (end < units.length && end - start < PAGE_PASSAGES && size(start, end + 1) <= PAGE_BYTES) end += 1;
    const quarter = firstByte(start) + size(start, end) * 0.75;
    for (let split = end - 1; split > start && units[split].start_byte >= quarter; split -= 1) {
      if (units[split].entry_line) end = split;
    }
    groups.push({ text: bytes.subarray(firstByte(start), units[end - 1].end_byte).toString("utf8"), units: units.slice(start, end) });
    start = end;
  }
  return groups;
}

function sourcesOf(parsed) {
  return parsed.representations.map(({ representation_id, text }, index) => {
    const page = parsed.pages[index];
    return { representation_id, text, noText: Boolean(page) && !text.trim(),
      picture: Boolean(page?.image_inventory.length),
      uncertain: page?.disposition === "review_required" };
  });
}

function entriesOf(sources, numericOrder) {
  const entries = [];
  const sections = [];
  let entry;
  let section = [];
  const boundary = () => {
    if (section.length) sections.push(section);
    section = [];
    entry = undefined;
  };
  for (const source of sources) {
    if (source.uncertain || source.noText || source.picture) boundary();
    for (const unit of source.units) {
      if (!entry || unit.entry_line) {
        entry = { line: unit.entry_line, passages: [], parts: [] };
        entries.push(entry);
        section.push(entry);
      }
      const last = entry.parts.at(-1);
      if (last?.source === source) last.end = unit.end_byte;
      else entry.parts.push({ source, start: unit.start_byte, end: unit.end_byte });
      entry.passages.push(unit);
    }
    if (source.uncertain || source.noText || source.picture) boundary();
  }
  boundary();
  // An uncertain page can have its own dates. Keep its date run separate from either neighbor.
  let outOfOrder = 0;
  for (const run of sections) {
    const lines = [];
    for (const item of run) {
      if (!item.line || item.line.kind === "weekday") continue;
      if (item.line.kind === "yearless") lines.push({ item, yearless: item.line });
      else {
        const { date } = resolveEntryDate(item.line, null);
        lines.push({ item, day: firstDayOf(date), written: date });
      }
    }
    const { kept, days } = timeOrderRun(lines);
    for (const [index, line] of lines.entries()) {
      if (kept.has(index)) line.item.date = line.written?.from ?? days.get(index);
      else if (line.written) outOfOrder += 1;
    }
  }
  const dates = entries.flatMap((item) => item.date ? [item.date] : []).sort();
  const stats = { entries: entries.length, passages: sources.reduce((count, source) => count + source.units.length, 0),
    undatedEntries: entries.length - dates.length, firstDate: dates[0] ?? null, lastDate: dates.at(-1) ?? null,
    writingDays: new Set(dates.filter((date) => date.length === 10)).size,
    ambiguousDates: entries.filter((item) => item.line?.ambiguous).length, outOfOrder };
  return { entries, stats, numericOrder };
}

function segment(sources, numericOrder) {
  return sources.map((source) => ({ ...source, units: splitQuoteUnits({ representationId: source.representation_id, text: source.text, numericOrder }) }));
}

function exactEntry(entry) {
  return entry.parts.map(({ source, start, end }) => source.bytes.subarray(start, end).toString("utf8")).join("\n\n");
}

function addMore(base, current) {
  const order = base.numericOrder ?? current.numericOrder;
  const earlier = entriesOf(segment(base.sources.map((source) => ({ ...source, bytes: Buffer.from(source.text, "utf8") })), order), order);
  const entryDigest = (item) => digest(exactEntry(item).normalize("NFC").replace(/\s+/gu, " ").trim());
  const known = new Set(earlier.entries.map(entryDigest));
  const added = current.entries.filter((item) => !known.has(entryDigest(item)));
  return { added, previousPassages: earlier.stats.passages, counts: { existingEntries: earlier.entries.length, newEntries: added.length,
    earlyEntries: added.filter((item) => item.date && earlier.stats.lastDate && item.date < earlier.stats.lastDate).length } };
}

function summarizeReading(pages) {
  const sendable = pages.filter((page) => !page.unavailable && !page.heldBack).length;
  const summaryCalls = sendable ? Math.ceil(sendable / SUMMARY_BUNDLE) : 0;
  return { pages: pages.length, unreadablePages: pages.filter((page) => page.unavailable).length,
    heldBackPages: pages.filter((page) => page.heldBack).length, calls: sendable + summaryCalls,
    minimumSeconds: sendable * 30, maximumSeconds: sendable * 90 };
}

// Content stays private to the preview and its eventual reading. Only summary and date alternatives cross the HTTP boundary.
export function inventoryJournalUpload(parsed, { base = null, heldBack = new Map(), questionFloor = 24 } = {}) {
  const pdf = parsed.source.format === "pdf";
  const sources = sourcesOf(parsed).map((source) => ({ ...source, bytes: Buffer.from(source.text, "utf8") }));
  const readings = {};
  const dateOrders = {};
  for (const numericOrder of QUOTE_NUMERIC_DATE_ORDERS) {
    const segmented = segment(sources, numericOrder);
    const current = entriesOf(segmented, numericOrder);
    const comparison = base ? addMore(base, current) : null;
    const passageCount = comparison ? comparison.added.reduce((sum, item) => sum + item.passages.length, comparison.previousPassages) : current.stats.passages;
    const toRead = comparison
      ? (() => {
        const text = comparison.added.map(exactEntry).join("\n\n");
        return segment([{ representation_id: "representation:upload:add-more", text, bytes: Buffer.from(text, "utf8") }], numericOrder);
      })()
      : segmented;
    const pieces = pdf && !comparison ? toRead : toRead.flatMap((source) => passageGroups(source.units, source.bytes));
    const pages = pieces.map((piece, index) => {
      const unavailable = piece.picture ? "visual_pending" : piece.noText ? "source_unavailable"
        : piece.text.length > READER_CHARACTERS ? "reader_unavailable" : null;
      const heldBackDigest = !unavailable && heldBack.size > 0
        ? readingPageHoldDigests(piece.text, piece.units.map((unit) => unit.text)).find((sha256) => heldBack.has(sha256))
        : null;
      return { pageNumber: index + 1, text: piece.text, sha256: digest(piece.text), uncertain: piece.uncertain === true,
        unavailable, heldBack: heldBackDigest ? heldBack.get(heldBackDigest) : null };
    });
    readings[numericOrder] = pages;
    dateOrders[numericOrder] = { ...current.stats, addMore: comparison?.counts ?? null,
      questionFloorMet: passageCount >= questionFloor, reading: summarizeReading(pages) };
  }
  const preferred = QUOTE_NUMERIC_DATE_ORDERS.reduce((choice, next) =>
    dateOrders[next].outOfOrder < dateOrders[choice].outOfOrder ? next : choice, QUOTE_DATE_DEFAULTS.numericOrder);
  return {
    readings,
    summary: { kind: parsed.source.format, bytes: parsed.source.byte_length, dateOrders, preferred,
      pdf: pdf ? { pages: sources.length, pagesWithoutText: sources.filter((source) => source.noText).length,
        pagesWithPictures: sources.filter((source) => source.picture).length,
        uncertainOrderPages: sources.filter((source) => source.uncertain).length } : null }
  };
}
