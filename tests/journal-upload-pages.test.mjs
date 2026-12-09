import assert from "node:assert/strict";
import test from "node:test";
import { cutReadingPages, journalReadingPages } from "../src/journal-import/journal-upload.mjs";
import { splitQuoteUnits } from "../src/journal-import/quote-index.mjs";

const representationId = "representation:text:1";
function cut(text) {
  return journalReadingPages({ pages: [], representations: [{ representation_id: representationId, text }] });
}
for (const [language, first, second, word] of [
  ["English", "3 March 2020", "4 March 2020", "song"],
  ["French", "3 mars 2020", "4 mars 2020", "été"]
]) {
  test(language + " reading pages keep whole passages in byte order and move a late date to the next page", () => {
    const paragraph = word.repeat(Math.floor(720 / Buffer.byteLength(word)));
    const body = [first, paragraph, paragraph, paragraph, paragraph, paragraph, second, paragraph].join("\r\n\r\n");
    const units = (text) => splitQuoteUnits({ text, representationId });
    const pages = cut(body);
    assert.equal(pages.length, 2);
    assert.ok(pages[1].text.startsWith(second));
    assert.ok(pages.every((p) => Buffer.byteLength(p.text) <= 4096));
    assert.deepEqual(pages.flatMap((p) => units(p.text).map((u) => u.text)), units(body).map((u) => u.text));
    assert.deepEqual(pages.flatMap((p) => units(p.text).flatMap((u) => u.entry_line ? [u.entry_line.from] : [])),
      ["2020-03-03", "2020-03-04"]);
    assert.equal(pages[0].text, body.slice(0, body.indexOf(second)).trimEnd());
  });

  test(language + " cuts at 40 passages, at exactly 4096 bytes and before a late entry by passage count", () => {
    // Supply the quote spans directly to exercise boundaries beyond today's default 1600-byte segmentation.
    function fromPassages(passages, entryAt = -1) {
      let offset = 0;
      const units = passages.map((text, i) => {
        const start = offset;
        const end = start + Buffer.byteLength(text);
        offset = end + 1;
        return { start_byte: start, end_byte: end, entry_line: i === entryAt };
      });
      return cutReadingPages(passages.join("\n"), units);
    }
    const short = Array.from({ length: 41 }, (_, i) => word + i);
    assert.deepEqual(fromPassages(short), [short.slice(0, 40).join("\n"), short[40]]);
    assert.deepEqual(fromPassages(short, 30), [short.slice(0, 30).join("\n"), short.slice(30).join("\n")]);
    const exact = "x".repeat(4095 - Buffer.byteLength(word));
    assert.deepEqual(fromPassages([word, exact, word]), [word + "\n" + exact, word]);
    const large = "é".repeat(2049);
    assert.deepEqual(fromPassages([word, large, word]), [word, large, word]);
    const overReaderLimit = word.repeat(60_001);
    assert.deepEqual(fromPassages([word, overReaderLimit, word]), [word, overReaderLimit, word]);
  });
}
test("PDF pages retain parser numbers, text and visual boundaries even when a text page exceeds the reading-page cap", () => {
  const texts = [" é".repeat(3200), "", "An illustrated entry.", ""];
  const reps = texts.map((text, i) => ({ text, representation_id: "pdf" + i }));
  const pages = reps.map((r, i) => ({ ...r, page_number: i + 1, disposition: i === 0 ? "readable" : "visual_pending",
    image_inventory: i >= 2 ? [{}] : [] }));
  const result = journalReadingPages({ pages, source: { sha256: "a".repeat(64) }, representations: reps.reverse() });
  assert.deepEqual(result.map((p) => [p.page, p.text, p.required_modalities]),
    texts.map((t, i) => [i + 1, t, ["text", "text", "text+image", "image"][i]]));
});

test("refuse a skipped, duplicate, shuffled or non-integer parser page number", () => {
  for (const numbers of [[0], [2], [1, 3], [1, 1], [2, 1], [1, "2"]]) {
    const pages = numbers.map((page_number, i) => ({ page_number, representation_id: "page-" + i,
      disposition: "readable", image_inventory: [] }));
    const representations = pages.map((p) => ({ representation_id: p.representation_id, text: "Invented text." }));
    assert.throws(() => journalReadingPages({ pages, representations }), { code: "JOURNAL_READING_FIRST_INVENTORY_INCOMPLETE" });
  }
});
