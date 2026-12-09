import * as reader from "../journal-import/quote-index.mjs";

const PAGE_BYTES = 4096;
const PAGE_PASSAGES = 40;
// The source reader limits a page's text length (reading-first-port-adapter.mjs).
const READER_PAGE_CHARACTERS = 60_000;

function readingPageCount(units) {
  let pages = 0;
  let start = 0;
  while (start < units.length) {
    const offset = units[start].start_byte;
    let end = start + 1;
    let breakAt = null;
    while (end < units.length && end - start < PAGE_PASSAGES && units[end].end_byte - offset <= PAGE_BYTES) {
      if (units[end].entry_line && (units[end].start_byte - offset >= PAGE_BYTES * 0.75 || end - start >= PAGE_PASSAGES * 0.75)) {
        breakAt = end;
      }
      end += 1;
    }
    start = breakAt ?? end;
    pages += 1;
  }
  return pages;
}

function summarizeDates(sections, timeOrderRun) {
  let entries = 0;
  let undatedEntries = 0;
  let ambiguousDates = 0;
  let backward = 0;
  let previousDay = null;
  let firstDate = null;
  let lastDate = null;
  const daysWithWriting = new Set();

  for (const section of sections) {
    const dated = [];
    for (const { line, writing } of section) {
      if (line?.ambiguous) ambiguousDates += 1;
      if (line?.kind === "yearless") {
        dated.push({ yearless: { month: line.month, day: line.day }, writing });
      } else if (line?.kind === "date" || line?.kind === "year") {
        const written = line.kind === "date" ? line : { from: String(line.year), precision: "year" };
        const day = written.precision === "day" ? written.from : written.precision === "month" ? `${written.from}-01` : `${written.from}-01-01`;
        dated.push({ day, written, writing });
      }
    }
    const { kept, days } = timeOrderRun(dated);
    entries += section.length;
    undatedEntries += section.length - kept.size;
    for (const [index, entry] of dated.entries()) {
      if (entry.day) {
        if (previousDay !== null && entry.day < previousDay) backward += 1;
        previousDay = entry.day;
      }
      if (!kept.has(index)) continue;
      const date = entry.written?.from ?? days.get(index);
      if (firstDate === null || date < firstDate) firstDate = date;
      if (lastDate === null || date > lastDate) lastDate = date;
      if (entry.writing && date.length === 10) daysWithWriting.add(date);
    }
  }
  return { entries, undatedEntries, ambiguousDates, firstDate, lastDate, writingDays: daysWithWriting.size, backward };
}

const WRITING = /[\p{L}\p{Nd}]/u;
// Keep the ordinary clock format in sync with TIME in quote-index.mjs:98.
const DATE_LINE_TIME = /^(?:(?:at|à)[\s\p{Z}]+)?\d{1,2}(?:[:.h]\d{2}|h)(?:[\s\p{Z}]*[ap]\.?m\.?)?(?![\p{L}\p{M}\p{N}])/iu;
const ISO_DATE_LINE_TIME = /^T(?:\d{1,2}:\d{2}(?::\d{2})?|\d{2}(?:\d{2}(?:\d{2})?)?)(?:[.,]\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?(?![\p{L}\p{M}\p{N}])/iu;

function entryHasWriting(text, line, entryDateLine, numericOrder) {
  if (!line) return WRITING.test(text);

  // A quote heading can include its date and some prose. Find the first complete prefix
  // the existing reader recognizes as this entry's date, using the reader's NFC form.
  const normalizedText = text.normalize("NFC");
  const dateBoundaries = /[\p{L}\p{M}\p{N}]+?(?=T\d|[^\p{L}\p{M}\p{N}]|$)|[^\p{L}\p{M}\p{N}]/giu;
  for (const match of normalizedText.matchAll(dateBoundaries)) {
    const end = match.index + match[0].length;
    if (end === normalizedText.length) break;
    const prefix = entryDateLine(normalizedText.slice(0, end), { numericOrder });
    if (prefix?.kind !== line.kind || prefix.from !== line.from || prefix.year !== line.year
      || prefix.month !== line.month || prefix.day !== line.day) continue;
    const remainder = normalizedText.slice(end).replace(/^[\s\p{Z}\p{P}]*/u, "");
    const clock = /^T\d/iu.test(remainder) ? ISO_DATE_LINE_TIME : DATE_LINE_TIME;
    return WRITING.test(remainder.replace(clock, ""));
  }
  return false;
}

function scanJournal({ representations, pages }, numericOrder, { splitQuoteUnits, entryDateLine, timeOrderRun }) {
  const sections = [];
  let section = [];
  let entry = null;
  let passages = 0;
  let readingPages = pages.length;
  for (const { representation_id: representationId, text, page_index: index } of representations) {
    const page = pages[index];
    if (page && page.disposition !== "readable") {
      // A page with an incomplete reading can hide an entry boundary or a year.
      if (section.length) sections.push(section);
      section = [];
      entry = null;
    }
    const units = splitQuoteUnits({ representationId, text, numericOrder });
    passages += units.length;
    if (!pages.length) readingPages += readingPageCount(units);
    for (const { entry_line: line, text: unitText } of units) {
      if (line || !entry) {
        entry = { line, writing: entryHasWriting(unitText, line, entryDateLine, numericOrder) };
        section.push(entry);
      } else {
        entry.writing ||= WRITING.test(unitText);
      }
    }
    if (page && page.disposition !== "readable") {
      if (section.length) sections.push(section);
      section = [];
      entry = null;
    }
  }
  if (section.length) sections.push(section);
  return { ...summarizeDates(sections, timeOrderRun), passages, readingPages, numericOrder };
}

export function previewCounts(parsed, kind, sizeBytes) {
  const monthFirst = scanJournal(parsed, reader.QUOTE_DATE_DEFAULTS.numericOrder, reader);
  const dayFirst = monthFirst.ambiguousDates ? scanJournal(parsed, "day_first", reader) : monthFirst;
  const { backward, numericOrder, ...counts } = dayFirst.backward < monthFirst.backward ? dayFirst : monthFirst;

  let unreadablePages = 0;
  let pdfCounts = {};
  if (kind === "pdf") {
    const overlongPages = new Set(parsed.representations
      .filter(({ text }) => text.length > READER_PAGE_CHARACTERS)
      .map(({ page_index }) => page_index));
    let pdfPagesWithoutText = 0;
    let pdfPagesWithPictures = 0;
    let pdfPagesReadingOrderReview = 0;
    for (const page of parsed.pages) {
      const noText = page.warnings.includes("no_native_text");
      const pictures = page.image_inventory.length > 0;
      if (noText) pdfPagesWithoutText += 1;
      if (pictures) pdfPagesWithPictures += 1;
      if (noText || pictures || overlongPages.has(page.page_index)) unreadablePages += 1;
      if (page.reading_order.status === "review_required") pdfPagesReadingOrderReview += 1;
    }
    pdfCounts = { pdfPages: parsed.pages.length, pdfPagesWithoutText, pdfPagesWithPictures, pdfPagesReadingOrderReview };
  }
  const readablePages = counts.readingPages - unreadablePages;
  const readingCalls = readablePages + Math.ceil(readablePages / 12);
  return {
    kind, sizeBytes, ...counts, numericDateOrder: numericOrder.replace("_", "-"),
    coldTestPossible: counts.passages >= 24,
    unreadablePages, readingCalls, readingSecondsMin: readablePages * 30, readingSecondsMax: readablePages * 90, ...pdfCounts
  };
}
