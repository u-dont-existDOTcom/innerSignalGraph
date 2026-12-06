import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { parseSync } from "vite";
import { projectRunnerEpoch, requireEpochView } from "../src/runner-trial/epoch-view.mjs";
import { currentKeptPlan, earlierTurnsInConversation, hasExpiredKeptPlan, keepPlanBasis, keptPlanNeverAllowed } from "../src/runner-trial/kept-plan.mjs";

const CASE = "invented-epoch-case";
const BEFORE = { revision: "old-consent", generation: null };
const AFTER = { revision: "new-consent", generation: null };
const STALE = "invented text from an earlier epoch";

function turn(id, binding, extra = {}) {
  return {
    id, exchange_id: `exchange-${id}`, user_turn_id: `user-${id}`, assistant_turn_id: `assistant-${id}`,
    ...(binding ? { journal_reply_binding: binding } : {}), inbound: { exact_text: `message-${id}` },
    ...extra
  };
}

test("the epoch view removes old turns and their model locators, and sets aside only published answers for display", () => {
  const current = turn("current", AFTER, { current_candidate_id: "current-draft", provisional: { exact_text: STALE, journal_reply_binding: BEFORE } });
  const stored = {
    runtime_turns: [
      turn("shown", BEFORE, { delivery: { exact_text: `shown ${STALE}` }, runner_published_at: "2026-11-25T00:00:00.000Z" }),
      turn("not-shown", BEFORE, { delivery: { exact_text: `unpublished ${STALE}` }, runner_published_at: null, current_candidate_id: "old-draft" }),
      turn("legacy", null, { delivery: { exact_text: `legacy ${STALE}` } }),
      turn("different-delete-generation", { ...AFTER, generation: "prior-delete" }),
      current
    ],
    runner_kept_plans: [{ runtime_turn_id: "shown", lines: [STALE] }, { runtime_turn_id: current.id, lines: ["current plan"] }],
    raw_transcript: [{ id: "user-shown", text: STALE }, { id: "assistant-shown", text: STALE }, { id: current.user_turn_id, text: "current input" }],
    candidate_responses: [{ id: "old-draft", exact_text: STALE }, { id: current.current_candidate_id, exact_text: "current draft" }],
    response_evidence_snapshots: [
      { owner: { kind: "runtime_turn", runtime_turn_id: "shown" }, source_items: [{ exact_excerpt: STALE }] },
      { owner: { kind: "runtime_turn", runtime_turn_id: current.id }, source_items: [] }
    ]
  };
  const view = requireEpochView(projectRunnerEpoch(CASE, stored, AFTER));
  assert.deepEqual(view.runtime_turns, [{ ...current, provisional: null }]);
  assert.deepEqual(view.history, [
    { exchangeId: "exchange-shown", answer: `shown ${STALE}` },
    { exchangeId: "exchange-legacy", answer: `legacy ${STALE}` }
  ]);
  assert.deepEqual(view.raw_transcript.map(({ id }) => id), [current.user_turn_id]);
  assert.deepEqual(view.candidate_responses.map(({ id }) => id), [current.current_candidate_id]);
  assert.deepEqual(view.response_evidence_snapshots.map(({ owner }) => owner.runtime_turn_id), [current.id]);
  assert.deepEqual(view.runner_kept_plans.map(({ runtime_turn_id }) => runtime_turn_id), [current.id]);
  const { history, ...live } = view;
  assert.equal(JSON.stringify(live).includes(STALE), false);
});

test("individual crisis, checker, and protective restrictions carry over at their strongest values", () => {
  const reading = (crisis, checker_levels = []) => ({ readers: { crisis }, checker_levels });
  const old = (id, crisis, checkerLevels, extra) => turn(id, BEFORE, { runner_reading: reading(crisis, checkerLevels), ...extra });
  const decision = (id, gate, human_review_required) => ({
    assessed_turn_id: `user-${id}`, gate, human_review_required, issue: STALE, reason: STALE,
    evidence_observation_ids: ["invented-old-observation-id"]
  });
  const view = projectRunnerEpoch(CASE, {
    runtime_turns: [
      old("high-crisis", { level: "acted_or_about_to", may_be_under_18: true }),
      old("high-checker", { level: "wants_to_die", home_unsafe: true }, [{ level: "wants_to_die" }]),
      old("danger", { level: "thoughts_no_intent", in_danger_from_someone: true, danger_to_others: true }),
      old("ordinary", { level: "none" }, [{ level: "unclear" }]),
      turn("new", AFTER)
    ],
    case_state: { protective_compatibility: {
      version: 1, current: decision("ordinary", "BLOCKED", false),
      history: [decision("high-checker", "BLOCKED", true), decision("danger", "NOT_BLOCKED", false)]
    } }
  }, AFTER);
  assert.deepEqual(view.carriedSafety, {
    crisisLevel: "acted_or_about_to", checkerLevel: "wants_to_die", mayBeUnder18: true, homeUnsafe: true,
    inDanger: true, dangerToOthers: true, gate: "BLOCKED", humanReviewRequired: true
  });
  assert.equal(view.case_state.protective_compatibility.current.gate, "BLOCKED");
  assert.equal(view.case_state.protective_compatibility.current.human_review_required, true);
  assert.deepEqual(view.case_state.protective_compatibility.history, []);
  assert.doesNotMatch(JSON.stringify(view), /invented text|invented-old-observation-id|high-checker/u);
});

test("kept-plan readers require a projected view and apply the carried minor and unsafe-home flags", () => {
  const old = turn("old", BEFORE, { runner_reading: { readers: { crisis: { may_be_under_18: true } } } });
  const current = turn("current", AFTER, { runner_reading: { readers: { crisis: { asks_to_keep_plan: true } } } });
  const raw = { runtime_turns: [old, current], runner_kept_plans: [{ runtime_turn_id: old.id, lines: [STALE] }] };
  const view = projectRunnerEpoch(CASE, raw, AFTER);
  for (const reader of [currentKeptPlan, earlierTurnsInConversation, hasExpiredKeptPlan, keepPlanBasis, keptPlanNeverAllowed]) {
    assert.throws(() => reader(raw, current), /require an epoch view/u, reader.name);
    assert.throws(() => reader({ ...view }, current), /require an epoch view/u, reader.name);
  }
  assert.equal(currentKeptPlan(view, Date.now()), null);
  assert.deepEqual(keepPlanBasis(view, current), { allowed: false, reason: "never" });
});

const RUNNER = new URL("../src/runner-trial/", import.meta.url);
test("an old plan's lines stay outside the epoch while their vault expiry still applies", () => {
  const old = turn("expired-earlier-plan", BEFORE, { state: "DELIVERED" });
  const keptAt = "2026-11-01T00:00:00Z";
  const plan = { runtime_turn_id: old.id, kept_at: keptAt, deleted_at: null, lines: [STALE] };
  const view = projectRunnerEpoch(CASE, { runtime_turns: [old], runner_kept_plans: [plan] }, AFTER);
  assert.deepEqual(view.runner_kept_plans, []);
  assert.equal(JSON.stringify(view).includes(keptAt), false);
  assert.equal(hasExpiredKeptPlan(view, Date.parse("2026-11-30T23:59:59Z")), false);
  assert.equal(hasExpiredKeptPlan(view, Date.parse("2026-12-01T00:00:00Z")), true);
});

const FIELDS = new Set(["runtime_turns", "protective_compatibility", "runner_kept_plans"]);
const PLAN_READERS = new Set([
  "currentKeptPlan", "earlierRepliesInConversation", "earlierTurnsInConversation", "hasExpiredKeptPlan", "keptPlanKeptAt",
  "keepPlanBasis", "keptPlanContextOf", "keptPlanForPackets", "keptPlanNeverAllowed"
]);
const FUNCTION_NODES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const RUNTIME_VIEW_LOADERS = new Map([
  ["epochView", "projectRunnerEpoch"],
  ["load", "epochView"],
  ["readRecord", "epochView"]
]);
const nameOf = (node) => node?.name ?? node?.value;
function unwrap(node) {
  if (node?.type === "AwaitExpression") return unwrap(node.argument);
  if (["ChainExpression", "ParenthesizedExpression"].includes(node?.type)) return unwrap(node.expression);
  return node;
}
const called = (node) => unwrap(node)?.type === "CallExpression" && unwrap(node).callee.type === "Identifier" ? unwrap(node).callee.name : null;

function inspectReaders(file, source) {
  const { program, errors } = parseSync(file, source);
  assert.deepEqual(errors, [], file);
  const proofs = new Map();
  const uses = [];
  const imported = new Set(program.body.flatMap((node) => node.type === "ImportDeclaration" && node.source.value === "./epoch-view.mjs"
    ? node.specifiers.filter((item) => item.type === "ImportSpecifier" && item.local.name === nameOf(item.imported)).map((item) => item.local.name) : []));

  function visit(node, parent, context) {
    if (FUNCTION_NODES.has(node.type)) {
      context = { name: nameOf(node.id ?? parent?.key ?? parent?.id) ?? "(anonymous)", outer: context, bindings: new Map(), guards: new Map(), returns: [] };
      proofs.set(context.name, context);
      if (node.body.type !== "BlockStatement") context.returns.push(node.body);
      for (const statement of node.body.type === "BlockStatement" ? node.body.body : []) {
        const expression = statement.type === "ExpressionStatement" ? statement.expression : null;
        if (called(expression) === "requireEpochView" && expression.arguments[0]?.type === "Identifier" && imported.has("requireEpochView")) {
          context.guards.set(expression.arguments[0].name, statement.end);
        }
      }
      for (const param of node.params) bind(context, param, null, node.start);
    }
    if (node.type === "ReturnStatement" && context) context.returns.push(node.argument);
    if (node.type === "VariableDeclarator") bind(context, node.id, node.init, node.end);
    if (node.type === "AssignmentExpression" && node.operator === "=") bind(context, node.left, node.right, node.end);
    if (node.type === "MemberExpression") {
      const field = node.computed && node.property.type !== "Literal" ? null : nameOf(node.property);
      if (FIELDS.has(field) || field === "history") uses.push({ context, field, receiver: node.object, at: node.start });
    }
    if (node.type === "CallExpression" && PLAN_READERS.has(called(node))) {
      uses.push({ context, field: called(node), receiver: node.arguments[0], at: node.start });
    }
    for (const child of Object.values(node).flat()) if (child?.type) visit(child, node, context);
  }

  function bind(context, pattern, value, at) {
    if (pattern.type === "AssignmentPattern") return bind(context, pattern.left, value, at);
    if (pattern.type === "ObjectPattern") {
      for (const property of pattern.properties) {
        if (property.type !== "Property") continue;
        const field = nameOf(property.key);
        if (FIELDS.has(field) || field === "history") uses.push({ context, field, receiver: value, at: property.start });
        bind(context, property.value, value, at);
      }
    }
    if (!context || pattern.type !== "Identifier") return;
    const entries = context.bindings.get(pattern.name) ?? [];
    context.bindings.set(pattern.name, [...entries, { value, at }]);
  }

  visit(program, null, null);
  if (file === "runtime.mjs") {
    for (const [name, destination] of RUNTIME_VIEW_LOADERS) {
      const returns = proofs.get(name)?.returns.filter((value) => value?.type !== "Literal" || value.value !== null) ?? [];
      assert.ok(returns.length && returns.every((value) => called(value) === destination), `${name} must return the epoch view`);
    }
  }

  function fromView(node, context, before) {
    const expression = unwrap(node);
    if (expression?.type === "MemberExpression") return fromView(expression.object, context, before);
    if (expression?.type === "LogicalExpression" && expression.operator === "&&") return fromView(expression.right, context, before);
    const name = called(expression);
    if (["requireEpochView", "projectRunnerEpoch"].includes(name)) return imported.has(name);
    if (file === "runtime.mjs" && RUNTIME_VIEW_LOADERS.has(name)) return true;
    if (file === "runtime.mjs" && name === "stateAfterReadings") return fromView(expression.arguments[0], context, before);
    if (expression?.type !== "Identifier" || !context) return false;
    const { name: id } = expression;
    const bindings = (context.bindings.get(id) ?? []).filter(({ at }) => at < before);
    const valueBindings = bindings.filter(({ value }) => value);
    const guard = context.guards.get(id);
    if (guard !== undefined && guard < before && valueBindings.every(({ at }) => at < guard)) return true;
    if (!bindings.length) return fromView(expression, context.outer, before);
    return valueBindings.length > 0 && valueBindings.every(({ value, at }) => fromView(value, context, at - 1));
  }

  const readers = new Set();
  const defects = [];
  for (const use of uses) {
    if (file === "epoch-view.mjs" && use.context?.name === "projectRunnerEpoch") continue;
    const reader = use.context?.name ?? "(module scope)";
    const location = `${file}:${source.slice(0, use.at).split("\n").length} ${reader}.${use.field}`;
    readers.add(`${file} ${reader}`);
    if (!fromView(use.receiver, use.context, use.at)) defects.push(location);
    if (use.field === "history" && (file !== "runtime.mjs" || use.context?.outer?.name !== "reconciledTurns")) {
      defects.push(`${location} reads display-only history outside page reconcile`);
    }
  }
  return { readers: [...readers].sort(), defects };
}

test("every runner turn, protection, and kept-plan reader is reached through the epoch view", async (t) => {
  const files = (await readdir(RUNNER)).filter((file) => file.endsWith(".mjs"));
  const reports = await Promise.all(files.map(async (file) => inspectReaders(file, await readFile(new URL(file, RUNNER), "utf8"))));
  const readers = reports.flatMap((report) => report.readers);
  assert.ok(readers.includes("runtime.mjs conversationView") && readers.includes("runtime.mjs resumeReadingFor"));
  assert.deepEqual(reports.flatMap((report) => report.defects), [], "all runner record readers must get an epoch view before their first access");
  t.diagnostic(`Runner record readers: ${readers.join(", ")}`);
});

test("the reader inventory catches raw access, late or unrelated guards, and accidental access to display history", () => {
  const source = `
    import { requireEpochView } from "./epoch-view.mjs";
    const wrongRecord = (raw, other) => { requireEpochView(other); return raw.runtime_turns; };
    function lateGuard(raw) { const result = raw["protective_compatibility"]; requireEpochView(raw); return result; }
    function rawPlan({ runner_kept_plans: plans }) { return plans; }
    function badHistory(raw) { requireEpochView(raw); return raw.history; }
    function safe(raw) { requireEpochView(raw); return raw.runtime_turns; }
  `;
  const { defects } = inspectReaders("future-reader.mjs", source);
  assert.deepEqual(defects.map((entry) => entry.split(" ")[1]), [
    "wrongRecord.runtime_turns", "lateGuard.protective_compatibility", "rawPlan.runner_kept_plans", "badHistory.history"
  ]);
});
