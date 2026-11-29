import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { RuntimeError } from "../core/errors.mjs";
import { JOURNAL_GRAPH_CONTRACT } from "./contracts.mjs";
import { runnerSynthesisCallUpperBound } from "./reading-first-port-adapter.mjs";
import { QUOTE_DATE_DEFAULTS, QUOTE_NUMERIC_DATE_ORDERS, QUOTE_UNIT_DEFAULTS, entryDateLine, firstDayOf, resolveEntryDate,
  splitQuoteUnitsInSlices, timeOrderRunInSlices } from "./quote-index.mjs";

const PAGE_BYTES = 4096;
const PAGE_PASSAGES = 40;
const READER_CHARACTERS = 60_000;
const digest = (text) => createHash("sha256").update(text).digest("hex");
// Use the source import's page ceiling for each kind of work, before making quote units.
const SOURCE_UNIT_LIMIT = JOURNAL_GRAPH_CONTRACT.source_defaults.file_max_pages;
// A full split window loses at most three bytes to alignment. It holds at least one UTF-16
// unit per three bytes, and the splitter advances by at least a third of those units.
const MIN_QUOTE_ADVANCE = Math.floor((QUOTE_UNIT_DEFAULTS.maximumBytes - 3) / 9) - 1;
// The date grammar treats horizontal spacing as a separator. Collapse runs before matching so
// adjacent optional spaces in the date patterns cannot repeatedly backtrack over the same run.
const uploadEntryLine = (line, options) => entryDateLine(line.replace(/[\s\p{Z}]+/gu, " "), options);

async function checkInventoryBounds(sources, check) {
  const counts = QUOTE_NUMERIC_DATE_ORDERS.map((numericOrder) =>
    ({ numericOrder, entries: 0, dates: 0, open: false, paragraphs: 0, pieces: 0, paragraphBytes: 0 }));
  const finishParagraph = (count) => {
    if (!count.paragraphBytes) return;
    count.paragraphs += 1;
    count.pieces += 1 + Math.ceil(Math.max(0, count.paragraphBytes - QUOTE_UNIT_DEFAULTS.maximumBytes) / MIN_QUOTE_ADVANCE);
    count.paragraphBytes = 0;
    if (count.paragraphs > SOURCE_UNIT_LIMIT) {
      throw new RuntimeError("This file has too many paragraphs to preview.", { code: "RUNNER_JOURNAL_FILE_INVALID" });
    }
    if (count.pieces > SOURCE_UNIT_LIMIT) {
      throw new RuntimeError("This file would make too many quote pieces to preview.", { code: "RUNNER_JOURNAL_FILE_INVALID" });
    }
  };
  let scanned = 0;
  for (const source of sources) {
    const separate = source.uncertain || source.noText || source.picture;
    if (separate) for (const count of counts) count.open = false;
    const { text } = source;
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      const line = text.slice(start, end);
      scanned += end - start + 1;
      start = end + 1;
      if (scanned >= 256 * 1024) {
        await setImmediate();
        check();
        scanned = 0;
      }
      const trimmed = line.trim();
      if (!trimmed) {
        for (const count of counts) finishParagraph(count);
        continue;
      }
      const lineBytes = Buffer.byteLength(line);
      for (const count of counts) {
        const heading = uploadEntryLine(line, { numericOrder: count.numericOrder });
        if (heading || !count.open) count.entries += 1;
        if (heading && heading.kind !== "weekday") count.dates += 1;
        count.open = true;
        if (count.entries > SOURCE_UNIT_LIMIT || count.dates > SOURCE_UNIT_LIMIT) {
          throw new RuntimeError("This file has too many entries or date lines to preview.", { code: "RUNNER_JOURNAL_FILE_INVALID" });
        }
        if (heading) finishParagraph(count);
        count.paragraphBytes += lineBytes + (count.paragraphBytes ? 1 : 0);
        if (heading && Buffer.byteLength(trimmed) <= QUOTE_UNIT_DEFAULTS.headingMaximumBytes) {
          count.paragraphBytes = Buffer.byteLength(trimmed);
          finishParagraph(count);
        }
      }
    }
    for (const count of counts) finishParagraph(count);
    if (separate) for (const count of counts) count.open = false;
  }
}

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
    groups.push({ text: bytes.subarray(firstByte(start), units[end - 1].end_byte).toString("utf8"), units: units.slice(start, end),
      joins_previous: start > 0 && units[start - 1].end_byte === firstByte(start) });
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

async function entriesOf(sources, numericOrder, check) {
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
  let budget;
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
    const { kept, days, budget: remaining } = await timeOrderRunInSlices(lines, check, budget);
    budget = remaining;
    for (const [index, line] of lines.entries()) {
      if (kept.has(index)) line.item.date = line.written?.from ?? days.get(index);
      else if (line.written) outOfOrder += 1;
    }
  }
  const days = new Set();
  let firstDate = null;
  let lastDate = null;
  let undatedEntries = 0;
  for (const { date } of entries) {
    if (!date) { undatedEntries += 1; continue; }
    if (firstDate === null || date < firstDate) firstDate = date;
    if (lastDate === null || date > lastDate) lastDate = date;
    if (date.length === 10) days.add(date);
  }
  const stats = { entries: entries.length, passages: sources.reduce((count, source) => count + source.units.length, 0),
    undatedEntries, firstDate, lastDate, writingDays: days.size,
    ambiguousDates: entries.filter((item) => item.line?.ambiguous).length, outOfOrder };
  return { entries, stats, numericOrder };
}

async function segment(sources, numericOrder, check) {
  const segmented = [];
  let budget;
  for (const source of sources) {
    const { units, remaining } = await splitQuoteUnitsInSlices({ representationId: source.representation_id,
      text: source.text, numericOrder, keepFinalWhitespace: true, readEntryLine: uploadEntryLine }, check, budget);
    budget = remaining;
    segmented.push({ ...source, units });
  }
  return segmented;
}

function exactEntry(entry) {
  return entry.parts.map(({ source, start, end }) => source.bytes.subarray(start, end).toString("utf8")).join("\n\n");
}

function joinCutPages(sources) {
  // Rejoin before splitting again, so a fragment at a hard cut can't become a date heading.
  const runs = [];
  for (const source of sources) {
    const previous = runs.at(-1);
    if (source.joins_previous && previous && !source.uncertain && !previous.source.uncertain) {
      previous.parts.push(source.text);
    } else {
      runs.push({ source, parts: [source.text] });
    }
  }
  return runs.map(({ source, parts }) => ({ ...source, text: parts.join("") }));
}

async function addMore(base, current, check) {
  const order = base.numericOrder ?? current.numericOrder;
  const sources = base.sources.map((source) => ({ ...source, bytes: Buffer.from(source.text, "utf8") }));
  const earlier = await entriesOf(await segment(sources, order, check), order, check);
  const entryDigest = (item) => digest(exactEntry(item).normalize("NFC").replace(/\s+/gu, " ").trim());
  const known = new Set(earlier.entries.map(entryDigest));
  const added = current.entries.filter((item) => !known.has(entryDigest(item)));
  return { added, previousPassages: earlier.stats.passages, counts: { existingEntries: current.entries.length - added.length, newEntries: added.length,
    earlyEntries: added.filter((item) => item.date && earlier.stats.lastDate && item.date < earlier.stats.lastDate).length } };
}

function summarizeReading(pages) {
  const sendable = pages.filter((page) => !page.unavailable && !page.heldBack).length;
  const synthesis = sendable === pages.length && sendable > 0;
  const calls = sendable + (synthesis ? runnerSynthesisCallUpperBound(sendable) : 0);
  return { pages: pages.length, unreadablePages: pages.filter((page) => page.unavailable).length,
    heldBackPages: pages.filter((page) => page.heldBack).length, calls,
    minimumSeconds: (sendable + Number(synthesis)) * 30, maximumSeconds: calls * 90 };
}

// Content stays private to the preview and its eventual reading. Only summary and date alternatives cross the HTTP boundary.
export async function inventoryJournalUpload(parsed, { base = null, heldBack = new Map(), holdCandidates = (digest) => [digest], questionFloor = 24, check = () => {} } = {}) {
  const pdf = parsed.source.format === "pdf";
  const sourceText = sourcesOf(parsed);
  const readings = {};
  const dateOrders = {};
  await checkInventoryBounds(sourceText, check);
  if (base) {
    base = { ...base, sources: joinCutPages(base.sources) };
    await checkInventoryBounds(base.sources, check);
  }
  check();
  const sources = sourceText.map((source) => ({ ...source, bytes: Buffer.from(source.text, "utf8") }));
  for (const numericOrder of QUOTE_NUMERIC_DATE_ORDERS) {
    if (numericOrder !== QUOTE_NUMERIC_DATE_ORDERS[0]) {
      await setImmediate();
      check();
    }
    const segmented = await segment(sources, numericOrder, check);
    const current = await entriesOf(segmented, numericOrder, check);
    const comparison = base ? await addMore(base, current, check) : null;
    const passageCount = comparison ? comparison.added.reduce((sum, item) => sum + item.passages.length, comparison.previousPassages) : current.stats.passages;
    let toRead = segmented;
    if (comparison) {
      const text = comparison.added.map(exactEntry).join("\n\n");
      toRead = await segment([{ representation_id: "representation:upload:add-more", text, bytes: Buffer.from(text, "utf8") }], numericOrder, check);
    }
    const pieces = pdf && !comparison ? toRead : toRead.flatMap((source) => passageGroups(source.units, source.bytes));
    const pages = pieces.map((piece, index) => {
      const unavailable = piece.picture ? "visual_pending" : piece.noText ? "source_unavailable"
        : piece.text.length > READER_CHARACTERS ? "reader_unavailable" : null;
      const heldBackDigest = !unavailable && heldBack.size > 0
        ? readingPageHoldDigests(piece.text, piece.units.map((unit) => unit.text)).flatMap(holdCandidates).find((sha256) => heldBack.has(sha256))
        : null;
      return { pageNumber: index + 1, text: piece.text, sha256: digest(piece.text), uncertain: piece.uncertain === true,
        unavailable, heldBack: heldBackDigest ? heldBack.get(heldBackDigest) : null,
        ...(piece.joins_previous ? { joins_previous: true } : {}) };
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

// Called only with the stored pages and observations verified against the signed reading.
export async function buildJournalUploadCopy({ store, caseId, reading, pages, observations }) {
  const [{ buildQuoteGeneration, QUOTE_INDEX_VERSION }, { persistGraphGeneration },
    { buildQuoteTermsFromGraph }, { buildReadingFirstFacetIndexes }] = await Promise.all([
    import("./quote-index.mjs"), import("./graph.mjs"), import("./quote-terms.mjs"), import("./reading-first-facets.mjs")
  ]);
  const generation = `${reading.token}:quotes:${QUOTE_INDEX_VERSION}-${reading.date_order.replace("_", "-")}`;
  const representations = pages.map((page) => ({
    representation_id: `reading-first:source:${page.pageNumber}`, text: page.text, page_number: page.pageNumber,
    parse_status: page.uncertain ? "partial" : "readable",
    ...(page.joins_previous ? { joins_previous: true } : {})
  }));
  const sourceRepresentations = Object.fromEntries(representations.map(({ representation_id, text }) => [representation_id, text]));
  const built = buildQuoteGeneration({ caseId, corpusId: reading.corpus_id, generation, originalObjectId: "reading-first:staging",
    mediaType: reading.media_type, representations, version: 4, dateOptions: { numericOrder: reading.date_order } });
  const facets = buildReadingFirstFacetIndexes({ built, observations, sourcePages: pages.map((page) => ({ page: page.pageNumber, text: page.text })) });
  const indexes = {
    quote_meta: built.quoteMeta, quote_months: built.quoteMonths, quote_terms: buildQuoteTermsFromGraph(built.graph),
    reading_terms: facets.readingTerms, reading_meta: facets.readingMeta
  };
  const persisted = await persistGraphGeneration({ corpusStore: store, graph: built.graph, sourceRepresentations,
    permittedUses: ["organize_search", "session_use"], extraIndexes: indexes, indexRepresentations: true });
  return { graph: built.graph, sourceRepresentations, extraIndexes: indexes, generation, manifestObjectId: persisted.manifest_object_id };
}
