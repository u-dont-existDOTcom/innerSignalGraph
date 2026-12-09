import { createHash } from "node:crypto";
import { ValidationError } from "../core/errors.mjs";
import { splitQuoteUnits } from "./quote-index.mjs";

const PAGE_BYTES = 4096;
const PAGE_PASSAGES = 40;
const hash = (text) => createHash("sha256").update(text).digest("hex");

// Units are the quote index's ordered byte spans. Slice the source so that line endings,
// accents and whitespace between passages on the same page survive the cut.
export function cutReadingPages(text, units) {
  const bytes = Buffer.from(text);
  const pages = [];
  for (let first = 0; first < units.length;) {
    const start = units[first].start_byte;
    let end = first + 1;
    let entry = null;
    while (end < units.length && end - first < PAGE_PASSAGES && units[end].end_byte - start <= PAGE_BYTES) {
      if (units[end].entry_line &&
          (units[end].start_byte - start >= PAGE_BYTES * 0.75 || end - first >= PAGE_PASSAGES * 0.75)) entry = end;
      end += 1;
    }
    end = entry ?? end;
    pages.push(bytes.toString("utf8", start, units[end - 1].end_byte));
    first = end;
  }
  return pages;
}

export function journalReadingPages({ pages, representations, source }, numericOrder) {
  if (pages.length) {
    const byId = new Map(representations.map((rep) => [rep.representation_id, rep.text]));
    return pages.map((page, index) => {
      if (page.page_number !== index + 1) throw new ValidationError("Journal PDF page inventory is incomplete.", {
        code: "JOURNAL_READING_FIRST_INVENTORY_INCOMPLETE"
      });
      const text = byId.get(page.representation_id);
      const visual = page.image_inventory.length > 0;
      const modalities = visual ? (text.trim() ? "text+image" : "image") : "text";
      const digest = visual ? hash(JSON.stringify([source.sha256, page.page_number, page.representation_id])) : hash(text);
      return { page: page.page_number, text, source_page_sha256: digest, required_modalities: modalities };
    });
  }
  const texts = representations.flatMap(({ representation_id: representationId, text }) => {
    const units = splitQuoteUnits({ representationId, text, numericOrder });
    return units.length ? cutReadingPages(text, units) : [text];
  });
  return texts.map((text, i) => ({ page: i + 1, text, source_page_sha256: hash(text), required_modalities: "text" }));
}
