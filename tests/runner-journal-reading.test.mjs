import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { journalRoleInstruction } from "../src/journal-import/provider-port.mjs";
import { journalSchema } from "../src/journal-import/contracts.mjs";
import { verifiedReadingFirstSynthesis } from "../src/journal-import/reading-first-runtime-gate.mjs";
import { journalReadingPages } from "../src/journal-import/journal-upload.mjs";
import { parseSourceFile } from "../src/journal-import/parsers/index.mjs";
import { previewCounts } from "../src/runner-trial/journal-preview-counts.mjs";
import { inventedPdf } from "./helpers/runner-journal-pdf.mjs";
import { runJournalReading } from "../src/runner-trial/journal-reading.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const token = "reading-" + "e".repeat(32);
const key = Buffer.alloc(32, 12);
const broken = (code) => Object.assign(new Error(code), { code });
function page(text, i) {
  return { text, page: i + 1, required_modalities: "text", source_page_sha256: hash(text) };
}
function answer(p) {
  if (!Object.hasOwn(p, "text")) return {
    schema_version: "1.0", provisional_longitudinal_summary: "A changing daily routine.",
    known_vs_new_reconciled: true, longitudinal_counterexamples_checked: true, meaningful_changes: [],
    source_evidence_refs: [...p.observations.map((o) => o.evidence_ref), ...p.prior_summaries.flatMap((o) => o.source_evidence_refs)]
  };
  return { reading: { schema_version: "1.0", page: p.page, source_page_sha256: p.source_page_sha256,
    source_read_complete: true, reviewed_modalities: "text", source_specific_understanding: "An invented entry.",
    exact_source_anchors: [{ exact_text: p.text.slice(0, 12), occurrence: 0 }],
    source_findings: [{ statement: "An invented finding.", required_qualifiers: [], anchor_indices: [0] }] }, marked_anchors: [] };
}
function fixture(reply = answer) {
  const calls = [], saved = [], progress = [];
  const worker = { async call(args) {
    calls.push(args);
    const value = await reply(JSON.parse(args.user), args);
    return { value, receipt: { provider: "openai", model: "fake-reader", session_id: "fake-thread-" + calls.length } };
  } };
  const run = (pages, options = {}) => runJournalReading({
    pages, worker, readingToken: token, attestationKey: key, persistEvidence(record) {
      saved.push(record);
      return { private_reference: record.private_reference };
    },
    signal: new AbortController().signal, onStatus: (s) => progress.push(s), ...options
  });
  return { run, calls, saved, progress };
}

test("30 pages, three batches and one higher summary verify for exactly the source, reading, key and page count", async () => {
  const privateSetup = { caseId: "case-SECRET-A", corpusId: "corpus-SECRET-B", label: "Person SECRET-C", filename: "SECRET-D.md" };
  const pages = Array.from({ length: 30 }, (_, i) => ({ ...privateSetup, ...page("Invented journal entry " + i, i) }));
  const f = fixture();
  const { result, status } = await f.run(pages);
  assert.equal(result.status, "SOURCE_SYNTHESIZED");
  const digest = hash(pages.map((p) => p.source_page_sha256).join(""));
  const binding = { sourceSha256: digest, generation: token, pageCount: 30, attestationKey: key, receiptJournal: result.receipt_journal };
  assert.equal(verifiedReadingFirstSynthesis(binding).reviewed_pages, 30);
  for (const change of [{ sourceSha256: hash("other") }, { generation: token + "a" }, { pageCount: 29 }, { attestationKey: Buffer.alloc(32) }])
    assert.throws(() => verifiedReadingFirstSynthesis({ ...binding, ...change }));
  assert.equal(f.saved.length, 31);
  assert.equal(status.callsMade, 34);
  assert.deepEqual([status.pagesRead, status.pagesNotRead, status.pagesToRead, status.currentPage], [30, 0, 0, null]);
  assert.ok(status.minutesSoFar >= 0);
  assert.equal(status.minutesLeft, 0);
  assert.equal(f.progress[0].minutesLeft, null);
  assert.ok(f.progress.some((s) => s.callsMade >= 3 && s.minutesLeft > 0));
  assert.ok(f.progress.some((s) => s.currentPage === 12 && s.pagesRead === 11 && s.pagesToRead === 19));
  assert.ok(!JSON.stringify(f.progress).includes("Invented"));
  const packets = f.calls.map((c) => JSON.parse(c.user));
  assert.deepEqual(packets.slice(0, 30).map((p) => p.text), pages.map((p) => p.text));
  assert.deepEqual(packets.slice(30).map((p) => [p.observations.length, p.prior_summaries.length]), [[12,0],[12,0],[6,0],[0,3]]);
  const common = ["protocol_version", "output_schema_id", "assigned_core_ids", "source_locators", "expected_generation", "controller_provenance_tag", "grant_purpose"];
  for (const [i, packet] of packets.entries()) {
    const call = f.calls[i];
    for (const sentinel of Object.values(privateSetup)) assert.ok(!JSON.stringify(call).includes(sentinel));
    const pageCall = i < 30;
    assert.deepEqual(Object.keys(packet).sort(), [...common, ...(pageCall ? ["page","source_page_sha256","text","required_modalities"] :
      ["observations","prior_summaries","review_scope","known_state"])].sort());
    assert.equal(packet.expected_generation, token);
    assert.ok(call.system.startsWith(journalRoleInstruction(call.stage)));
    const roleSchema = journalSchema(packet.output_schema_id);
    if (pageCall) {
      const { $schema, $id, ...reading } = roleSchema;
      assert.ok($schema && $id, "standalone checker retains both schema identifiers");
      assert.deepEqual(call.schema.properties.reading, reading);
      assert.ok(!Object.hasOwn(call.schema.properties.reading, "$schema"));
      assert.ok(!Object.hasOwn(call.schema.properties.reading, "$id"));
    } else {
      assert.deepEqual(call.schema, roleSchema);
    }
    if (!pageCall) {
      assert.equal(packet.known_state.case_history_comparison, "pending_separate_authorized_step");
      assert.ok(!call.user.includes("exact_source_anchors"));
    }
  }
});

test("only the producer's reading checks decide disposition; marks select verified occurrences including normalized source text", async () => {
  const text = "𐐀 Une vie. Une\nvie. Une\nvie.";
  const pages = [page(text, 0)];
  for (const [mark, expected] of [[[0], [{ start: text.lastIndexOf("Une"), end: text.length }]], [[], []],
    [[1], null], [[0, 1], null], [[0, 0], null], ["0", null], [undefined, null]]) {
    const f = fixture((p) => {
      const out = answer(p);
      if (out.reading) {
        out.reading.exact_source_anchors = [{ exact_text: "Une  vie.", occurrence: 2 }];
        if (mark === undefined) delete out.marked_anchors;
        else out.marked_anchors = mark;
      }
      return out;
    });
    const { result, marks } = await f.run(pages);
    assert.equal(result.counts.read, 1);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(marks[1], expected);
    assert.deepEqual(f.saved[0].mark, expected);
  }
  const f = fixture((p) => {
    const out = answer(p);
    out.reading.exact_source_anchors[0].exact_text = "absent quotation";
    out.marked_anchors = [0];
    return out;
  });
  const invalid = await f.run(pages);
  assert.deepEqual(invalid.status.notRead, [{ page: 1, reason: "reader_evidence_invalid" }]);
  assert.deepEqual(invalid.marks, {});
  assert.equal(f.saved.length, 0);
});

test("schema errors have two retries; a refusal and a plan limit are never retried", async () => {
  const pages = [page("Invented page.", 0)];
  for (const [reply, reason, calls] of [
    [() => ({ reading: { extra: true }, marked_anchors: [] }), "reader_output_invalid", 3],
    [() => { throw broken("PROVIDER_MALFORMED"); }, "reader_output_invalid", 3],
    [() => { throw broken("TIMEOUT"); }, "reader_unavailable", 3],
    [() => { throw broken("REFUSED"); }, "tool_refused", 1]
  ]) {
    const f = fixture(reply);
    const { status, result } = await f.run(pages);
    assert.deepEqual(status.notRead, [{ page: 1, reason }]);
    assert.equal(status.callsMade, calls);
    assert.equal(f.calls.length, calls);
    assert.equal(result.receipt_journal, null);
    assert.equal(f.saved.length, 0);
  }
  const denied = fixture(() => { throw broken("PLAN_LIMIT"); });
  await assert.rejects(denied.run(pages), { code: "PLAN_LIMIT" });
  assert.equal(denied.calls.length, 1);
  let tries = 0;
  const recovered = fixture((p) => ++tries < 3 ? {} : answer(p));
  assert.equal((await recovered.run(pages)).result.counts.read, 1);
  assert.equal(recovered.calls.length, 4);
});

test("a failed summary stops with every page kept; going on never sends a kept page", async () => {
  const pages = ["Invented words. Invented words.", "Autre histoire."].map(page);
  const f = fixture((p) => {
    if (!p.text) return {};
    const out = answer(p);
    if (p.page === 1) {
      out.reading.exact_source_anchors = [{ exact_text: "Invented words.", occurrence: 1 }];
      out.marked_anchors = [0];
    }
    return out;
  });
  await assert.rejects(f.run(pages), { code: "INVALID_STRUCTURED_OUTPUT" });
  assert.equal(f.calls.length, 5);
  assert.equal(f.saved.length, 2);
  const next = fixture();
  const { result, marks } = await next.run(pages, { keptReadings: f.saved });
  assert.equal(result.counts.read, 2);
  assert.equal(next.calls.length, 1);
  assert.equal(next.calls[0].stage, "source_synthesizer");
  assert.equal(next.saved.length, 1);
  assert.deepEqual(marks[1], [{ start: 16, end: 31 }]);
  await assert.rejects(next.run(pages, { keptReadings: f.saved, readingToken: "reading-" + "b".repeat(32) }), { code: "KEPT_READING_INVALID" });
});

test("a page answered before a failed keep goes to the worker again", async () => {
  const pages = ["Première entrée.", "Second invented entry."].map(page);
  const f = fixture();
  await assert.rejects(f.run(pages, { persistEvidence(record) {
    if (record.page === 2) throw broken("KEEP_FAILED");
    f.saved.push(record);
    return { private_reference: record.private_reference };
  } }), { code: "KEEP_FAILED" });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.saved.map((r) => r.page), [1]);
  const next = fixture();
  assert.equal((await next.run(pages, { keptReadings: f.saved })).result.status, "SOURCE_SYNTHESIZED");
  assert.deepEqual(next.calls.map((c) => JSON.parse(c.user).page), [2, undefined]);
});

test("visual, empty and overlong pages stay pending without a worker call in either language", async () => {
  for (const word of ["day", "été"]) {
    const f = fixture();
    const pages = [page(word.repeat(20_001), 0), page("", 1), { ...page("image", 2), required_modalities: "text+image" }];
    const { status } = await f.run(pages);
    assert.deepEqual(status.notRead, ["reader_unavailable", "source_unavailable", "visual_pending"].map((reason, i) => ({ page: i + 1, reason })));
    assert.equal(status.callsMade, 0);
    assert.deepEqual([status.pagesRead, status.pagesNotRead, status.pagesToRead], [0, 3, 0]);
  }
});

test("application entry points import neither the standalone reader nor its page cut", async () => {
  for (const dir of ["src/server", "src/cli", "apps/web", "scripts", "src/runner-trial"]) {
    const root = new URL("../" + dir + "/", import.meta.url);
    for (const file of await readdir(root, { recursive: true })) {
      if (!/\.(?:[cm]?js|tsx?)$/u.test(file) || (dir === "src/runner-trial" && file === "journal-reading.mjs")) continue;
      const source = await readFile(new URL(file, root), "utf8");
      assert.doesNotMatch(source, /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["'`][^"'`\n]*\bjournal-(?:reading|upload)\.mjs["'`]/u, dir + "/" + file);
    }
  }
});

test("a missing or wrong persistence receipt never attests the page or summary", async () => {
  for (const phase of ["page", "summary"]) {
    for (const acknowledgment of [undefined, { private_reference: "somewhere-else" }]) {
      const f = fixture();
      await assert.rejects(f.run([page("A synthetic entry.", 0)], {
        persistEvidence(record) {
          return (record.page ? "page" : "summary") === phase ? acknowledgment : { private_reference: record.private_reference };
        }
      }), { code: "JOURNAL_READING_FIRST_SOURCE_PERSISTENCE_FAILED" });
      assert.equal(f.calls.length, phase === "page" ? 1 : 2);
    }
  }
});

test("replay rebuilds a short verified quote even when its source whitespace expands beyond the schema limit", async () => {
  const text = "Un" + " ".repeat(1400) + "jour.";
  const f = fixture((p) => {
    const out = answer(p);
    if (out.reading) {
      out.reading.exact_source_anchors = [{ exact_text: "Un jour.", occurrence: null }];
      out.marked_anchors = [0];
    }
    return out;
  });
  const pages = [page(text, 0)];
  await f.run(pages);
  const next = fixture();
  const resumed = await next.run(pages, { keptReadings: [f.saved[0]] });
  assert.deepEqual(resumed.marks[1], [{ start: 0, end: text.length }]);
  assert.deepEqual(next.calls.map((call) => call.stage), ["source_synthesizer"]);
});

test("the reader sends both text pages of the preview's PDF, including the reading-order warning", async () => {
  const bytes = inventedPdf();
  const parsed = await parseSourceFile({ inputBytes: bytes, format: "pdf" });
  assert.equal(parsed.pages[3].reading_order.status, "review_required");
  const preview = previewCounts(parsed, "pdf", bytes.length);
  const f = fixture();
  const { status } = await f.run(journalReadingPages(parsed));
  assert.deepEqual(f.calls.map((call) => JSON.parse(call.user).page), [1, 4]);
  assert.equal(status.pagesRead, preview.readingPages - preview.unreadablePages);
});

test("settled reasons survive a later failed call and permanently held pages are never sent on resume", async () => {
  const pages = ["First invented page.", "Second invented page."].map(page);
  for (const code of ["PLAN_LIMIT", "ABORTED", "PROVIDER_FAILED", "CODEX_ACTION_TAKEN"]) {
    const f = fixture((p) => { if (p.page === 1) return {}; throw broken(code); });
    await assert.rejects(f.run(pages), { code });
    assert.deepEqual(f.calls.map((c) => JSON.parse(c.user).page), [1, 1, 1, 2]);
    const expected = [{ page: 1, reason: "reader_output_invalid" }];
    const last = f.progress.at(-1);
    assert.deepEqual(last.notRead, expected);
    assert.equal(last.currentPage, null);
    assert.ok(f.progress.every((s) => s.pagesNotRead === s.notRead.length));
    assert.deepEqual(f.progress.find((s) => s.currentPage === 2).notRead, expected);
    for (const reason of ["reader_output_invalid", "tool_refused"]) {
      const next = fixture();
      const heldBackPages = [{ page: 1, reason }];
      const { status } = await next.run(pages, { heldBackPages });
      assert.deepEqual(next.calls.map((c) => JSON.parse(c.user).page), [2]);
      assert.deepEqual(status.notRead, heldBackPages);
      assert.equal(status.pagesRead, 1);
    }
  }
});

test("schema answers and retryable worker failures exhaust independent budgets", async () => {
  for (const [sequence, reason] of [
    [["form", "form", "TIMEOUT", "form"], "reader_output_invalid"],
    [["TIMEOUT", "TIMEOUT", "form", "TIMEOUT"], "reader_unavailable"],
    [["form", "form", "TIMEOUT", "TIMEOUT", "good"], null],
    [["TIMEOUT", "TIMEOUT", "form", "form", "good"], null]
  ]) {
    let n = 0;
    const f = fixture((p) => {
      if (!p.text) return answer(p);
      const outcome = sequence[n++];
      if (outcome === "form") return {};
      if (outcome === "TIMEOUT") throw broken(outcome);
      return answer(p);
    });
    const { status } = await f.run([page("Invented entry.", 0)]);
    assert.equal(n, sequence.length);
    assert.deepEqual(status.notRead, reason ? [{ page: 1, reason }] : []);
    assert.equal(status.pagesRead, reason ? 0 : 1);
  }
});

test("throwing and rejecting progress observers cannot fail a reading or replace its actual error", async () => {
  for (const onStatus of [() => { throw broken("OBSERVER"); }, async () => { throw broken("OBSERVER"); }]) {
    const pages = [page("Invented words.", 0)];
    const f = fixture();
    assert.equal((await f.run(pages, { onStatus })).result.status, "SOURCE_SYNTHESIZED");
    const denied = fixture(() => { throw broken("PLAN_LIMIT"); });
    await assert.rejects(denied.run(pages, { onStatus }), { code: "PLAN_LIMIT" });
  }
});

test("a summary saved just before abort cannot collide with the next write-once attempt", async () => {
  const pages = [page("An invented morning.", 0)];
  const store = new Map();
  const controller = new AbortController();
  function writeOnce(record) {
    assert.ok(!store.has(record.private_reference), "evidence is written only once per key");
    store.set(record.private_reference, record);
    if (!record.page) controller.abort();
    return { private_reference: record.private_reference };
  }
  await assert.rejects(fixture().run(pages, { persistEvidence: writeOnce, signal: controller.signal }), { code: "ABORTED" });
  assert.equal(store.size, 2);
  const next = fixture();
  const { result } = await next.run(pages, { keptReadings: [...store.values()].filter((r) => r.page), persistEvidence: writeOnce });
  assert.equal(result.status, "SOURCE_SYNTHESIZED");
  assert.equal(store.size, 3);
  assert.deepEqual(next.calls.map((call) => call.stage), ["source_synthesizer"]);
  assert.ok(store.has(result.provisional_synthesis_ref));
});

test("a duplicate index with two available quotations invalidates only the mark", async () => {
  const f = fixture((p) => {
    const out = answer(p);
    if (out.reading) {
      out.reading.exact_source_anchors = ["First.", "Second."].map((exact_text) => ({ exact_text, occurrence: null }));
      out.marked_anchors = [0, 0];
    }
    return out;
  });
  const { marks, status } = await f.run([page("First. Second.", 0)]);
  assert.equal(status.pagesRead, 1);
  assert.equal(marks[1], null);
});
