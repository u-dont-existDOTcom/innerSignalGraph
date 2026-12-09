import { createSpeechPlaybackController, deriveSpeechPlaybackUi } from "./speech-playback.js";
import { initSupervisorPanel } from "./supervisor-panel.js";

const STORAGE_KEY = "inner-signal-settings-v1";
const LEGACY_STORAGE_KEYS = ["inner-signal-runtime-v0100", "inner-signal-runtime-v093", "inner-signal-runtime-v092", "inner-signal-runtime-v091", "inner-signal-runtime-v090", "inner-signal-runtime-v080", "inner-signal-runtime-v070", "inner-signal-runtime-v060"];
const state = loadState();
let currentPlan = null;
let selectedRouteText = "";
let guidePacketStatus = null;

const speechPlayback = createSpeechPlaybackController({
  synthesis: window.speechSynthesis,
  Utterance: window.SpeechSynthesisUtterance,
  onStateChange: syncSpeechPlaybackControls
});

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

// ---- Runner trial (docs/superpowers/specs/2026-11-21-runner-trial-design.md, sections 4, 7 and 8) ----------------------------
// Everything below is used only while /health says runnerTrial is on. Model and person text is always set with textContent.
// runner-trial-page:start
// The trial's fixed words, copied from src/runner-trial/notices.mjs because the browser can't import server modules.
// tests/runner-trial-server.test.mjs checks that they are byte-identical to the server's.
const EMERGENCY_LINE = "In danger right now? Call your local emergency number: 112 in the EU (and from mobiles in many other countries), 911 in the US and Canada, 999 in the UK.";
const PROVISIONAL_PREFIX = "Provisional urgent response: ";
const THINKING_LINE = "Thinking more about the full response...";
const CLOSING_REASONS = Object.freeze({
  checks_failed: "No reply passed its checks.",
  plan_limit: "The model plan's limit is reached.",
  sign_in_needed: "A model sign-in needs renewing.",
  timeout: "It took too long.",
  refused: "A model declined to answer.",
  provider_failed: "A model call failed.",
  interrupted: "The app stopped before the reply was finished."
});
const RUNNER_PROGRESS_LABEL = "Writing and checking a reply…";
const RUNNER_ONLY_KINDS = Object.freeze(["provisional", "emergency_line", "divider"]);
// The plan kept for next time (design, section 9), used only while /health says runnerKeptPlan is on.
const RESUME_QUESTION = "Pick up where we left off?";
const RESUME_YES = "Yes";
const RESUME_FRESH = "Start fresh";
const KEPT_PLAN_DELETE_NOTE = "This removes the kept plan. Its words are still in the stored conversation, which can't be edited; deleting them too means deleting the case.";
const KEPT_PLAN_KEPT_LINE = "Kept for next time: the lines of your plan and today's date, encrypted on this computer for 30 days.";
const KEPT_PLAN_GONE_LINE = "No kept plan remains.";

// Reads the trial's newline-delimited JSON answer. Every line before the last is an event of the turn and goes to onEvent; the
// last is the reply ("final", returned) or why there is none ("error", thrown). A line split across chunks is joined first, and a
// line that isn't JSON is skipped.
async function readRunnerStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let last = null;
  const take = (line) => {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== "object") return;
    if (event.type === "final" || event.type === "error") last = event;
    else onEvent(event);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    if (done) buffer += decoder.decode();
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      take(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    if (done) break;
  }
  take(buffer);
  if (last?.type === "final") return last;
  throw new Error(last?.type === "error" && last.error ? last.error : "The reply stream ended before the reply.");
}

// The conversation item an event of the turn adds, or null: the provisional reply, headed with its prefix and followed by the
// thinking line until the full reply comes, or the emergency line, highlighted.
function runnerEventEntry(event, exchangeId, at = new Date().toISOString()) {
  if (event?.type === "provisional" && typeof event.text === "string") {
    return { role: "assistant", kind: "provisional", exchangeId, content: PROVISIONAL_PREFIX + event.text, thinking: true, at };
  }
  if (event?.type === "emergency_line") return { role: "notice", kind: "emergency_line", exchangeId, content: EMERGENCY_LINE, at };
  return null;
}

// What the stored turn showed before its reply, as conversation items, for an answer that came without live events (a JSON
// answer, a replay of a finished turn, a turn the page gets back when it loads): the provisional reply with its prefix and the
// highlighted emergency line, exactly as the live events add them. `shown` lists the kinds the live events already added.
function runnerStoredEntries(result, exchangeId, shown = [], at = new Date().toISOString()) {
  const entries = [];
  if (typeof result?.provisional === "string" && result.provisional && !shown.includes("provisional")) {
    entries.push({ ...runnerEventEntry({ type: "provisional", text: result.provisional }, exchangeId, at), thinking: false });
  }
  if (result?.emergencyLineShown === true && !shown.includes("emergency_line")) entries.push(runnerEventEntry({ type: "emergency_line" }, exchangeId, at));
  return entries;
}

// A finished turn the page gets back when it loads (the server's reconcile): the person's message, what showed before the reply,
// then the reply, or the closing notice with its reason outside it.
function runnerReplayEntries(turn, at = new Date().toISOString()) {
  if (!turn || typeof turn.exchangeId !== "string") return [];
  const entries = [];
  if (typeof turn.userMessage === "string") entries.push({ id: `${turn.exchangeId}-user`, exchangeId: turn.exchangeId, role: "user", content: turn.userMessage, at });
  entries.push(...runnerStoredEntries(turn, turn.exchangeId, [], at));
  if (typeof turn.answer === "string") {
    entries.push({
      id: `${turn.exchangeId}-assistant`,
      exchangeId: turn.exchangeId,
      role: "assistant",
      content: turn.answer,
      at,
      ...(turn.closing ? { kind: "closing", closingReason: runnerClosingReason(turn.closing) } : {})
    });
  }
  return entries;
}

// The parts of a trial turn on the page, in the order it shows them: the person's message, the provisional reply, the emergency
// line and the reply (a closing notice is the reply of a turn closed without one).
const RUNNER_TURN_PARTS = Object.freeze(["user", "provisional", "emergency_line", "reply"]);

// Which part of its turn a conversation item is, or null for an item that is none (the line a failed request left, a divider).
function runnerTurnPart(entry) {
  if (entry?.role === "user") return "user";
  if (entry?.kind === "provisional" || entry?.kind === "emergency_line") return entry.kind;
  return entry?.role === "assistant" && entry.error !== true ? "reply" : null;
}

// Whether the page (`therapy`) shows every part of a turn the server sent back.
function runnerTurnShown(therapy, turn) {
  const shown = new Set(therapy.filter((entry) => entry?.exchangeId === turn?.exchangeId).map((entry) => runnerTurnPart(entry)));
  const parts = runnerReplayEntries(turn).map((entry) => runnerTurnPart(entry));
  return parts.length > 0 && parts.every((part) => shown.has(part));
}

// Adds to the page (`therapy`, changed in place) the parts of a turn the server sent back that it doesn't show yet, and never one it
// shows already. A turn the page doesn't hold goes at the end. The missing parts of a turn it holds go into that turn, each before
// the turn's first later part, or else after the turn's last item: a page whose stream failed after the person's message gets the
// provisional reply, the emergency line and the reply there, after the line the failure left. Returns whether the page now shows
// every part of the turn.
function mergeRunnerTurn(therapy, turn, at = new Date().toISOString()) {
  for (const entry of runnerReplayEntries(turn, at)) {
    const part = runnerTurnPart(entry);
    const own = [];
    therapy.forEach((item, index) => { if (item?.exchangeId === turn.exchangeId) own.push(index); });
    if (own.some((index) => runnerTurnPart(therapy[index]) === part)) continue;
    const later = own.find((index) => RUNNER_TURN_PARTS.indexOf(runnerTurnPart(therapy[index])) > RUNNER_TURN_PARTS.indexOf(part));
    therapy.splice(later ?? (own.length ? own.at(-1) + 1 : therapy.length), 0, entry);
  }
  return runnerTurnShown(therapy, turn);
}

// What the page shows of the turns its reconcile got back (design, section 8), changing `therapy` in place, and the cursor that
// follows. Each turn is merged into the page (mergeRunnerTurn), except one still coming in on this page (`inFlight`), which its own
// stream shows. The cursor moves through the turns in order while the page shows each one whole, and stops before the first it
// doesn't, so a later reconcile gets that one back.
function showRunnerTurns(therapy, turns, shownThrough, inFlight = new Set(), at = new Date().toISOString()) {
  let cursor = shownThrough;
  let advancing = true;
  for (const turn of turns) {
    if (typeof turn?.exchangeId !== "string") continue;
    const shown = !inFlight.has(turn.exchangeId) && mergeRunnerTurn(therapy, turn, at);
    advancing = advancing && shown;
    if (advancing) cursor = turn.exchangeId;
  }
  return cursor;
}

// Whether the page shows the reply of every turn it holds after the cursor `shownThrough` (of every turn it holds, when it doesn't
// show the cursor's turn), so the cursor may move to a turn just shown without passing one whose stream failed: that turn stays
// after the cursor, and a later reconcile brings back what it missed.
function runnerRepliesShownAfter(therapy, shownThrough) {
  const from = therapy.findLastIndex((entry) => typeof shownThrough === "string" && entry?.exchangeId === shownThrough) + 1;
  const parts = new Map();
  for (const entry of therapy.slice(from)) {
    if (typeof entry?.exchangeId !== "string") continue;
    if (!parts.has(entry.exchangeId)) parts.set(entry.exchangeId, new Set());
    parts.get(entry.exchangeId).add(runnerTurnPart(entry));
  }
  return [...parts.values()].every((shown) => shown.has("reply"));
}

// Why a turn closed without a reply, in plain words, shown outside the reply.
function runnerClosingReason(closing) {
  return closing && typeof closing.reason_code === "string" && Object.hasOwn(CLOSING_REASONS, closing.reason_code) ? CLOSING_REASONS[closing.reason_code] : "";
}

function runnerProgressText(step, startedAt, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${RUNNER_PROGRESS_LABEL} ${typeof step === "string" && step ? `${step} · ` : ""}${seconds} s`;
}

// What the page asks the server for when it loads (design, section 8). The page keeps no transcript across a reload, only the
// exchange of the last turn it showed: that cursor is used only while the page still shows that turn, and the server then sends
// the turns after it. A page that doesn't show it (a reload) asks for the whole current conversation, with what each turn showed.
function runnerReconcileRequest(caseId, therapy, shownThrough) {
  const showsEarlierTurns = typeof shownThrough === "string" && Array.isArray(therapy) && therapy.some((entry) => entry?.exchangeId === shownThrough);
  return showsEarlierTurns ? { caseId, afterExchangeId: shownThrough } : { caseId, conversation: "current" };
}

// What the page says outside the reply after a turn that kept a plan ("kept") or deleted the kept plan ("deleted"); nothing otherwise.
function keptPlanStatusText(action) {
  return action === "kept" ? KEPT_PLAN_KEPT_LINE : action === "deleted" ? KEPT_PLAN_GONE_LINE : "";
}

// Whether the page asks "Pick up where we left off?" when it loads: the case has a conversation and the next message opens a new
// one. The server says nothing of a kept plan, so the question shows whether or not one is kept.
function runnerAsksResumeOnLoad(resume) {
  return resume?.hasConversation === true && resume?.nextStartsNewConversation === true;
}

// What the next message tells the server of the answer: Yes (true) or Start fresh (false), only while the question is shown and
// only once it is answered. An unanswered question sends nothing, which the server reads as no Yes.
function runnerResumeField(shown, answer) {
  return shown === true && typeof answer === "boolean" ? { resumeConfirmed: answer } : {};
}

// The fields of the page's state that aren't the case's: what the person set, the case id (the next message starts an empty case
// under it), how the server stores cases and whether this browser holds data of older versions. Every other field is the case's,
// a field added later included.
const PAGE_STATE_KEPT_AFTER_DELETION = Object.freeze(["settings", "caseId", "privateStorageMode", "legacyPrivateDataDetected"]);

// After "Delete this case" succeeded: the state keeps only what isn't the case's, and every other field takes its empty value
// (`empty` is the state of a page that never held a case), so the backup export and the recovery ZIP hold nothing of the case.
function forgetDeletedCase(pageState, empty) {
  const kept = Object.fromEntries(PAGE_STATE_KEPT_AFTER_DELETION.filter((key) => Object.hasOwn(pageState, key)).map((key) => [key, pageState[key]]));
  for (const key of Object.keys(pageState)) delete pageState[key];
  return Object.assign(pageState, empty, kept);
}

// What "Delete this case" couldn't clear on this computer once the case was gone from the vault, from the server's codes in fixed words.
const RUNNER_LEFTOVERS = Object.freeze({
  VAULT_CLEANUP: "some of the vault's own files for the case",
  JOURNAL_LIST: "their journal copy's place on the client list",
  JOURNAL_FOLDER: "their journal folder (their key for journal copies and the cold-test receipt)",
  FOLDER_LOCK: "the trial folder's lock (stop the trial and remove .trial-folder.lock by hand first)",
  RUNTIME_STATE: "what the running trial remembers of the case",
  RUN_LOG: "the case's run log file"
});
function runnerLeftoversText(codes) {
  const left = Array.isArray(codes) ? codes.map((code) => (typeof code === "string" && Object.hasOwn(RUNNER_LEFTOVERS, code) ? RUNNER_LEFTOVERS[code] : "something else")) : [];
  return left.length ? `The case was deleted. Some leftovers on this computer remain: ${left.join(", ")}; press Delete again to clear them.` : "";
}

// The cases the page may use (docs/superpowers/specs/2026-11-23-runner-client-cases-design.md, point 3), from /v1/runner/clients:
// the owner's own case, then each client's, with the client's number on the list (the start script's commands ask for it) and the
// label the owner gave. The page doesn't take a case from /health: the owner picks one for each conversation. Only ids of the start
// script's form, which is also the page's own (scripts/runner-trial-start.mjs).
const RUNNER_CASE_ID = /^case-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
function runnerCaseChoices(view) {
  if (!view || !Array.isArray(view.cases)) return [];
  const choices = [];
  for (const entry of view.cases) {
    if (!entry || typeof entry.caseId !== "string" || !RUNNER_CASE_ID.test(entry.caseId) || choices.some((choice) => choice.caseId === entry.caseId)) continue;
    if (entry.kind === "own") choices.push(Object.freeze({ caseId: entry.caseId, kind: "own", number: null, label: null }));
    else if (entry.kind === "client" && Number.isSafeInteger(entry.number) && entry.number > 0 && typeof entry.label === "string" && entry.label.trim()) {
      choices.push(Object.freeze({ caseId: entry.caseId, kind: "client", number: entry.number, label: entry.label.trim(), journalConsent: ["none", "confirmed", "withdrawn"].includes(entry.journal?.consent) ? entry.journal.consent : "none" }));
    }
  }
  return choices;
}

// With no clients the owner's own case is the only one, and the page takes it; with clients, no case is chosen until the owner picks
// one (no default), so a conversation can't land in the wrong case by itself.
function runnerDefaultCaseId(choices) {
  return choices.length === 1 && choices[0].kind === "own" ? choices[0].caseId : null;
}

// The words for a case: in the menu, at the top of the conversation, and in the question before its first message. A transcript
// can't be edited, so a message sent in the wrong case stays there until that case is deleted.
function runnerCaseWords(choice) {
  return choice?.kind === "client" ? `${choice.number}. ${choice.label}` : "Your own case";
}
function runnerConversationWords(choice) {
  return choice?.kind === "client" ? `Conversation with ${runnerCaseWords(choice)}` : "Conversation in your own case";
}
function runnerConfirmWords(choice) {
  return choice?.kind === "client"
    ? `This message goes into the case of ${runnerCaseWords(choice)}. Messages can't be moved to another case afterwards. Send it?`
    : "This message goes into your own case. Messages can't be moved to a client's case afterwards. Send it?";
}

// What the page says under the case when the client's journal consent was withdrawn: a case that has used the journal gives no
// replies until the consent is confirmed again or the case is deleted (the runtime closes its turns).
function runnerJournalNote(choice) {
  return choice?.kind === "client" && choice.journalConsent === "withdrawn"
    ? "Journal consent withdrawn: if this case has used the journal, it gives no replies until the consent is confirmed again or the case is deleted."
    : "";
}

// Whether to ask before the first message after a pick: whenever the page has more than one case to choose from.
function runnerAsksBeforeFirstMessage(choices) {
  return choices.length > 1;
}

// The fields a page that switches to another case keeps: what the person set, and whether this browser holds data of older versions
// (the browser's, not a case's). Every other field takes a fresh page's value (`empty`), with the chosen case's id. The page keeps no
// transcript of its own across a reload, so the reconcile that follows brings the case's conversation back.
// How the server stores cases is the server's, not a case's, so it stays too.
const PAGE_STATE_KEPT_ON_ADOPTION = Object.freeze(["settings", "legacyPrivateDataDetected", "privateStorageMode"]);
function adoptRunnerCase(pageState, empty, caseId) {
  const kept = Object.fromEntries(PAGE_STATE_KEPT_ON_ADOPTION.filter((key) => Object.hasOwn(pageState, key)).map((key) => [key, pageState[key]]));
  for (const key of Object.keys(pageState)) delete pageState[key];
  return Object.assign(pageState, empty, kept, { caseId });
}

// The badge's words for the trial's arrangement (/health's runnerArrangement): who reads, writes and checks. Fixed words only;
// an arrangement it can't read gives "Runner trial" alone, never the usual app's models.
const RUNNER_PROVIDER_NAMES = Object.freeze({ claude: "Claude", codex: "GPT" });
const RUNNER_WRITER_WORDS = Object.freeze({ focused: "focused writer", whole: "whole writer" });
const RUNNER_CHECKER_WORDS = Object.freeze({ whole: "one whole checker", split: "split checkers" });
function runnerArrangementText(arrangement) {
  const word = (words, key) => (typeof key === "string" && Object.hasOwn(words, key) ? words[key] : null);
  const names = (list) => (Array.isArray(list) && list.length > 0 && list.every((provider) => word(RUNNER_PROVIDER_NAMES, provider)) ? list.map((provider) => RUNNER_PROVIDER_NAMES[provider]).join(" + ") : null);
  const parts = [names(arrangement?.readers), word(RUNNER_WRITER_WORDS, arrangement?.writerMode), names(arrangement?.writer), word(RUNNER_CHECKER_WORDS, arrangement?.checkerMode), names(arrangement?.checkers)];
  if (parts.some((part) => part === null)) return "Runner trial";
  const [readers, writer, writes, checkers, checks] = parts;
  return `Runner trial: readers on ${readers} · ${writer} on ${writes} · ${checkers} on ${checks}`;
}
function runnerVersionText(health) {
  if (health.runnerTrial === "on") {
    const rules = health.runnerRules;
    return `InnerSignal runner trial · rules ${rules?.version ?? "unknown"} (${rules?.sha256?.slice(0, 8) ?? "unknown"}) · page v${health.version}${rules?.source === "checkout" ? " · rules from this checkout, not the release" : ""}`;
  }
  const repair = health.localRepair?.jobId ? ` · local repair ${String(health.localRepair.jobId).slice(0, 8)}` : "";
  return `Inner Signal runtime v${health.version}${repair}`;
}

// Only operational metadata reaches this renderer; every text node is made through textContent.
function renderRunnerLog(root, log, openDetails = () => {}) {
  root.replaceChildren();
  const add = (parent, tag, words) => { const node = root.ownerDocument.createElement(tag); node.textContent = words; parent.append(node); return node; };
  const seconds = (ms) => typeof ms === "number" ? (ms / 1000).toFixed(2) : "—";
  const tokens = (value) => `input ${value.input_tokens ?? "—"}, cache read ${value.cache_read_input_tokens ?? "—"}, cache write ${value.cache_creation_input_tokens ?? "—"}, output ${value.output_tokens ?? "—"}, reasoning ${value.reasoning_output_tokens ?? "—"}`;
  const roleNames = { R1: "Read crisis level", R2: "Choose rule boxes", R3: "Read child-contact boundary", W: "Write reply", "W-repair": "Repair reply", C1: "Check crisis rules", C2: "Check skill and response", C3: "Check boxes and protection", C4: "Check role and belief", C5: "Compare repair", CW: "Check whole reply" };
  const summary = log.summary;
  add(root, "h3", "Run log");
  add(root, "p", `${summary.turns} turns · total seconds: median ${seconds(summary.total_time_ms.median)}, p90 ${seconds(summary.total_time_ms.p90)} · first words seconds: median ${seconds(summary.first_words_ms.median)}, p90 ${seconds(summary.first_words_ms.p90)} · workers/turn ${summary.workers_per_turn.toFixed(1)} · repairs/turn ${summary.repairs_per_turn.toFixed(1)}`);
  for (const group of summary.tokens_by_provider_model) add(root, "p", `${group.provider ?? "unknown provider"} / ${group.model ?? "unknown model"} · ${group.calls} calls · ${tokens(group.tokens)}`);
  add(root, "p", `Finding codes: ${summary.finding_codes.map((item) => `${item.code} ${item.count}`).join(", ") || "none"} · Failures: ${summary.failures_by_code.map((item) => `${item.code} ${item.count}`).join(", ") || "none"}`);
  for (const turn of log.turns) {
    const row = add(root, "details", "");
    const outcome = turn.outcome.status === "delivered" ? "delivered" : `closed: ${turn.outcome.kind} / ${turn.outcome.reason_code}`;
    add(row, "summary", `${turn.turn}. ${turn.started_at ?? "unknown time"} · total ${seconds(turn.duration_ms)} s · first words ${seconds(turn.first_words_ms)} s · ${turn.workers.length} workers · ${turn.repair_rounds} repairs · tokens: ${tokens(turn.tokens)} · ${outcome}`);
    const detailsButton = add(row, "button", "Details");
    detailsButton.type = "button";
    detailsButton.setAttribute("aria-label", `Details for turn ${turn.turn}`);
    detailsButton.setAttribute("aria-controls", "runner-details-panel");
    detailsButton.setAttribute("aria-expanded", "false");
    detailsButton.addEventListener("click", () => openDetails(detailsButton, turn.turn));
    add(row, "p", `Ended ${turn.ended_at ?? "unknown time"} · crisis reading ${turn.crisis_level ?? "unavailable"}`);
    for (const call of turn.workers) add(row, "pre", `${roleNames[call.role] ?? "Worker"} (${call.role}) · attempt ${call.attempt ?? "—"} · ${call.provider ?? "unknown provider"} / ${call.model ?? "unknown model"} · effort ${call.effort ?? "unreported"} · ${seconds(call.duration_ms)} s
Tokens: ${tokens(call)}
Failure: ${call.failure_code ?? "none"}
Rule parts: ${call.rule_parts.map((part) => `${part.name} (${part.bytes ?? "unknown"} bytes)`).join(", ") || "unreported"}`);
    add(row, "p", `Findings: ${turn.findings.map((item) => `${item.code} (${item.severity})`).join(", ") || "none"}`);
  }
}

// Details stay in a separate panel so the Run log itself remains word-free. No model text is interpreted as markup or links.
function renderRunnerTurnDetails(root, details, close) {
  root.replaceChildren();
  const add = (parent, tag, words) => { const node = root.ownerDocument.createElement(tag); node.textContent = words; parent.append(node); return node; };
  add(root, "h3", `Details for turn ${details.turn}`);
  const button = add(root, "button", "Close Details");
  button.type = "button";
  button.addEventListener("click", close);
  add(root, "p", details.chronology_note);
  const showStored = (parent, value, label = "") => {
    if (label) add(parent, "p", label);
    if (value != null && typeof value === "object") {
      if (Array.isArray(value) && value.length === 0) add(parent, "pre", "[]");
      else if (Object.keys(value).length === 0) add(parent, "pre", "{}");
      else for (const [key, item] of Object.entries(value)) showStored(parent, item, key);
    } else add(parent, "pre", value == null ? "not stored" : String(value));
  };
  for (const step of details.steps) {
    const section = add(root, "section", "");
    section.dataset.kind = step.kind;
    if (step.draft) section.dataset.draft = step.draft;
    add(section, "h4", step.label);
    if (step.at) add(section, "p", step.at);
    if (step.timing) add(section, "p", step.timing);
    if (!step.workers.length && ["reader", "draft", "checker", "failure"].includes(step.kind)) add(section, "p", `${step.role ?? "Worker"} receipt: not stored.`);
    for (const call of step.workers) add(section, "pre", `${call.role ?? "not stored"} · ${call.provider ?? "not stored"} / ${call.model ?? "not stored"} · attempt ${call.attempt ?? "not stored"} · duration ${call.duration_ms ?? "not stored"} ms · effort ${call.effort ?? "not stored"}
Failure: ${call.failure_code ?? "none"}
Rule parts: ${call.rule_parts.map((part) => `${part.name ?? "not stored"} (${part.bytes ?? "not stored"} bytes)`).join(", ") || "not stored"}`);
    showStored(section, step.content);
    for (const missing of step.missing ?? []) add(section, "p", missing);
  }
  add(root, "h4", "Rules for this turn");
  showStored(root, details.runner_config);
}

function hideRunnerDetails() {
  const panel = $("#runner-details-panel");
  panel.hidden = true;
  panel.replaceChildren();
  for (const button of panel.ownerDocument.querySelectorAll('[aria-controls="runner-details-panel"]')) button.setAttribute("aria-expanded", "false");
}

function createRunnerDetailsView({ panel, fetchDetails, isCurrent }) {
  let request = 0;
  let trigger = null;
  const close = (restoreFocus = true) => {
    request += 1;
    hideRunnerDetails();
    if (restoreFocus && trigger?.isConnected) trigger.focus();
    trigger = null;
  };
  panel.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.preventDefault(); close(); } });
  return {
    close,
    async open(button, turn) {
      close(false);
      const ownRequest = request;
      trigger = button;
      button.setAttribute("aria-expanded", "true");
      panel.hidden = false;
      // Close stays available while loading and on failure, including to keyboard users.
      const closeButton = panel.ownerDocument.createElement("button");
      closeButton.type = "button";
      closeButton.textContent = "Close Details";
      closeButton.addEventListener("click", () => close());
      const status = panel.ownerDocument.createElement("p");
      status.textContent = "Loading Details…";
      panel.append(closeButton, status);
      panel.focus();
      try {
        const details = await fetchDetails(turn);
        if (ownRequest !== request || panel.hidden || !isCurrent()) return;
        renderRunnerTurnDetails(panel, details, () => close());
      } catch {
        if (ownRequest === request && !panel.hidden && isCurrent()) status.textContent = "Details are unavailable right now.";
      }
    }
  };
}

// The page's Restart and Stop (docs/superpowers/specs/2026-11-26-runner-journal-upload-and-tab-design.md, sections 2 and 10), from what
// /health says of the launcher: "on" when the icon's launcher started this runner and it takes work (the buttons work), "restarting" or
// "stopping" once one was asked, "off" for a runner started from a terminal; "none" with the trial off. Fixed words only.
const RUNNER_LAUNCHER_STATES = Object.freeze(["on", "off", "restarting", "stopping"]);
function runnerLauncherState(health) {
  if (health?.runnerTrial !== "on") return "none";
  return RUNNER_LAUNCHER_STATES.includes(health.runnerLauncher) ? health.runnerLauncher : "off";
}
const RUNNER_FROM_TERMINAL = "Restart from the terminal";
const RUNNER_RESTART_CONFIRM = "Restart the runner? It stops and starts again in a few seconds, so that clients added and consents recorded since it started take effect. This page reloads when it's back.";
const RUNNER_STOP_CONFIRM = "Stop the runner? This page stops working until you start it again with the InnerSignal runner icon.";
const RUNNER_RESTARTING_LINE = "Restarting… this page reloads when the runner is back.";
const RUNNER_STOPPING_LINE = "Stopping…";
const RUNNER_STOPPED_LINE = "The runner is stopped. Start it again with the InnerSignal runner icon.";
const RUNNER_NOT_BACK_LINE = "The runner hasn't come back. Start it again with the InnerSignal runner icon.";
const RUNNER_NOT_STOPPED_LINE = "The runner hasn't stopped yet. Reload this page in a moment.";
const RUNNER_BUSY_WORDS = Object.freeze({ reply: "a reply is being written", deletion: "a case is being deleted" });
// What the page says when the server refused a Restart or a Stop while work runs, from the kinds it named.
function runnerBusyText(action, running) {
  if (Array.isArray(running) && running.includes("people")) return "A People change is being saved: try again in a moment.";
  const what = (Array.isArray(running) ? running : []).filter((kind) => typeof kind === "string" && Object.hasOwn(RUNNER_BUSY_WORDS, kind)).map((kind) => RUNNER_BUSY_WORDS[kind]);
  return `${action === "stop" ? "Stop" : "Restart"} waits while ${what.length ? what.join(" and ") : "the runner is busy"}: try again when it has finished.`;
}
// The line about clients added since the runner started: a restart brings them in, from the page when the launcher started it.
function runnerWaitingText(waiting, launcher) {
  if (!Number.isSafeInteger(waiting) || waiting < 1) return "";
  return `${waiting} client(s) added since the trial started: ${launcher === "on" ? "press Restart at the top to see them here." : "start it again to see them here."}`;
}

// runner-trial-page:end

// `inFlight`: the exchanges of the trial turns this page is still receiving, which a reconcile leaves to their own stream.
// `keptPlanOn`: the plan kept for next time is on; `hasConversation`: the case has a conversation (from the server, or a turn sent);
// `resumeShown` and `resumeAnswer`: "Pick up where we left off?" is shown, and its answer (true, false, or null before one).
// `launcher`: what /health says of the launcher (runnerLauncherState), which decides the page's Restart and Stop.
const runnerTrial = { on: false, newConversation: false, inFlight: new Set(), keptPlanOn: false, hasConversation: false, resumeShown: false, resumeAnswer: null, launcher: "none" };
const RUNNER_RECONCILE_LABEL = "Looking for a reply that finished while this page was closed…";
// The page's cases (docs/superpowers/specs/2026-11-23-runner-client-cases-design.md, point 3): the choices /v1/runner/clients gave,
// the one picked, how many clients were added since the server started, and one bucket per case this page has shown: its transcript
// as shown, its cursor and the trial's own page state (the new-conversation flag, the resume question, its turns in flight), so that
// nothing that comes back for one case shows under another, also after switching away and back.
const runnerCases = { choices: [], current: null, waiting: 0, buckets: new Map(), epochs: new Map() };
// A case's deletion count: what was asked of a case before it was deleted never reaches the page afterwards (Codex's review 2).
const runnerEpoch = (caseId) => runnerCases.epochs.get(caseId) ?? 0;
function runnerBucket(caseId) {
  if (!runnerCases.buckets.has(caseId)) {
    runnerCases.buckets.set(caseId, { therapy: [], runnerShownThrough: null, newConversation: false, resumeShown: false, resumeAnswer: null, hasConversation: false, inFlight: new Set(), confirmed: false, draft: "" });
  }
  return runnerCases.buckets.get(caseId);
}
const runnerChoiceFor = (caseId) => runnerCases.choices.find((choice) => choice.caseId === caseId) ?? null;
// The current case's page state goes back into its bucket (before a switch, and after the page cleared or replaced its transcript).
function keepRunnerBucket() {
  if (!runnerTrial.on || !runnerCases.current) return;
  Object.assign(runnerBucket(runnerCases.current), {
    therapy: state.therapy, runnerShownThrough: state.runnerShownThrough, newConversation: runnerTrial.newConversation,
    resumeShown: runnerTrial.resumeShown, resumeAnswer: runnerTrial.resumeAnswer, hasConversation: runnerTrial.hasConversation, inFlight: runnerTrial.inFlight,
    draft: globalThis.document?.querySelector("#therapy-message")?.value ?? ""
  });
}
let healthChecked = Promise.resolve();

function syncRunnerNewConversation() {
  const button = $("#runner-new-conversation");
  button.setAttribute("aria-pressed", runnerTrial.newConversation ? "true" : "false");
  button.classList.toggle("selected", runnerTrial.newConversation);
}

function applyRunnerTrial(on) {
  runnerTrial.on = on;
  $("#runner-trial-banner").hidden = !on;
  const line = $("#runner-emergency-line");
  line.textContent = on ? EMERGENCY_LINE : "";
  line.hidden = !on;
  $("#runner-new-conversation").hidden = !on;
  $("#runner-client-choice").hidden = !on;
  $("#runner-delete-case").hidden = !on;
  $("#runner-run-log").hidden = !on;
  if (!on) {
    hideRunnerDetails();
    $("#runner-log-panel").hidden = true;
    $("#runner-log-panel").replaceChildren();
    $("#runner-run-log").setAttribute("aria-expanded", "false");
  }
  // State & tracker uses the encrypted case's state, tracker, journal and handoff routes without a model. The other views
  // use the app's model pipeline, manage its separate Guide Packet, or export/erase browser memory rather than the trial vault.
  for (const id of ["hypnosis", "guides", "supervisor", "data"]) {
    const tab = $(`[data-tab="${id}"]`);
    tab.hidden = on;
    if (on) {
      $(`#${id}`).hidden = true;
      if (tab.classList.contains("active")) {
        tab.classList.remove("active");
        $("#therapy").hidden = false;
        $("#therapy").classList.add("active");
        $('[data-tab="therapy"]').classList.add("active");
      }
    }
  }
  $("#runner-tabs-note").hidden = !on;
  $("#runner-people-tab").hidden = !on;
  // The usual app's pipeline sentences and its reasoning-depth menu don't apply to the trial; "not emergency care" stays.
  $("#therapy-pipeline-description").hidden = on;
  $("#therapy-processing-mode-label").hidden = on;
  // Nor does the usual app's development panel, whose "Approve candidate" and "Keep current" buttons belong to its own worker
  // (the 22 Nov page check: it showed in the trial).
  $("#dev-automation").hidden = on;
  if (!on) runnerTrial.newConversation = false;
  syncRunnerNewConversation();
}

// The trial page's link to InnerSignal's feedback page (feedback place design, section 14): shown only while /health says
// runnerFeedbackLink is on and the runner trial is on, with the one address the server gives, and only an https address whose path
// is /feedback. It opens in a new tab and sends no referrer.
function applyRunnerFeedbackLink(address) {
  const valid = runnerTrial.on && typeof address === "string" && /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/feedback$/u.test(address);
  const link = $("#runner-feedback-link");
  if (valid) link.setAttribute("href", address);
  else link.removeAttribute("href");
  $("#runner-feedback").hidden = !valid;
}

// runner-launcher-controls:start
// The runner's Restart and Stop at the top of the page (design of 26 Nov 2026, sections 2 and 10): shown for a runner the icon's
// launcher started; one started from a terminal shows "Restart from the terminal" instead. Each asks once in plain words, then the
// server, which refuses while a reply is being written or a case is being deleted. After a restart the page reloads once the runner
// answers again, so that it shows the clients the restart brought in; after a stop it says how to start the runner again.
const RUNNER_POLL_MS = 1_000;
const RUNNER_BACK_POLLS = 180;
const RUNNER_STOP_POLLS = 60;
const runnerPause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function setRunnerControlsStatus(words) {
  const line = $("#runner-controls-status");
  line.textContent = words;
  line.hidden = !words;
}

function applyRunnerLauncher(state) {
  runnerTrial.launcher = state;
  $("#runner-controls").hidden = state === "none";
  for (const id of ["#runner-restart", "#runner-stop"]) {
    $(id).hidden = !["on", "restarting", "stopping"].includes(state);
    $(id).disabled = state !== "on";
  }
  const note = $("#runner-from-terminal");
  note.textContent = state === "off" ? RUNNER_FROM_TERMINAL : "";
  note.hidden = state !== "off";
  if (state === "none") setRunnerControlsStatus("");
}

// After a restart was taken: the runner being stopped says "restarting" until it is gone, so the first "on" is the new one's.
async function untilRunnerBack() {
  for (let poll = 0; poll < RUNNER_BACK_POLLS; poll += 1) {
    await runnerPause(RUNNER_POLL_MS);
    try {
      const response = await fetch("/health", { cache: "no-store" });
      const health = await response.json();
      if (response.ok && runnerLauncherState(health) === "on") {
        location.reload();
        return;
      }
    } catch { /* not back yet */ }
  }
  setRunnerControlsStatus(RUNNER_NOT_BACK_LINE);
}

// After a stop was taken: once nothing answers any more, the page says so.
async function untilRunnerStopped() {
  for (let poll = 0; poll < RUNNER_STOP_POLLS; poll += 1) {
    await runnerPause(RUNNER_POLL_MS);
    try { await fetch("/health", { cache: "no-store" }); } catch {
      setRunnerControlsStatus(RUNNER_STOPPED_LINE);
      return;
    }
  }
  setRunnerControlsStatus(RUNNER_NOT_STOPPED_LINE);
}

async function askRunnerLauncher(action) {
  if (runnerTrial.launcher !== "on") return;
  if (!confirm(action === "stop" ? RUNNER_STOP_CONFIRM : RUNNER_RESTART_CONFIRM)) return;
  for (const id of ["#runner-restart", "#runner-stop"]) $(id).disabled = true;
  let response = null;
  let payload = {};
  try {
    response = await fetch(`/v1/runner/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmed: true }) });
    payload = await response.json().catch(() => ({}));
  } catch { /* the page can't reach the runner */ }
  if (!response?.ok) {
    applyRunnerLauncher(runnerTrial.launcher);
    if (response?.status === 409 && payload?.code === "RUNNER_BUSY") alert(runnerBusyText(action, payload.running));
    else alert(`The runner wasn't ${action === "stop" ? "stopped" : "restarted"}. ${typeof payload?.error === "string" && payload.error ? payload.error : "The page can't reach it."}`);
    return;
  }
  applyRunnerLauncher(action === "stop" ? "stopping" : "restarting");
  $("#therapy-send").disabled = true;
  setRunnerControlsStatus(action === "stop" ? RUNNER_STOPPING_LINE : RUNNER_RESTARTING_LINE);
  if (action === "stop") await untilRunnerStopped();
  else await untilRunnerBack();
}

function initRunnerLauncherControls() {
  $("#runner-restart").addEventListener("click", () => { void askRunnerLauncher("restart"); });
  $("#runner-stop").addEventListener("click", () => { void askRunnerLauncher("stop"); });
}
// runner-launcher-controls:end

// The plan kept for next time (design, section 9): the question a new conversation opens with, its two answers, the line that says
// what happened to the kept plan, and the button that deletes it. Every word is fixed and set with textContent.
function applyRunnerKeptPlan(on) {
  runnerTrial.keptPlanOn = on && runnerTrial.on;
  $("#runner-delete-kept-plan").hidden = !runnerTrial.keptPlanOn;
  $("#runner-resume-question").textContent = runnerTrial.keptPlanOn ? RESUME_QUESTION : "";
  $("#runner-resume-yes").textContent = runnerTrial.keptPlanOn ? RESUME_YES : "";
  $("#runner-resume-fresh").textContent = runnerTrial.keptPlanOn ? RESUME_FRESH : "";
  if (!runnerTrial.keptPlanOn) {
    showRunnerResume(false);
    setRunnerKeptPlanStatus("");
  }
}

function syncRunnerResume() {
  for (const [selector, value] of [["#runner-resume-yes", true], ["#runner-resume-fresh", false]]) {
    const button = $(selector);
    button.setAttribute("aria-pressed", runnerTrial.resumeAnswer === value ? "true" : "false");
    button.classList.toggle("selected", runnerTrial.resumeAnswer === value);
  }
}

// Shows "Pick up where we left off?" (before anything else of the new conversation, above the message box) or hides it. A question
// shown anew starts unanswered; one already shown keeps the answer the person gave.
function showRunnerResume(show) {
  if (show === true && runnerTrial.resumeShown) return;
  runnerTrial.resumeShown = show === true && runnerTrial.keptPlanOn;
  runnerTrial.resumeAnswer = null;
  $("#runner-resume").hidden = !runnerTrial.resumeShown;
  syncRunnerResume();
}

function setRunnerKeptPlanStatus(words) {
  const line = $("#runner-kept-plan-status");
  line.textContent = words;
  line.hidden = !words;
}

// When the page loads with the trial on (design, section 8): the server closes any turn of this case that a restart left
// unfinished (and delivers one that was already approved), then sends back the turns that finished after the last one this page
// showed, such as a reply that came while the page was closed. While a turn of the case is still running on the server, it waits.
// A turn the page holds only in part (its stream failed) gets what it missed; the cursor passes only turns the page shows whole.
// The answer belongs to the case it was asked for: when the owner switched to another case meanwhile, it goes into that case's
// bucket, and nothing of it shows until the owner switches back.
async function reconcileRunnerCase() {
  const caseId = state.caseId;
  const transcript = state.therapy;
  const bucket = runnerBucket(caseId);
  const epoch = runnerEpoch(caseId);
  const current = () => caseId === state.caseId && transcript === state.therapy && runnerEpoch(caseId) === epoch;
  const progress = $("#runner-progress");
  progress.hidden = false;
  progress.textContent = RUNNER_RECONCILE_LABEL;
  try {
    const response = await fetch("/v1/runner/reconcile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runnerReconcileRequest(caseId, transcript, state.runnerShownThrough))
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(payload?.turns) || payload.caseId !== caseId || runnerEpoch(caseId) !== epoch) return;
    if (!current()) {
      bucket.runnerShownThrough = showRunnerTurns(transcript, payload.turns, bucket.runnerShownThrough, bucket.inFlight);
      return;
    }
    // With the kept plan on: a new conversation opens with "Pick up where we left off?" whenever an earlier one exists.
    if (runnerTrial.keptPlanOn && payload.resume) {
      runnerTrial.hasConversation = payload.resume.hasConversation === true;
      if (runnerAsksResumeOnLoad(payload.resume)) showRunnerResume(true);
    }
    state.runnerShownThrough = showRunnerTurns(state.therapy, payload.turns, state.runnerShownThrough, runnerTrial.inFlight);
    if (payload.turns.length) {
      saveState();
      renderTherapy();
    }
  } catch {
    // The page works without it: the next message closes what a restart left unfinished.
  } finally {
    if (current()) {
      progress.hidden = true;
      progress.textContent = "";
    }
  }
}

// One trial turn on the page: the indicator with the step and the seconds so far, and the items its events add.
function beginRunnerTurn(exchangeId) {
  const newConversation = runnerTrial.newConversation;
  runnerTrial.newConversation = false;
  syncRunnerNewConversation();
  // The answer to "Pick up where we left off?" goes with this message, and the question and the kept-plan line go.
  const resume = runnerResumeField(runnerTrial.resumeShown, runnerTrial.resumeAnswer);
  if (runnerTrial.resumeShown) showRunnerResume(false);
  if (runnerTrial.keptPlanOn) setRunnerKeptPlanStatus("");
  runnerTrial.hasConversation = true;
  // Everything of this turn goes into the transcript of the case it was sent in, and shows only while that case is on the page.
  const transcript = state.therapy;
  const inFlight = runnerTrial.inFlight;
  const current = () => transcript === state.therapy;
  const progress = $("#runner-progress");
  const startedAt = Date.now();
  let step = "";
  const showProgress = () => {
    if (!current()) return;
    progress.hidden = false;
    progress.textContent = runnerProgressText(step, startedAt);
  };
  showProgress();
  const timer = setInterval(showProgress, 1000);
  const added = [];
  let finished = false;
  inFlight.add(exchangeId);
  return {
    newConversation,
    resume,
    onEvent(event) {
      if (finished) return;
      if (event?.type === "status") {
        if (typeof event.step === "string") step = event.step;
        showProgress();
        return;
      }
      const entry = runnerEventEntry(event, exchangeId);
      if (!entry) return;
      added.push(entry);
      transcript.push(entry);
      if (current()) renderTherapy();
    },
    // `result` is the answer, when there is one: what its stored turn showed and no live event brought (a JSON answer, a replay)
    // is added here, as the stream would have added it. The page writes the reply or the failure's line right after this, with
    // no wait in between, so a reconcile never sees the turn between the two.
    finish(result = null) {
      if (finished) return;
      finished = true;
      inFlight.delete(exchangeId);
      clearInterval(timer);
      if (current()) {
        progress.hidden = true;
        progress.textContent = "";
      }
      for (const entry of added) entry.thinking = false;
      if (result) transcript.push(...runnerStoredEntries(result, exchangeId, added.map((entry) => entry.kind)));
      if (current()) renderTherapy();
    }
  };
}

async function postRunnerTurn(body, turn) {
  const response = await fetch("/v1/therapy/respond", {
    method: "POST",
    headers: { "content-type": "application/json", "accept": "application/x-ndjson" },
    body: JSON.stringify(body)
  });
  if (response.ok && response.body && (response.headers.get("content-type") || "").includes("application/x-ndjson")) {
    return readRunnerStream(response, (event) => turn.onEvent(event));
  }
  const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}.`);
  return payload;
}

function runnerLine(className, words) {
  const line = document.createElement("p");
  line.className = className;
  line.textContent = words;
  return line;
}

// The state of a page that holds no case: what a first visit starts from, and every field's value once "Delete this case" ran.
function emptyPageState() {
  return {
    therapy: [],
    hypnosisHistory: [],
    settings: {},
    caseId: `case-${crypto.randomUUID()}`,
    // The runner trial: the exchange of the last turn this page showed, so a page that still shows it gets back only what
    // finished after it.
    runnerShownThrough: null,
    caseSnapshot: null,
    interventionContract: null,
    priorProcessingTier: "",
    durableCaseState: null,
    caseStateView: null,
    lastStateDiff: null,
    trackerEntries: [],
    journalEntries: [],
    lastHandoffId: null,
    handoffStatus: null,
    privateStorageMode: "unknown",
    legacyPrivateDataDetected: false
  };
}

function loadState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    const empty = emptyPageState();
    return {
      ...empty,
      settings: parsed.settings && typeof parsed.settings === "object" ? parsed.settings : {},
      caseId: typeof parsed.caseId === "string" ? parsed.caseId : empty.caseId,
      runnerShownThrough: typeof parsed.runnerShownThrough === "string" ? parsed.runnerShownThrough : null,
      legacyPrivateDataDetected: LEGACY_STORAGE_KEYS.some((key) => localStorage.getItem(key))
    };
  } catch {
    return emptyPageState();
  }
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ settings: state.settings, caseId: state.caseId, ...(state.runnerShownThrough ? { runnerShownThrough: state.runnerShownThrough } : {}) }));
  renderDataSummary();
}

function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    button.dataset.originalText = button.textContent;
    button.textContent = label;
  } else if (button.dataset.originalText) {
    button.textContent = button.dataset.originalText;
  }
  button.disabled = busy;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function compactPlan(plan, responseContract = null) {
  if (!plan || typeof plan !== "object") return null;
  const rawSecondary = Array.isArray(plan.displayTrace?.secondaryJobs) ? plan.displayTrace.secondaryJobs : (Array.isArray(plan.secondaryJobs) ? plan.secondaryJobs : []);
  const realizedIds = new Set(Array.isArray(responseContract?.realizedNodeIds) ? responseContract.realizedNodeIds : []);
  const secondaryJobs = realizedIds.size ? rawSecondary.filter((item) => realizedIds.has(item.id)) : rawSecondary;
  return {
    graphBundleVersion: plan.graphBundleVersion || null,
    primaryJob: plan.primaryJob || null,
    secondaryJobs,
    deferredNodes: Array.isArray(plan.displayTrace?.deferredNodes) ? plan.displayTrace.deferredNodes : [],
    blockedNodes: Array.isArray(plan.displayTrace?.blockedNodes) ? plan.displayTrace.blockedNodes : [],
    nextQuestion: text(plan.nextQuestion),
    sequencingNotes: Array.isArray(plan.graphTrace?.sequencingNotes) ? plan.graphTrace.sequencingNotes : [],
    coverageWarning: Array.isArray(responseContract?.missingRealizationNodeIds) && responseContract.missingRealizationNodeIds.length
      ? `Renderer omitted: ${responseContract.missingRealizationNodeIds.join(", ")}`
      : ""
  };
}

function appendPlanTrace(block, plan) {
  if (!plan?.primaryJob) return;
  const details = document.createElement("details");
  details.className = "plan-trace";
  const summary = document.createElement("summary");
  summary.textContent = "Why this route";
  details.append(summary);

  const rows = [
    ["Primary job", plan.primaryJob.title],
    ["Secondary", (plan.secondaryJobs || []).map((item) => item.title).join("; ")],
    ["Deferred", (plan.deferredNodes || []).map((item) => item.title).join("; ")],
    ["Blocked", (plan.blockedNodes || []).map((item) => item.title).join("; ")],
    ["Next discriminating question", plan.nextQuestion],
    ["Graph", plan.graphBundleVersion],
    ["Renderer coverage", plan.coverageWarning]
  ].filter(([, value]) => text(value));
  const list = document.createElement("dl");
  for (const [label, value] of rows) {
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = value;
    list.append(term, description);
  }
  details.append(list);
  block.append(details);
}


function setMessageFeedback(entry, rating) {
  const note = rating === "needs-work"
    ? (prompt("Optional: what felt wrong or missing? One sentence is enough.", entry.feedback?.note || "") || "").trim()
    : "";
  entry.feedback = { rating, note, at: new Date().toISOString() };
  saveState();
  renderTherapy();
  if (entry.ledgerId) {
    postJson("/v1/debug/feedback", {
      ledgerId: entry.ledgerId,
      rating,
      note,
      processingTier: entry.processingTier || "",
      processingMs: entry.processingMs || null,
      graphBundleVersion: entry.graphBundleVersion || ""
    }).catch(() => {});
  }
}

function appendFeedbackControls(block, entry) {
  const row = document.createElement("div");
  row.className = "feedback-controls";
  const choices = [["good", "Good"], ["needs-work", "Needs work"], ["too-slow", "Too slow"]];
  for (const [rating, label] of choices) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "feedback-button";
    if (entry.feedback?.rating === rating) button.classList.add("selected");
    button.textContent = label;
    button.addEventListener("click", () => setMessageFeedback(entry, rating));
    row.append(button);
  }
  if (entry.feedback?.note) {
    const note = document.createElement("span");
    note.className = "feedback-note";
    note.textContent = entry.feedback.note;
    row.append(note);
  }
  block.append(row);
}

function renderTherapy() {
  const root = $("#therapy-transcript");
  root.replaceChildren();
  if (!state.therapy.length) {
    const empty = document.createElement("p");
    empty.className = "small";
    empty.textContent = "No local transcript yet.";
    root.append(empty);
    return;
  }
  for (const entry of state.therapy) {
    // Runner trial items: the emergency line put into the conversation, and where a new conversation began.
    if (entry.kind === "emergency_line") {
      const item = runnerLine("runner-emergency", entry.content);
      item.setAttribute("role", "note");
      root.append(item);
      continue;
    }
    if (entry.kind === "divider") {
      root.append(runnerLine("runner-divider", entry.content));
      continue;
    }
    const block = document.createElement("div");
    block.className = `message ${entry.role === "user" ? "user" : "assistant"}`;
    const role = document.createElement("span");
    role.className = "role";
    role.textContent = entry.role === "user" ? "You" : "Inner Signal";
    const body = document.createElement("div");
    body.textContent = entry.content;
    block.append(role, body);
    if (entry.role === "assistant" && entry.kind !== "provisional") {
      appendPlanTrace(block, entry.plan);
      if (entry.processingTier && entry.kind !== "closing") {
        const tier = document.createElement("span");
        tier.className = "processing-tier";
        const timing = Number.isFinite(entry.processingMs) ? ` · ${(entry.processingMs / 1000).toFixed(1)}s` : "";
        tier.textContent = `Reasoning: ${entry.processingTier}${entry.routingReason ? ` · ${entry.routingReason}` : ""}${timing}`;
        block.append(tier);
      }
      appendFeedbackControls(block, entry);
    }
    root.append(block);
    // Outside the reply: the thinking line under a provisional reply until the full one comes, and a closed turn's reason.
    if (entry.kind === "provisional" && entry.thinking) root.append(runnerLine("runner-thinking", THINKING_LINE));
    if (entry.kind === "closing" && entry.closingReason) root.append(runnerLine("runner-closing-reason", entry.closingReason));
  }
  root.scrollTop = root.scrollHeight;
}

function recentTranscript() {
  return state.therapy.filter((item) => !RUNNER_ONLY_KINDS.includes(item.kind)).slice(-10).map((item) => `${item.role.toUpperCase()}: ${item.content}`).join("\n\n");
}

function structuredTranscript() {
  return state.therapy.filter((item) => item.id && item.exchangeId && ["user", "assistant"].includes(item.role)).map((item) => ({
    id: item.id,
    exchange_id: item.exchangeId,
    role: item.role,
    text: item.content,
    at: item.at,
    episode_id: item.episodeId || null
  }));
}

function renderCaseState(mode = "state") {
  const root = $("#case-state-output");
  if (!root) return;
  const value = mode === "diff" ? state.lastStateDiff : state.caseStateView;
  root.textContent = value ? JSON.stringify(value, null, 2) : "No structured case-state evidence is available yet.";
  $("#case-storage-status").textContent = state.privateStorageMode === "encrypted"
    ? "Encrypted private storage is active. Raw transcript and journal content are not shown here."
    : "Session-only mode: sensitive case content is held in memory and will be lost when this page closes.";
}

function renderHandoffStatus() {
  const root = $("#handoff-status");
  const exportButton = $("#export-private-handoff");
  if (!root || !exportButton) return;
  exportButton.disabled = !state.lastHandoffId;
  if (!state.handoffStatus) {
    root.textContent = "No private handoff has been created in this session.";
    return;
  }
  if (state.handoffStatus.handoff_status === "READY_FOR_FRESH_SESSION_TEST") {
    root.textContent = `Encrypted handoff ${state.lastHandoffId} was stored and verified locally. It is ready for a clean-session test; it is not complete until FRESH_SESSION_GREEN.`;
    return;
  }
  const failures = state.handoffStatus.continuation_safety?.failures ?? [];
  root.textContent = `Encrypted handoff ${state.lastHandoffId} is blocked and not continuation-safe.${failures.length ? ` ${failures.join("; ")}` : ""}`;
}

function trackerNumber(selector) {
  const raw = $(selector)?.value;
  return raw === "" || raw == null ? null : Number(raw);
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}.`);
  return payload;
}


async function getJson(url) {
  const response = await fetch(url, { headers: { "accept": "application/json" } });
  const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}.`);
  return payload;
}

async function postBinary(url, body, contentType = "application/zip") {
  const response = await fetch(url, { method: "POST", headers: { "content-type": contentType }, body });
  const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}.`);
  return payload;
}

async function downloadResponse(url, fallbackName) {
  const response = await fetch(url);
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || `Download failed with status ${response.status}.`);
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") || "";
  const filename = disposition.match(/filename="([^"]+)"/)?.[1] || fallbackName;
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(objectUrl);
}

let devDecisionJobId = "";
const roadmapActivityLabels = {
  queued: "Autonomous roadmap queued",
  auditing: "Auditing roadmap task",
  repairing: "Implementing roadmap task"
};
function formatElapsed(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) < 0) return "";
  const seconds = Math.floor(Number(ms) / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes ? `${minutes}m ${rest}s` : `${rest}s`;
}
function overallDevelopmentLabel(value) {
  return ({
    WORKING: "Working", REPAIRING: "Repairing", REVIEWING: "Reviewing",
    VERIFYING: "Verifying", LIVE_REGRESSION: "Live regression", RECOVERING: "Recovering",
    BLOCKED_AUTO_RECOVERY: "Blocked — auto-recovery", WAITING_FOR_HUMAN: "Human product decision required",
    COMPLETE: "Complete", IDLE: "Idle"
  })[value] || value || "Unknown";
}
function renderGitAutomation(gitAutomation = {}) {
  const update = gitAutomation.update || {};
  const diagnostics = gitAutomation.diagnostics || {};
  const progress = gitAutomation.progress || {};
  const commits = update.installedCommit || update.availableCommit
    ? ` · installed ${update.installedCommit || "unknown"} · available ${update.availableCommit || "unknown"}`
    : "";
  const branch = diagnostics.branch || "runtime-diagnostics";
  const pending = Number.isInteger(diagnostics.pending) ? diagnostics.pending : 0;
  const remotePath = diagnostics.path ? ` · ${diagnostics.path}` : "";
  const lastSync = diagnostics.lastSyncAt ? ` · ${new Date(diagnostics.lastSyncAt).toLocaleString()}` : "";
  const progressAssessment = ({
    ADVANCING: "advancing",
    LONG_RUNNING_STAGE: "long-running stage",
    WAITING_FOR_HUMAN: "waiting for human",
    BLOCKED: "blocked",
    COMPLETE: "complete",
    IDLE: "idle",
    WORKER_NOT_RUNNING: "worker not running"
  })[progress.assessment] || "unknown";
  const progressBranch = progress.branch || "runtime-diagnostics";
  const progressPath = progress.path ? ` · ${progress.path}` : "";
  const progressSync = progress.lastSyncAt ? ` · ${new Date(progress.lastSyncAt).toLocaleString()}` : "";
  $("#dev-git-automation").textContent = `Git update: ${update.status || "not-checked"}${commits}. Diagnostics: ${diagnostics.status || "not-synced"} · ${pending} pending · ${branch}${remotePath}${lastSync}. Progress: ${progress.status || "not-synced"} · ${progressAssessment} · ${progressBranch}${progressPath}${progressSync}`;
}
async function refreshDevelopmentStatus() {
  const summary = $("#dev-automation-summary");
  const decisionBox = $("#dev-human-decision");
  const panel = $("#dev-automation");
  try {
    const status = await getJson("/v1/dev/status");
    renderGitAutomation(status.gitAutomation);
    if (!status.enabled) {
      summary.textContent = "Development automation off";
      $("#dev-overall-state").textContent = "Off";
      panel.classList.add("compact");
      decisionBox.hidden = true;
      return;
    }
    const supervisor = status.supervisor || {};
    const overall = supervisor.overall || "IDLE";
    $("#dev-overall-state").textContent = overallDevelopmentLabel(overall);
    $("#dev-overall-state").dataset.state = overall;
    const task = supervisor.current?.task || supervisor.blockedTasks?.[0] || null;
    const rootIssue = supervisor.statusDomain === "guide-packet"
      ? supervisor.blocker || ""
      : supervisor.lastAnalysis?.root_issue || supervisor.blocker || "";
    $("#dev-overall-detail").textContent = task
      ? `${task.id}: ${task.name}${rootIssue ? ` — ${rootIssue}` : ""}`
      : (rootIssue || "No active engineering blocker.");
    const current = supervisor.current;
    $("#dev-current-stage").textContent = current
      ? `Current stage: ${current.stage || current.status || "working"}${current.model ? ` · ${current.model}` : ""}${current.elapsedMs != null ? ` · ${formatElapsed(current.elapsedMs)}` : ""}${current.detail ? ` · ${current.detail}` : ""}`
      : "Current stage: none";
    const last = supervisor.lastEvent;
    $("#dev-last-event").textContent = last
      ? `Last event: ${last.stage} ${last.status}${last.at ? ` · ${new Date(last.at).toLocaleTimeString()}` : ""}`
      : "Last event: none recorded";
    $("#dev-next-action").textContent = `Next automatic action: ${supervisor.nextAutomaticLabel || supervisor.nextAutomaticAction || "NONE"}`;
    $("#dev-human-required").textContent = supervisor.humanActionRequired ? "Human action required: Yes" : "Human action required: No";
    summary.textContent = supervisor.statusSummary || "Deterministic state is the source of truth.";
    const running = supervisor.worker?.running === true;
    const active = !["IDLE", "COMPLETE"].includes(overall);
    panel.classList.toggle("compact", !(running || active));

    const latest = status.latest;
    const activeRoadmap = status.roadmap?.active || null;
    if (supervisor.statusDomain !== "guide-packet" && latest?.status === "awaiting-human") {
      devDecisionJobId = latest.jobId;
      const packet = latest.humanDecisionPacket || {};
      $("#dev-human-reason").textContent = packet.reason || latest.humanDecisionReason || "This candidate changes substantive product policy.";
      $("#dev-human-effect").textContent = packet.behavioralEffect ? `Behavioral effect: ${packet.behavioralEffect}` : "";
      $("#dev-human-worst").textContent = packet.worstPlausibleFailure ? `Worst plausible failure: ${packet.worstPlausibleFailure}` : "";
      $("#dev-human-default").textContent = packet.recommendedDefault || "";
      decisionBox.hidden = false;
    } else if (supervisor.statusDomain !== "guide-packet" && activeRoadmap?.state?.status === "awaiting-human") {
      devDecisionJobId = `roadmap:${activeRoadmap.id}`;
      const packet = activeRoadmap.state.humanDecisionPacket || {};
      $("#dev-human-reason").textContent = packet.reason || `Roadmap task ${activeRoadmap.name} requires a product decision.`;
      $("#dev-human-effect").textContent = packet.behavioralEffect ? `Behavioral effect: ${packet.behavioralEffect}` : "";
      $("#dev-human-worst").textContent = packet.worstPlausibleFailure ? `Worst plausible failure: ${packet.worstPlausibleFailure}` : "";
      $("#dev-human-default").textContent = packet.recommendedDefault || "";
      decisionBox.hidden = false;
    } else {
      devDecisionJobId = "";
      decisionBox.hidden = true;
    }
  } catch (error) {
    $("#dev-overall-state").textContent = "Status unavailable";
    $("#dev-overall-detail").textContent = error.message;
    summary.textContent = `Development worker status unavailable: ${error.message}`;
    decisionBox.hidden = true;
  }
}

async function submitDevelopmentDecision(decision) {
  if (!devDecisionJobId) return;
  await postJson("/v1/dev/decision", { jobId: devDecisionJobId, decision });
  await refreshDevelopmentStatus();
}

function joinParts(parts) {
  return parts.map(text).filter(Boolean).join("\n\n");
}

export function renderHypnosisRoute(plan, routeId) {
  if (!plan?.gate?.routeIds?.includes(routeId)) throw new Error("Unknown hypnosis route.");
  const announcement = text(plan.appOwned?.announcements?.[routeId]);
  let body = "";
  if (routeId === "continue_inward") {
    const route = plan.components?.continue_inward || {};
    body = joinParts([route.induction, route.deepening, route.target_work, route.integration, route.return_lead]);
  } else if (routeId === "stay_external") {
    const route = plan.components?.stay_external || {};
    body = joinParts([route.grounding, route.ordinary_choice]);
  } else {
    body = text(plan.appOwned?.endBody);
  }
  return joinParts([announcement, body, plan.appOwned?.wakingReturn]);
}

function syncSpeechPlaybackControls(playback = speechPlayback.snapshot()) {
  const hasSelectedRoute = selectedRouteText.length > 0;
  const view = deriveSpeechPlaybackUi(playback, hasSelectedRoute);
  $("#speak-session").disabled = view.readDisabled;
  $("#pause-speaking").disabled = view.pauseDisabled;
  $("#resume-speaking").disabled = view.resumeDisabled;
  $("#stop-speaking").disabled = view.stopDisabled;
  $("#speech-playback-status").textContent = view.status;
}

function showPlan(plan) {
  speechPlayback.stop();
  currentPlan = plan;
  selectedRouteText = "";
  $("#hypnosis-result").hidden = false;
  $("#hypnosis-pre-gate").textContent = plan.preGateTranscript;
  $("#hypnosis-gate").hidden = false;
  $("#hypnosis-route").hidden = true;
  $("#hypnosis-route").textContent = "";
  $("#gate-title").textContent = plan.gate.title;
  $("#gate-intro").textContent = plan.gate.intro;
  $("#gate-note").textContent = plan.gate.note;
  const actions = $("#gate-actions");
  actions.replaceChildren();
  for (const routeId of plan.gate.routeIds) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = plan.gate.labels[routeId];
    button.dataset.routeId = routeId;
    button.addEventListener("click", () => selectRoute(routeId));
    actions.append(button);
  }
  syncSpeechPlaybackControls();
}

function selectRoute(routeId) {
  speechPlayback.stop();
  selectedRouteText = renderHypnosisRoute(currentPlan, routeId);
  $("#hypnosis-route").textContent = selectedRouteText;
  $("#hypnosis-route").hidden = false;
  $("#hypnosis-gate").hidden = true;
  syncSpeechPlaybackControls();
  state.hypnosisHistory.push({
    at: new Date().toISOString(),
    target: currentPlan.target,
    routeId,
    preGateTranscript: currentPlan.preGateTranscript,
    selectedRouteText,
    aftercare: currentPlan.aftercare
  });
  saveState();
}

function guideTextList(values) {
  const items = Array.isArray(values) ? values.filter(Boolean) : [];
  return items.length ? items.join(", ") : "None";
}

function guideDecisionButton(label, decision, candidateId, card) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = decision === "approve" ? "" : "secondary";
  button.textContent = label;
  if (card.status === decision) button.classList.add("selected");
  button.addEventListener("click", async () => {
    let note = "";
    if (decision === "edit") note = prompt("Describe the exact change you want. The current guide remains installed until a revised packet is reviewed.", card.ownerNote || "") || "";
    await postJson("/v1/guides/decision", { candidateId, cardId: card.id, decision, note });
    await refreshGuidePacketStatus();
    await refreshDevelopmentStatus();
  });
  return button;
}

function renderGuidePacketStatus(status) {
  guidePacketStatus = status;
  const installed = status?.installed;
  const candidate = status?.candidate;
  $("#guide-installed-summary").textContent = installed
    ? `${installed.packetVersion} · revision ${installed.packetRevision} · ${installed.graphBundleVersion || "graph version unavailable"}`
    : "No versioned packet installed; the bundled validated guides remain active.";
  $("#guide-candidate-summary").textContent = candidate
    ? `${candidate.packetVersion} · ${candidate.status} · SHA-256 ${String(candidate.packetSha256 || "").slice(0, 16)}…`
    : "No candidate staged.";
  $("#guide-verification-summary").textContent = candidate
    ? `Verified: ${candidate.verification?.ok ? "yes" : "no"}. Quality findings: ${Object.entries(candidate.verification?.qualityCounts || {}).map(([key, value]) => `${key} ${value}`).join(", ") || "none"}.`
    : "Waiting for a packet.";
  const compilation = candidate?.compilation;
  $("#guide-compilation-summary").textContent = compilation
    ? `${compilation.status} · ${compilation.compiler?.model || "compiler unavailable"} · ${compilation.report?.summary || "No summary."}`
    : candidate ? "Opus source-role compilation is pending." : "No candidate compilation.";
  const independentReview = candidate?.independentReview;
  $("#guide-review-summary").textContent = independentReview
    ? `${independentReview.status} · ${independentReview.reviewer?.model || "reviewer unavailable"} · ${independentReview.finalAudit?.summary || independentReview.independentAudit?.summary || "No summary."}`
    : candidate ? "Independent review is pending." : "No candidate review.";
  const sourceDiff = candidate?.sourceDiff;
  $("#guide-source-diff-summary").textContent = sourceDiff
    ? sourceDiff.guides.map((item) => {
        const sectionDiff = item.sectionDiff;
        const sectionSummary = sectionDiff
          ? ` · sections: added ${sectionDiff.added.length}, changed ${sectionDiff.changed.length}, removed ${sectionDiff.removed.length}`
          : "";
        return `${item.id}: ${String(item.currentSourceSha256 || "none").slice(0, 10)}… → ${String(item.candidateSourceSha256 || "none").slice(0, 10)}… (${item.changed ? "changed" : "unchanged"})${sectionSummary}`;
      }).join(" · ")
    : "No candidate source comparison.";
  const regressionStatus = candidate?.regressionStatus;
  $("#guide-regression-summary").textContent = regressionStatus
    ? `${regressionStatus.passed}/${regressionStatus.count} pass · ${regressionStatus.results.map((item) => `${item.id}: ${item.status}`).join(" · ")}`
    : candidate ? `Affected cases: ${guideTextList(candidate.affectedCases)} · exact replay pending.` : "None.";

  const cardsRoot = $("#guide-decision-cards");
  cardsRoot.replaceChildren();
  if (!candidate?.decisionCards?.length) {
    const empty = document.createElement("p");
    empty.className = "small";
    empty.textContent = "No substantive decisions are pending.";
    cardsRoot.append(empty);
  } else {
    for (const card of candidate.decisionCards) {
      const article = document.createElement("article");
      article.className = "guide-decision-card";
      const heading = document.createElement("h4");
      heading.textContent = card.title;
      const current = document.createElement("p");
      current.innerHTML = "";
      const currentStrong = document.createElement("strong"); currentStrong.textContent = "Current: ";
      current.append(currentStrong, document.createTextNode(card.current || "No equivalent installed behavior."));
      const proposed = document.createElement("p");
      const proposedStrong = document.createElement("strong"); proposedStrong.textContent = "Candidate: ";
      proposed.append(proposedStrong, document.createTextNode(card.candidate || ""));
      const effect = document.createElement("p");
      const effectStrong = document.createElement("strong"); effectStrong.textContent = "Behavioral effect: ";
      effect.append(effectStrong, document.createTextNode(card.behavioralEffect || ""));
      const worst = document.createElement("p");
      const worstStrong = document.createElement("strong"); worstStrong.textContent = "Worst plausible failure: ";
      worst.append(worstStrong, document.createTextNode(card.worstPlausibleFailure || ""));
      const meta = document.createElement("p");
      meta.className = "small";
      meta.textContent = `Provenance: ${card.provenance || "unresolved"} · Affected regressions: ${guideTextList(card.affectedRegressions)} · Decision: ${card.status || "pending"}`;
      const actions = document.createElement("div"); actions.className = "actions wrap";
      actions.append(
        guideDecisionButton("Approve", "approve", candidate.packetId, card),
        guideDecisionButton("Keep current", "keep-current", candidate.packetId, card),
        guideDecisionButton("Edit", "edit", candidate.packetId, card)
      );
      article.append(heading, current, proposed, effect, worst, meta, actions);
      cardsRoot.append(article);
    }
  }

  const qualityRoot = $("#guide-quality-summary");
  qualityRoot.replaceChildren();
  const findings = candidate?.qualityAudit?.findings || [];
  if (!findings.length) {
    qualityRoot.textContent = candidate ? "No quality findings." : "No candidate audit.";
  } else {
    for (const finding of findings.slice(0, 30)) {
      const item = document.createElement("div");
      item.className = `guide-quality-item severity-${finding.severity || "info"}`;
      const title = document.createElement("strong"); title.textContent = `${String(finding.severity || "info").toUpperCase()}: ${finding.title || finding.code}`;
      const detail = document.createElement("span"); detail.textContent = finding.detail || finding.message || "";
      item.append(title, detail);
      qualityRoot.append(item);
    }
  }
  $("#guide-packet-install").disabled = !candidate?.allApproved;
  $("#guide-packet-rollback").disabled = !(status?.history?.length);
  $("#guide-packet-export").disabled = !installed;
}

async function refreshGuidePacketStatus() {
  const status = await getJson("/v1/guides/status");
  renderGuidePacketStatus(status);
  return status;
}

function renderDataSummary() {
  const persisted = { settings: state.settings, caseId: state.caseId };
  $("#data-summary").textContent = JSON.stringify({
    sensitiveSessionMode: state.privateStorageMode,
    therapyMessagesInMemory: state.therapy.length,
    hypnosisSessionsInMemory: state.hypnosisHistory.length,
    trackerEntriesInMemory: state.trackerEntries.length,
    journalEntriesInMemory: state.journalEntries.length,
    browserStoredSettingsBytesApprox: new Blob([JSON.stringify(persisted)]).size,
    legacyPrivateDataDetected: state.legacyPrivateDataDetected
  }, null, 2);
  const legacy = $("#legacy-data-notice");
  if (legacy) legacy.hidden = !state.legacyPrivateDataDetected;
}


async function exportDiagnosticZip(button) {
  setBusy(button, true, "Collecting recovery ZIP…");
  try {
    const response = await fetch("/v1/debug/export", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state })
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `Diagnostic export failed with status ${response.status}.`);
    }
    const blob = await response.blob();
    const disposition = response.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match?.[1] || `inner-signal-diagnostic-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  } catch (error) {
    alert(`Could not export recovery ZIP: ${error.message}`);
  } finally {
    setBusy(button, false);
  }
}

function activateTab(id) {
  if (runnerTrial.on && ["hypnosis", "guides", "supervisor", "data"].includes(id)) return;
  if (id !== "hypnosis") speechPlayback.stop();
  for (const button of $$(".tab")) button.classList.toggle("active", button.dataset.tab === id);
  for (const panel of $$(".panel")) {
    const active = panel.id === id;
    panel.hidden = !active;
    panel.classList.toggle("active", active);
  }
}

// People owns its own display and requests. Its updates never refresh the conversation's case menu.
let peopleBusy = false;
let peopleListing = null;
let peopleConsent = null;
const peopleConsentNames = Object.freeze({ journal: "Journal consent", tab: "Journal-tab consent" });
const journalConfirmationEffect = "If the journal consent stood when the runner last started, confirming again can take effect at once. Otherwise it takes effect at the next start.";
const tabConfirmationEffect = "Journal-tab consent counts only while the journal consent stands.";

// The preview belongs to People. Its request and view never use the conversation's state.
let journalPreview = null;
let journalPreviewRequest = null;
let journalPreviewReadStaleCases = null;
const journalPreviewStalePeople = new WeakSet();
const journalPreviewPendingDeletes = new Set();
const journalPreviewKinds = Object.freeze({ pdf: "PDF", txt: "Text", md: "Markdown", markdown: "Markdown", docx: "Word" });

function previewPerson(caseId) {
  return peopleListing?.people.find((person) => person.caseId === caseId);
}

function canPreviewJournal(person) {
  return person?.kind === "client" && person.journalConsent === "confirmed" &&
    person.journalConsentWords === peopleListing.words.version &&
    !journalPreviewStalePeople.has(person) && !journalPreviewPendingDeletes.has(person.caseId);
}

function invalidateJournalPreview(caseId) {
  // This view is stale until a successful People read replaces it, even when the write fails.
  journalPreviewReadStaleCases?.add(caseId);
  const person = previewPerson(caseId);
  if (person) journalPreviewStalePeople.add(person);
  if (journalPreview === caseId) closeJournalPreview();
  else syncJournalPreviewButtons();
}

function clearJournalPreviewResult() {
  journalPreviewRequest?.abort();
  journalPreviewRequest = null;
  $("#runner-journal-status").textContent = "";
  $("#runner-journal-result").replaceChildren();
}

function syncJournalPreviewButtons() {
  for (const button of document.querySelectorAll("[data-journal-preview-case]")) {
    const caseId = button.dataset.journalPreviewCase;
    button.disabled = peopleBusy || !canPreviewJournal(previewPerson(caseId)) || (journalPreview !== null && caseId !== journalPreview);
  }
}

function closeJournalPreview({ restoreFocus = false } = {}) {
  const caseId = journalPreview;
  journalPreview = null;
  clearJournalPreviewResult();
  $("#runner-journal-file").value = "";
  $("#runner-journal-heading").textContent = "";
  $("#runner-journal-preview").hidden = true;
  syncJournalPreviewButtons();
  if (restoreFocus) {
    const buttons = Array.from(document.querySelectorAll("[data-journal-preview-case]"));
    buttons.find((button) => button.dataset.journalPreviewCase === caseId)?.focus({ preventScroll: true });
  }
}

function openJournalPreview(caseId) {
  const person = previewPerson(caseId);
  if (!canPreviewJournal(person) || (journalPreview !== null && journalPreview !== caseId)) return;
  journalPreview = caseId;
  $("#runner-journal-heading").textContent = `Journal preview for ${person.number}. ${person.label}`;
  $("#runner-journal-preview").hidden = false;
  syncJournalPreviewButtons();
  $("#runner-journal-file").focus({ preventScroll: true });
}

function showJournalPreview(summary) {
  const counts = [
    ["Kind", journalPreviewKinds[summary.kind]],
    ["Size", `${summary.sizeBytes.toLocaleString()} bytes`]
  ];
  if (summary.kind === "pdf") {
    counts.push(["PDF pages", summary.pdfPages], ["Pages without text", summary.pdfPagesWithoutText],
      ["Pages with a picture", summary.pdfPagesWithPictures], ["Pages whose reading order may be off", summary.pdfPagesReadingOrderReview]);
  }
  const dateOrder = summary.numericDateOrder === "day-first" ? "day first" : "month first";
  const minutes = (seconds) => (seconds / 60).toLocaleString();
  counts.push(
    ["Entries", summary.entries],
    ["Passages", summary.passages],
    ["Entries without a date of their own", summary.undatedEntries],
    ["First date read", summary.firstDate ?? "None"],
    ["Last date read", summary.lastDate ?? "None"],
    ["Days with writing", summary.writingDays],
    ["Dates that read two ways", `${summary.ambiguousDates} (${dateOrder})`],
    ["Enough passages for a cold test (24)", summary.coldTestPossible ? "Yes" : "No"],
    ["Reading pages", summary.readingPages],
    ["Pages the reading can't read", summary.unreadablePages],
    ["Estimated calls", summary.readingCalls],
    ["Estimated minutes", `${minutes(summary.readingSecondsMin)} to ${minutes(summary.readingSecondsMax)}`]
  );
  const list = document.createElement("dl");
  for (const [label, value] of counts) {
    const name = document.createElement("dt");
    const count = document.createElement("dd");
    name.textContent = label;
    count.textContent = value;
    list.append(name, count);
  }
  const result = $("#runner-journal-result");
  result.replaceChildren(list);
  if (summary.kind === "docx") {
    const omissions = document.createElement("p");
    omissions.textContent = "The preview skips headers, footers, footnotes, comments, pictures, text boxes and Word's fallback copies of those items.";
    result.append(omissions);
  }
  const notice = document.createElement("p");
  notice.textContent = "Nothing was kept, and nothing was sent anywhere. Reading it and copying it in comes with a later update.";
  result.append(notice);
}

$("#runner-journal-close").addEventListener("click", () => closeJournalPreview({ restoreFocus: true }));
$("#runner-journal-file").addEventListener("change", async (event) => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file || journalPreview === null) return;
  input.value = "";
  clearJournalPreviewResult();
  const status = $("#runner-journal-status");
  const name = file.name.toLowerCase();
  const kind = name.slice(name.lastIndexOf(".") + 1);
  if (name.endsWith(".sealed.json")) {
    status.textContent = "A sealed copy from the server comes with the copy step in a later update.";
    return;
  }
  if (!name.includes(".") || !Object.hasOwn(journalPreviewKinds, kind)) {
    status.textContent = "Choose a PDF, UTF-8 text or Markdown file, or a Word document.";
    return;
  }
  if (file.size > 64 * 1024 * 1024) {
    status.textContent = "Choose a journal file of at most 64 MB.";
    return;
  }
  const request = new AbortController();
  journalPreviewRequest = request;
  status.textContent = "Reading the preview…";
  try {
    const response = await fetch("/v1/runner/journal/preview", {
      method: "POST", referrerPolicy: "same-origin", cache: "no-store", signal: request.signal,
      headers: { "content-type": "application/octet-stream", "x-runner-case-id": journalPreview, "x-journal-kind": kind },
      body: file
    });
    const payload = await response.json();
    if (journalPreviewRequest !== request) return;
    status.textContent = "";
    if (response.ok) showJournalPreview(payload);
    else status.textContent = payload.error || "The journal preview could not be opened.";
  } catch {
    if (journalPreviewRequest === request) status.textContent = "The journal preview could not be opened.";
  } finally {
    if (journalPreviewRequest === request) journalPreviewRequest = null;
  }
});

function renderRunnerPeople() {
  if (journalPreview !== null && !canPreviewJournal(previewPerson(journalPreview))) {
    closeJournalPreview();
  }
  const rows = (peopleListing?.people ?? []).map((person) => {
    const item = document.createElement("li");
    const name = document.createElement("h3");
    name.textContent = person.kind === "own" ? person.label : `${person.number}. ${person.label}`;
    item.append(name);
    if (person.kind === "own") return item;
    if (!person.ready) {
      const waiting = document.createElement("p");
      waiting.textContent = "You can choose this client after the next Restart.";
      item.append(waiting);
    }
    for (const [part, state] of [["journal", person.journalConsent], ["tab", person.tabConsent]]) {
      const row = document.createElement("div");
      row.className = "runner-consent-row";
      const label = document.createElement("span");
      const wordsUnknown = part === "journal" && state !== "none" && person.journalConsentWords === null;
      const legacy = part === "journal" && person.journalConsentWords === 1;
      const dormant = part === "tab" && state === "confirmed" && person.journalConsent !== "confirmed";
      label.textContent = `${peopleConsentNames[part]}: ${state}`;
      if (legacy) label.textContent += " (recorded in the earlier words, version 1)";
      if (part === "journal" && person.journalWordsRecord) {
        const { confirmed_at, agreed_at, words } = person.journalWordsRecord;
        label.textContent += Date.parse(agreed_at) === Date.parse(confirmed_at)
          ? ` (recorded in the current words, version ${words})`
          : ` (confirmed on ${confirmed_at} in the earlier words (version 1), then agreed to the current words (version ${words}) on ${agreed_at})`;
      }
      if (wordsUnknown) label.textContent += " (words version unknown)";
      if (dormant) label.textContent += " (recorded and out of force until journal consent is confirmed again)";
      row.append(label);
      if (state === "unreadable") {
        item.append(row);
        continue;
      }
      const askAgain = legacy || wordsUnknown;
      for (const action of (state === "confirmed" ? (askAgain ? ["confirm", "withdraw"] : ["withdraw"]) : ["confirm"])) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.textContent = action === "withdraw" ? "Withdraw" : askAgain ? "Ask again in the new words" : "Record";
        button.setAttribute("aria-label", `${button.textContent} ${peopleConsentNames[part]} for client ${person.number}`);
        button.disabled = peopleBusy || (part === "tab" && action === "confirm" && person.journalConsent !== "confirmed");
        button.addEventListener("click", () => showRunnerConsent(person, part, action, button));
        row.append(button);
      }
      if (part === "tab" && state !== "confirmed" && person.journalConsent !== "confirmed") {
        const help = document.createElement("span");
        help.textContent = "Record the journal consent first.";
        row.append(help);
      }
      item.append(row);
    }
    if (canPreviewJournal(person)) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "secondary";
      add.textContent = "Add journal";
      add.dataset.journalPreviewCase = person.caseId;
      add.setAttribute("aria-label", `Add journal for client ${person.number}`);
      add.addEventListener("click", () => openJournalPreview(person.caseId));
      const row = document.createElement("div");
      row.className = "runner-consent-row";
      row.append(add);
      item.append(row);
    } else if (person.journalConsent === "confirmed" && person.journalConsentWords === 1) {
      const help = document.createElement("p");
      help.textContent = 'The journal preview needs consent in the new words. Choose "Ask again in the new words".';
      item.append(help);
    }
    return item;
  });
  $("#runner-people-list").replaceChildren(...rows);
  syncJournalPreviewButtons();
  $("#runner-people-refresh").disabled = peopleBusy;
  $("#runner-add-client-label").disabled = peopleBusy || !peopleListing;
  $("#runner-add-client-button").disabled = peopleBusy || !peopleListing;
}

function closeRunnerConsent({ restoreFocus = false } = {}) {
  if (restoreFocus) peopleConsent?.button.focus({ preventScroll: true });
  peopleConsent = null;
  $("#runner-consent-form").hidden = true;
}

function showRunnerConsent(person, part, action, button) {
  if (peopleBusy) return;
  const confirming = action === "confirm";
  const expected = part === "journal" ? person.journalRecord : person.tabRecord;
  peopleConsent = { caseId: person.caseId, part, action, expected, words: peopleListing.words.version, button };
  $("#runner-consent-heading").textContent = `${confirming ? "Record" : "Withdraw"} ${peopleConsentNames[part].toLowerCase()} for ${person.number}. ${person.label}`;
  $("#runner-consent-words").textContent = confirming ? peopleListing.words[part] : "";
  const confirmationEffect = part === "journal" ? journalConfirmationEffect : tabConfirmationEffect;
  $("#runner-consent-effect").textContent = confirming ? confirmationEffect : "A withdrawal holds at once.";
  $("#runner-consent-record").textContent = confirming ? "Record consent" : "Withdraw consent";
  $("#runner-consent-form").hidden = false;
  $("#runner-consent-heading").focus({ preventScroll: true });
}

async function requestRunnerPeople(url, body) {
  const options = { referrerPolicy: "same-origin", headers: { accept: "application/json" } };
  if (body !== undefined) {
    options.method = "POST";
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}.`);
  return payload;
}

async function updateRunnerPeople(change = null) {
  if (peopleBusy) return;
  closeRunnerConsent();
  peopleBusy = true;
  renderRunnerPeople();
  const status = $("#runner-people-status");
  status.textContent = change ? "Saving…" : "Loading people…";
  let saved;
  try {
    if (change) saved = await change();
    const stalePreviewCases = new Set(journalPreviewPendingDeletes);
    journalPreviewReadStaleCases = stalePreviewCases;
    try {
      const listing = await requestRunnerPeople("/v1/runner/people");
      for (const person of listing.people) {
        if (stalePreviewCases.has(person.caseId)) journalPreviewStalePeople.add(person);
      }
      peopleListing = listing;
      status.textContent = saved?.message ?? "";
    } catch (error) {
      peopleListing = null;
      status.textContent = [saved?.message, error.message].filter(Boolean).join(" ");
    } finally {
      journalPreviewReadStaleCases = null;
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    peopleBusy = false;
    renderRunnerPeople();
  }
}

$("#runner-people-tab").addEventListener("click", () => {
  if (!runnerTrial.on) return;
  const panel = $("#runner-people");
  if ($("#therapy").hidden) activateTab("therapy");
  else if (!panel.hidden) {
    panel.hidden = true;
    $("#runner-people-tab").setAttribute("aria-expanded", "false");
    closeRunnerConsent();
    $("#runner-people-tab").focus();
    return;
  }
  panel.hidden = false;
  $("#runner-people-tab").setAttribute("aria-expanded", "true");
  panel.scrollIntoView?.({ behavior: "instant", block: "start" });
  $("#runner-people-heading").focus({ preventScroll: true });
  void updateRunnerPeople();
});
$("#runner-people-refresh").addEventListener("click", () => void updateRunnerPeople());
$("#runner-people").addEventListener("runner-client-delete", ({ detail: { caseId, pending } }) => {
  if (pending) journalPreviewPendingDeletes.add(caseId);
  else journalPreviewPendingDeletes.delete(caseId);
  // A People read during the deletion may have preceded the change to the client's entry.
  invalidateJournalPreview(caseId);
});
$("#runner-add-client").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#runner-add-client-label");
  void updateRunnerPeople(async () => {
    await requestRunnerPeople("/v1/runner/people/add", { label: input.value });
    input.value = "";
    return { message: "Client added. You can choose them after the next Restart." };
  });
});
$("#runner-consent-cancel").addEventListener("click", () => closeRunnerConsent({ restoreFocus: true }));
$("#runner-consent-record").addEventListener("click", () => {
  if (!peopleConsent) return;
  const { caseId, part, action, words, expected } = peopleConsent;
  void updateRunnerPeople(async () => {
    invalidateJournalPreview(caseId);
    const { changed, wordsNotSavedAt, consentChanged } = await requestRunnerPeople("/v1/runner/consent", { caseId, part, action, expected, ...(action === "confirm" ? { words } : {}) });
    if (consentChanged) {
      const lead = changed ? "Consent recorded, then it" : "The consent";
      return { message: `${lead} changed while this was being saved (for example, from another window or the terminal), so the new words weren't recorded.` };
    }
    if (wordsNotSavedAt) {
      return { message: changed
        ? "Consent recorded. Saving the version of the words it was given in may not have finished, so the list may show it in the earlier words."
        : "The new words may not have been saved; this request changed nothing else." };
    }
    if (!changed) return { message: "The consent was already in this state." };
    if (action === "withdraw") return { message: "Consent withdrawn. The withdrawal holds at once." };
    return { message: `Consent recorded. ${part === "journal" ? journalConfirmationEffect : tabConfirmationEffect}` };
  });
});

// The menu of cases (design, point 3), the line at the top of the conversation saying whose case it is, and whether Send works:
// with the trial on, only once a case is chosen.
function showRunnerCaseChoice() {
  const select = $("#runner-client");
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Choose who this conversation is with";
  placeholder.disabled = Boolean(runnerCases.current);
  const options = runnerCases.choices.map((choice) => {
    const option = document.createElement("option");
    option.value = choice.caseId;
    option.textContent = runnerCaseWords(choice);
    return option;
  });
  select.replaceChildren(placeholder, ...options);
  select.value = runnerCases.current ?? "";
  const choice = runnerChoiceFor(runnerCases.current);
  const line = $("#runner-client-current");
  line.textContent = !runnerTrial.on ? "" : choice ? runnerConversationWords(choice)
    : runnerCases.choices.length ? "Choose who this conversation is with before writing." : "The trial's cases are unavailable right now.";
  const waiting = $("#runner-client-waiting");
  waiting.textContent = [runnerTrial.on ? runnerWaitingText(runnerCases.waiting, runnerTrial.launcher) : "", runnerTrial.on ? runnerJournalNote(choice) : ""].filter(Boolean).join(" ");
  waiting.hidden = !waiting.textContent;
  // Nothing is sent while the runner restarts or stops (its server refuses it).
  $("#therapy-send").disabled = runnerTrial.on && (!choice || ["restarting", "stopping"].includes(runnerTrial.launcher));
}

async function loadRunnerCaseState(caseId) {
  const epoch = runnerEpoch(caseId);
  if (state.privateStorageMode === "encrypted") {
    try {
      const saved = await getJson(`/v1/case/state?caseId=${encodeURIComponent(caseId)}`);
      if (caseId !== state.caseId || runnerEpoch(caseId) !== epoch) return;
      state.durableCaseState = saved.durableCaseState || null;
      state.caseStateView = saved.caseState || null;
      state.lastStateDiff = saved.caseStateDiff || null;
    } catch {}
  }
  if (caseId !== state.caseId) return;
  renderCaseState();
  renderHandoffStatus();
}

// Switching to another case (design, point 3): the page's case state goes (as when it took a case before), the trial's own page
// state of the case left is kept in its bucket, and the chosen case's comes back with its conversation through its reconcile. The
// question before the first message is asked again after every pick.
async function chooseRunnerCase(caseId) {
  if (!runnerTrial.on || caseId === runnerCases.current || !runnerChoiceFor(caseId)) return;
  // Text typed before the first pick goes with the case picked (the question before the first message still asks).
  const typedBeforePick = runnerCases.current === null ? $("#therapy-message").value : null;
  keepRunnerBucket();
  const bucket = runnerBucket(caseId);
  adoptRunnerCase(state, emptyPageState(), caseId);
  state.therapy = bucket.therapy;
  state.runnerShownThrough = bucket.runnerShownThrough;
  Object.assign(runnerTrial, { newConversation: bucket.newConversation, hasConversation: bucket.hasConversation, inFlight: bucket.inFlight });
  runnerTrial.resumeShown = bucket.resumeShown && runnerTrial.keptPlanOn;
  runnerTrial.resumeAnswer = runnerTrial.resumeShown ? bucket.resumeAnswer : null;
  $("#runner-resume").hidden = !runnerTrial.resumeShown;
  syncRunnerResume();
  syncRunnerNewConversation();
  bucket.confirmed = false;
  runnerCases.current = caseId;
  // What was typed for the case left stays with it, and the chosen case's comes back; the State & tracker forms are emptied, so
  // nothing typed for one case can be saved under another (Codex's review 1, finding 6).
  $("#therapy-message").value = typedBeforePick ?? bucket.draft;
  for (const id of ["#tracker-form", "#journal-form"]) $(id)?.reset();
  setRunnerKeptPlanStatus("");
  supervisorPanel?.clear();
  hideRunnerDetails();
  $("#runner-log-panel").replaceChildren();
  $("#runner-log-panel").hidden = true;
  $("#runner-run-log").setAttribute("aria-expanded", "false");
  $("#runner-progress").hidden = true;
  $("#runner-progress").textContent = "";
  showRunnerCaseChoice();
  saveState();
  renderTherapy();
  renderCaseState();
  renderHandoffStatus();
  await reconcileRunnerCase();
  await loadRunnerCaseState(caseId);
}

// The cases the trial's page may use, asked of the server when the page loads; with only the owner's own case, the page takes it.
async function loadRunnerCases() {
  try {
    const response = await fetch("/v1/runner/clients", { headers: { accept: "application/json" }, referrerPolicy: "same-origin", cache: "no-store" });
    const view = response.ok ? await response.json() : null;
    runnerCases.choices = runnerCaseChoices(view);
    runnerCases.waiting = Number.isSafeInteger(view?.clientsAwaitingRestart) && view.clientsAwaitingRestart > 0 ? view.clientsAwaitingRestart : 0;
  } catch {
    runnerCases.choices = [];
    runnerCases.waiting = 0;
  }
  if (runnerCases.current && !runnerChoiceFor(runnerCases.current)) runnerCases.current = null;
  showRunnerCaseChoice();
  const only = runnerCases.current ? null : runnerDefaultCaseId(runnerCases.choices);
  if (only) await chooseRunnerCase(only);
}

async function checkHealth() {
  const badge = $("#runtime-status");
  try {
    const response = await fetch("/health");
    const health = await response.json();
    if (!response.ok || !health.ok) throw new Error("Runtime health check failed.");
    const versionLabel = $("#runtime-version");
    if (versionLabel && health.version) {
      versionLabel.textContent = runnerVersionText(health);
    }
    badge.className = "status ok";
    // With the trial on, the badge shows who reads, writes and checks, not the usual app's models (the trial doesn't use them).
    badge.textContent = health.runnerTrial === "on" ? runnerArrangementText(health.runnerArrangement) : `${health.models.anthropic} + ${health.models.openai} · ${health.therapy.graphBundleVersion}`;
    applyRunnerTrial(health.runnerTrial === "on");
    applyRunnerKeptPlan(health.runnerKeptPlan === "on");
    applyRunnerFeedbackLink(health.runnerFeedbackLink === "on" ? health.feedbackPageUrl : null);
    applyRunnerLauncher(runnerLauncherState(health));
    state.privateStorageMode = health.privateCaseStorage?.available ? "encrypted" : "session_only";
    // With the trial on, the page doesn't take a case from /health (the design for clients, point 3): it asks which cases it may
    // use, takes the owner's own when that is the only one, and otherwise waits for the owner to pick; the pick brings back that
    // case's conversation (its reconcile) and its saved state.
    if (runnerTrial.on) {
      await loadRunnerCases();
      return;
    }
    if (health.privateCaseStorage?.available) {
      try {
        const saved = await getJson(`/v1/case/state?caseId=${encodeURIComponent(state.caseId)}`);
        state.durableCaseState = saved.durableCaseState || null;
        state.caseStateView = saved.caseState || null;
        state.lastStateDiff = saved.caseStateDiff || null;
      } catch {}
    }
    renderCaseState();
    renderHandoffStatus();
  } catch (error) {
    badge.className = "status error";
    badge.textContent = error.message;
  }
}

for (const button of $$(".tab")) button.addEventListener("click", () => activateTab(button.dataset.tab));
const supervisorPanel = initSupervisorPanel({ getCaseId: () => state.caseId });

$("#therapy-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = $("#therapy-message").value.trim();
  if (!message) return;
  // The page knows whether the runner trial is on before it sends anything, so its line and stream are there from the first message.
  await healthChecked;
  // With the trial on, a message goes only into a case the owner picked, and after a pick the page asks once more before the first
  // message, since a transcript can't be edited (the design for clients, point 3).
  if (runnerTrial.on) {
    const choice = runnerChoiceFor(runnerCases.current);
    if (!choice || choice.caseId !== state.caseId) {
      showRunnerCaseChoice();
      alert("Choose who this conversation is with first.");
      return;
    }
    const picked = runnerBucket(choice.caseId);
    if (runnerAsksBeforeFirstMessage(runnerCases.choices) && !picked.confirmed) {
      if (!confirm(runnerConfirmWords(choice))) return;
      picked.confirmed = true;
    }
  }
  // What this turn's answer belongs to: the case, transcript and bucket it was sent with, whatever the page shows when it comes.
  const turnCase = state.caseId;
  if (runnerTrial.on) runnerBucket(turnCase).draft = "";
  const transcript = state.therapy;
  const turnBucket = runnerTrial.on ? runnerBucket(turnCase) : null;
  const shownNow = () => transcript === state.therapy && turnCase === state.caseId;
  const button = $("#therapy-send");
  const priorTranscript = recentTranscript();
  const priorTranscriptEntries = structuredTranscript();
  const exchangeId = `exchange-${crypto.randomUUID()}`;
  const userTurnId = `${exchangeId}-user`;
  const assistantTurnId = `${exchangeId}-assistant`;
  state.therapy.push({ id: userTurnId, exchangeId, role: "user", content: message, at: new Date().toISOString() });
  saveState();
  renderTherapy();
  $("#therapy-message").value = "";
  setBusy(button, true, "Reasoning…");
  const runnerTurn = runnerTrial.on ? beginRunnerTurn(exchangeId) : null;
  try {
    const request = {
      userMessage: message,
      caseId: state.caseId,
      exchangeId,
      userTurnId,
      assistantTurnId,
      recentTranscript: priorTranscript,
      recentTranscriptEntries: priorTranscriptEntries,
      durableCaseState: state.durableCaseState,
      trackerEntries: state.trackerEntries,
      userFacts: [],
      processingMode: $("#therapy-processing-mode")?.value || "auto",
      priorCaseSnapshot: state.caseSnapshot,
      priorInterventionContract: state.interventionContract,
      priorProcessingTier: state.priorProcessingTier,
      ...(runnerTurn?.newConversation ? { newConversation: true } : {}),
      ...(runnerTurn?.resume ?? {})
    };
    const result = runnerTurn ? await postRunnerTurn(request, runnerTurn) : await postJson("/v1/therapy/respond", request);
    runnerTurn?.finish(result);
    // What happened to the kept plan in this turn, said outside the reply in fixed words (the writer can't know what was kept).
    if (runnerTurn && runnerTrial.keptPlanOn && shownNow()) setRunnerKeptPlanStatus(keptPlanStatusText(result.keptPlan));
    const answer = text(result.answer) || text(result.decision_summary) || "The runtime returned no answer text.";
    if (shownNow()) {
      state.caseSnapshot = result.caseFormulation && typeof result.caseFormulation === "object" ? result.caseFormulation : state.caseSnapshot;
      state.interventionContract = result.interventionContract && typeof result.interventionContract === "object" ? result.interventionContract : state.interventionContract;
      state.priorProcessingTier = result.processingTier || result.mode || state.priorProcessingTier || "";
      state.durableCaseState = result.durableCaseState || state.durableCaseState;
      state.caseStateView = result.caseState || state.caseStateView;
      state.lastStateDiff = result.caseStateDiff || null;
      state.privateStorageMode = result.privateCaseStorage || state.privateStorageMode;
    }
    transcript.push({
      id: assistantTurnId,
      exchangeId,
      role: "assistant",
      content: answer,
      at: new Date().toISOString(),
      ledgerId: result.decisionLedgerId,
      graphBundleVersion: result.graphBundleVersion,
      plan: compactPlan(result.interventionContract, result.responseContract),
      processingTier: result.processingTier || result.mode || "unknown",
      routingReason: result.routingReason || "",
      processingMs: Number(result.processingMs) || null,
      responseContract: result.responseContract || null,
      // A runner-trial turn closed without a reply: its notice is the reply, and the reason shows outside it.
      ...(result.closing ? { kind: "closing", closingReason: runnerClosingReason(result.closing) } : {})
    });
    // The cursor moves to this turn only if no earlier turn after it still misses its reply (a failed stream), so a reconcile
    // can bring that reply back. A turn that finished while another case was on the page moves that case's own cursor.
    if (runnerTurn && shownNow() && runnerRepliesShownAfter(state.therapy, state.runnerShownThrough)) state.runnerShownThrough = exchangeId;
    else if (runnerTurn && !shownNow() && runnerRepliesShownAfter(transcript, turnBucket.runnerShownThrough)) turnBucket.runnerShownThrough = exchangeId;
    if (shownNow()) {
      saveState();
      renderTherapy();
      renderCaseState("diff");
    }
  } catch (error) {
    runnerTurn?.finish();
    // The line belongs to its exchange, so a reply a reconcile brings back later goes after it, in the same turn.
    transcript.push({ role: "assistant", exchangeId, content: `Runtime error: ${error.message}`, at: new Date().toISOString(), error: true });
    if (shownNow()) {
      saveState();
      renderTherapy();
    }
  } finally {
    setBusy(button, false);
  }
});

let runnerLogRequest = 0;
const runnerDetailsView = createRunnerDetailsView({
  panel: $("#runner-details-panel"),
  isCurrent: () => runnerTrial.on && !$("#runner-log-panel").hidden,
  fetchDetails: async (turn) => {
    const caseId = state.caseId;
    const response = await fetch(`/v1/runner/turn-details?caseId=${encodeURIComponent(caseId)}&turn=${turn}`, { headers: { accept: "application/json" }, referrerPolicy: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error("unavailable");
    const details = await response.json();
    if (caseId !== state.caseId) throw new Error("unavailable");
    return details;
  }
});
$("#runner-run-log").addEventListener("click", async () => {
  if (!runnerTrial.on) return;
  const panel = $("#runner-log-panel");
  const button = $("#runner-run-log");
  const request = ++runnerLogRequest;
  runnerDetailsView.close(false);
  if (!panel.hidden) { panel.hidden = true; button.setAttribute("aria-expanded", "false"); return; }
  panel.hidden = false;
  button.setAttribute("aria-expanded", "true");
  panel.textContent = "Loading run log…";
  const caseId = state.caseId;
  try {
    const response = await fetch(`/v1/runner/log?caseId=${encodeURIComponent(caseId)}`, { headers: { accept: "application/json" }, referrerPolicy: "same-origin" });
    if (!response.ok) throw new Error("unavailable");
    const log = await response.json();
    if (request === runnerLogRequest && caseId === state.caseId && !panel.hidden) renderRunnerLog(panel, log, (button, turn) => runnerDetailsView.open(button, turn));
  } catch {
    if (request === runnerLogRequest && caseId === state.caseId && !panel.hidden) panel.textContent = "The run log is unavailable right now.";
  }
});

$("#runner-client").addEventListener("change", (event) => { void chooseRunnerCase(event.target.value); });

// The runner trial's "New conversation": the next message starts a new conversation on the server, which lifts the crisis
// rules' "in this conversation" limits; the risk record and the protection gate carry over.
$("#runner-new-conversation").addEventListener("click", () => {
  if (!runnerTrial.on || runnerTrial.newConversation) return;
  runnerTrial.newConversation = true;
  state.therapy.push({ role: "notice", kind: "divider", content: "New conversation", at: new Date().toISOString() });
  renderTherapy();
  syncRunnerNewConversation();
  // With the kept plan on, the new conversation opens with "Pick up where we left off?" whenever an earlier one exists.
  if (runnerTrial.keptPlanOn && (runnerTrial.hasConversation || state.therapy.some((entry) => typeof entry?.exchangeId === "string"))) showRunnerResume(true);
});

// "Pick up where we left off?": the answer goes to the server with the next message.
for (const [selector, answer] of [["#runner-resume-yes", true], ["#runner-resume-fresh", false]]) {
  $(selector).addEventListener("click", () => {
    if (!runnerTrial.resumeShown) return;
    runnerTrial.resumeAnswer = answer;
    syncRunnerResume();
  });
}

// "Delete the kept plan" (design, section 9): after the plain confirmation, the server deletes the case's kept plan (its lines leave
// the record; the conversation that holds them stays, since only deleting the case removes it). The answer is the same whether or
// not a plan was kept.
$("#runner-delete-kept-plan").addEventListener("click", async () => {
  if (!runnerTrial.keptPlanOn || !confirm(KEPT_PLAN_DELETE_NOTE)) return;
  const button = $("#runner-delete-kept-plan");
  setBusy(button, true, "Deleting…");
  try {
    const deleting = state.caseId;
    const response = await fetch("/v1/runner/kept-plan/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caseId: deleting, confirmed: true })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}.`);
    if (deleting === state.caseId) setRunnerKeptPlanStatus(KEPT_PLAN_GONE_LINE);
  } catch (error) {
    alert(`The kept plan was not deleted: ${error.message}`);
  } finally {
    setBusy(button, false);
  }
});

// After "Delete this case" succeeded (design, section 6), nothing of the case stays in the page: its state forgets every field
// that is the case's (the transcript, the tracker and journal entries, the hypnosis sessions, the case views, the handoff and any
// field added later), so the backup export and the recovery ZIP hold none of it; what the page shows of it is emptied (the
// hypnosis session on screen, the supervisor panel's text), and so are the forms with text typed for it. The settings and the case
// id stay, so the next message starts an empty case.
function clearDeletedCase() {
  forgetDeletedCase(state, emptyPageState());
  state.therapy.push({ role: "notice", kind: "divider", content: "This case was deleted", at: new Date().toISOString() });
  speechPlayback.stop();
  currentPlan = null;
  selectedRouteText = "";
  for (const id of ["#hypnosis-pre-gate", "#gate-title", "#gate-intro", "#gate-note", "#hypnosis-route"]) $(id).textContent = "";
  $("#gate-actions").replaceChildren();
  for (const id of ["#hypnosis-result", "#hypnosis-gate", "#hypnosis-route"]) $(id).hidden = true;
  $("#therapy-message").value = "";
  for (const id of ["#hypnosis-form", "#tracker-form", "#journal-form"]) $(id)?.reset();
  supervisorPanel?.clear();
  runnerTrial.newConversation = false;
  syncRunnerNewConversation();
  // The deleted case's kept plan went with it: no question about an earlier conversation, and no line about a plan.
  $("#runner-log-panel").replaceChildren();
  hideRunnerDetails();
  $("#runner-log-panel").hidden = true;
  $("#runner-run-log").setAttribute("aria-expanded", "false");
  runnerTrial.hasConversation = false;
  showRunnerResume(false);
  setRunnerKeptPlanStatus("");
  syncSpeechPlaybackControls();
  keepRunnerBucket();
  saveState();
  renderTherapy();
  renderCaseState();
  renderHandoffStatus();
}

// The runner trial's "Delete this case" (design, section 6): once the person types DELETE, the server removes this case from this
// computer (its conversations, risk record and handoffs, and the files that name it), and then the page forgets it too. The page
// keeps its case id, so the next message starts an empty case.
$("#runner-delete-case").addEventListener("click", async () => {
  if (!runnerTrial.on) return;
  const choice = runnerChoiceFor(state.caseId);
  if (!choice) return;
  const typed = prompt(`${runnerConversationWords(choice)}. This deletes this case from this computer: every conversation, its risk record, its handoffs and any copy of a journal. It can't be undone. Type DELETE to delete it.`);
  if (typeof typed !== "string" || typed.trim() !== "DELETE") return;
  const button = $("#runner-delete-case");
  setBusy(button, true, "Deleting…");
  const deleting = state.caseId;
  const peoplePanel = $("#runner-people");
  const tellPeopleAboutDelete = (pending) => {
    if (choice.kind === "client") {
      const { CustomEvent } = peoplePanel.ownerDocument.defaultView;
      peoplePanel.dispatchEvent(new CustomEvent("runner-client-delete", { detail: { caseId: deleting, pending } }));
    }
  };
  try {
    // The answer belongs to the case it was asked for: when the owner switched meanwhile, that case's bucket goes, and the case on
    // the page stays as it is (Codex's review 1, finding 5).
    tellPeopleAboutDelete(true);
    const response = await fetch("/v1/case/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caseId: deleting, confirmation: "DELETE" })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}.`);
    runnerCases.epochs.set(deleting, runnerEpoch(deleting) + 1);
    if (deleting === state.caseId) clearDeletedCase();
    else runnerCases.buckets.delete(deleting);
    if (payload.handoffsKept) alert(`${payload.handoffsKept} handoff file(s) couldn't be confirmed as this case's and were kept.`);
    const leftovers = runnerLeftoversText(payload.cleanupLeft);
    if (leftovers) alert(`${runnerConversationWords(choice)}. ${leftovers}`);
  } catch (error) {
    // Whether the case is still in the vault isn't known here (an earlier Delete may have removed it, or an answer may be lost).
    alert(`Delete didn't finish: ${error.message}`);
  } finally {
    tellPeopleAboutDelete(false);
    setBusy(button, false);
  }
});

$("#clear-therapy").addEventListener("click", () => {
  // Emptied in place, so a runner trial turn still being received keeps showing in this case's view.
  state.therapy.splice(0, state.therapy.length);
  state.caseSnapshot = null;
  state.interventionContract = null;
  state.priorProcessingTier = "";
  state.durableCaseState = null;
  state.caseStateView = null;
  state.lastStateDiff = null;
  saveState();
  renderTherapy();
  renderCaseState();
});

$("#hypnosis-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#hypnosis-compile");
  setBusy(button, true, "Compiling and reviewing…");
  $("#hypnosis-result").hidden = true;
  try {
    const target = $("#hypnosis-target").value.trim();
    const context = $("#hypnosis-context").value.trim();
    const result = await postJson("/v1/hypnosis/compile", {
      userMessage: `Create a structured awake hypnosis session for this target: ${target}`,
      recentTranscript: context,
      userFacts: ["The application must own consent, route selection, route isolation, and the waking return."],
      hypnosisRequest: {
        target,
        relationship: $("#hypnosis-relationship").value,
        language: "en",
        depth: $("#hypnosis-depth").value,
        sessionType: "awake",
        durationMinutes: Number($("#hypnosis-duration").value),
        protectorGateRequired: true,
        fullyAwakeAfterward: true,
        notes: ["Do not treat silence, persistence, stillness, or lack of objection as consent."]
      }
    });
    if (!result.releaseable || !result.playbackPlan) throw new Error("The compiler blocked this session rather than weakening the contract.");
    showPlan(result.playbackPlan);
  } catch (error) {
    $("#hypnosis-result").hidden = false;
    $("#hypnosis-pre-gate").textContent = `Runtime error: ${error.message}`;
    $("#hypnosis-gate").hidden = true;
  } finally {
    setBusy(button, false);
  }
});

$("#speak-session").addEventListener("click", () => speechPlayback.start(selectedRouteText));
$("#pause-speaking").addEventListener("click", () => speechPlayback.pause());
$("#resume-speaking").addEventListener("click", () => speechPlayback.resume());
$("#stop-speaking").addEventListener("click", () => speechPlayback.stop());
document.addEventListener("visibilitychange", () => {
  speechPlayback.handleVisibilityChange(document.visibilityState);
});
window.addEventListener("pagehide", () => speechPlayback.stop());

$("#export-diagnostic").addEventListener("click", (event) => exportDiagnosticZip(event.currentTarget));
$("#export-diagnostic-data").addEventListener("click", (event) => exportDiagnosticZip(event.currentTarget));

$("#export-data").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ format: "inner-signal-backup-v1", exportedAt: new Date().toISOString(), state }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `inner-signal-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
});

$("#import-data").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const parsed = JSON.parse(await file.text());
  if (parsed.format !== "inner-signal-backup-v1" || !parsed.state) throw new Error("Unrecognized backup format.");
  state.therapy = Array.isArray(parsed.state.therapy) ? parsed.state.therapy : [];
  state.hypnosisHistory = Array.isArray(parsed.state.hypnosisHistory) ? parsed.state.hypnosisHistory : [];
  state.settings = parsed.state.settings && typeof parsed.state.settings === "object" ? parsed.state.settings : {};
  state.caseSnapshot = parsed.state.caseSnapshot && typeof parsed.state.caseSnapshot === "object" ? parsed.state.caseSnapshot : null;
  state.interventionContract = parsed.state.interventionContract && typeof parsed.state.interventionContract === "object" ? parsed.state.interventionContract : null;
  state.priorProcessingTier = typeof parsed.state.priorProcessingTier === "string" ? parsed.state.priorProcessingTier : "";
  state.durableCaseState = parsed.state.durableCaseState && typeof parsed.state.durableCaseState === "object" ? parsed.state.durableCaseState : null;
  state.caseStateView = parsed.state.caseStateView && typeof parsed.state.caseStateView === "object" ? parsed.state.caseStateView : null;
  state.lastStateDiff = parsed.state.lastStateDiff && typeof parsed.state.lastStateDiff === "object" ? parsed.state.lastStateDiff : null;
  state.trackerEntries = Array.isArray(parsed.state.trackerEntries) ? parsed.state.trackerEntries : [];
  state.journalEntries = Array.isArray(parsed.state.journalEntries) ? parsed.state.journalEntries : [];
  saveState();
  renderTherapy();
  renderCaseState();
  renderDataSummary();
});

$("#erase-data").addEventListener("click", () => {
  if (!confirm("Erase Inner Signal settings and any legacy transcript or session data from this browser? Encrypted server-side case data is not deleted by this action.")) return;
  localStorage.removeItem(STORAGE_KEY);
  for (const key of LEGACY_STORAGE_KEYS) localStorage.removeItem(key);
  state.therapy = [];
  state.hypnosisHistory = [];
  state.settings = {};
  state.caseSnapshot = null;
  state.interventionContract = null;
  state.priorProcessingTier = "";
  state.durableCaseState = null;
  state.caseStateView = null;
  state.lastStateDiff = null;
  state.trackerEntries = [];
  state.journalEntries = [];
  state.lastHandoffId = null;
  state.handoffStatus = null;
  state.runnerShownThrough = null;
  state.legacyPrivateDataDetected = false;
  renderTherapy();
  renderCaseState();
  renderHandoffStatus();
  renderDataSummary();
});

for (const id of ["#open-current-state", "#show-current-state"]) $(id)?.addEventListener("click", () => {
  activateTab("case-state");
  renderCaseState("state");
});
for (const id of ["#open-state-diff", "#show-state-diff"]) $(id)?.addEventListener("click", () => {
  activateTab("case-state");
  renderCaseState("diff");
});

$("#create-handoff")?.addEventListener("click", async (event) => {
  const button = event.currentTarget;
  setBusy(button, true, "Creating…");
  // A handoff belongs to the case it was made for: shown only while that case is on the page.
  const handoffCase = state.caseId;
  const handoffEpoch = runnerEpoch(handoffCase);
  try {
    const result = await postJson("/v1/case/handoff", { caseId: handoffCase });
    if (handoffCase !== state.caseId || runnerEpoch(handoffCase) !== handoffEpoch) return;
    state.lastHandoffId = result.handoff_id;
    state.handoffStatus = result;
    renderHandoffStatus();
  } catch (error) {
    if (handoffCase !== state.caseId || runnerEpoch(handoffCase) !== handoffEpoch) return;
    state.lastHandoffId = null;
    state.handoffStatus = null;
    renderHandoffStatus();
    alert(`Could not create private handoff: ${error.message}`);
  } finally {
    setBusy(button, false);
  }
});

$("#export-private-handoff")?.addEventListener("click", () => {
  if (!state.lastHandoffId) return;
  const query = new URLSearchParams({ caseId: state.caseId, handoffId: state.lastHandoffId });
  downloadResponse(`/v1/case/handoff/export?${query}`, "inner-signal-private-handoff.vault.json").catch((error) => alert(`Could not export private handoff: ${error.message}`));
});

$("#tracker-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#tracker-save");
  const thc = $("#tracker-thc").value;
  const note = $("#tracker-note").value.trim();
  const entry = {
    schema_version: 1,
    id: `tracker-${crypto.randomUUID()}`,
    observed_at: new Date().toISOString(),
    sleep_duration_hours: trackerNumber("#tracker-sleep-hours"),
    sleep_quality: trackerNumber("#tracker-sleep-quality"),
    pain_intensity: trackerNumber("#tracker-pain"),
    anxiety: trackerNumber("#tracker-anxiety"),
    stability: trackerNumber("#tracker-stability"),
    unreality: trackerNumber("#tracker-unreality"),
    division: trackerNumber("#tracker-division"),
    functioning: trackerNumber("#tracker-functioning"),
    shaking_minutes: trackerNumber("#tracker-shaking-minutes"),
    thc_used: thc === "" ? null : thc === "yes",
    stressors_events: note ? [note] : []
  };
  // Saved into the case it was written for, whatever the page shows when the answer comes.
  const entryCase = state.caseId;
  const entries = state.trackerEntries;
  entries.push(entry);
  setBusy(button, true, "Saving…");
  try {
    if (state.privateStorageMode === "encrypted") await postJson("/v1/case/tracker", { caseId: entryCase, entry });
    event.currentTarget.reset();
    renderDataSummary();
    $("#case-storage-status").textContent = state.privateStorageMode === "encrypted"
      ? "Trajectory entry saved in encrypted private storage. Tracking remains descriptive, not causal."
      : "Trajectory entry saved for this session only. Tracking remains descriptive, not causal.";
  } catch (error) {
    entries.splice(0, entries.length, ...entries.filter((item) => item.id !== entry.id));
    alert(`Could not save trajectory entry: ${error.message}`);
  } finally {
    setBusy(button, false);
  }
});

$("#journal-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#journal-save");
  const entry = { id: `journal-${crypto.randomUUID()}`, observed_at: new Date().toISOString(), kind: $("#journal-kind").value, text: $("#journal-text").value.trim() };
  const entryCase = state.caseId;
  const entries = state.journalEntries;
  entries.push(entry);
  setBusy(button, true, "Saving…");
  try {
    if (state.privateStorageMode === "encrypted") await postJson("/v1/case/journal", { caseId: entryCase, entry });
    event.currentTarget.reset();
    $("#case-storage-status").textContent = state.privateStorageMode === "encrypted"
      ? "Private note saved in encrypted storage. Its contents are not displayed in the case-state view."
      : "Private note remains session-only and will be lost when this page closes.";
  } catch (error) {
    entries.splice(0, entries.length, ...entries.filter((item) => item.id !== entry.id));
    alert(`Could not save private note: ${error.message}`);
  } finally {
    setBusy(button, false);
  }
});

$("#guide-packet-import").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    await postBinary("/v1/guides/import", file);
    await refreshGuidePacketStatus();
    await refreshDevelopmentStatus();
    activateTab("guides");
  } catch (error) {
    alert(`Guide packet import failed: ${error.message}`);
  } finally {
    event.target.value = "";
  }
});
$("#guide-refresh").addEventListener("click", () => refreshGuidePacketStatus().catch((error) => alert(error.message)));
$("#guide-packet-install").addEventListener("click", async () => {
  const candidateId = guidePacketStatus?.candidate?.packetId;
  if (!candidateId) return;
  if (!confirm("Install this fully approved guide packet and preserve the current packet for rollback?")) return;
  await postJson("/v1/guides/install", { candidateId });
  await refreshGuidePacketStatus();
  await checkHealth();
});
$("#guide-packet-rollback").addEventListener("click", async () => {
  if (!confirm("Roll back to the immediately previous validated guide packet?")) return;
  await postJson("/v1/guides/rollback", {});
  await refreshGuidePacketStatus();
  await checkHealth();
});
$("#guide-packet-export").addEventListener("click", () => downloadResponse("/v1/guides/export", "inner-signal-guide-packet-installed.zip").catch((error) => alert(error.message)));

initRunnerLauncherControls();
$("#dev-approve").addEventListener("click", () => submitDevelopmentDecision("approve").catch((error) => alert(error.message)));
$("#dev-reject").addEventListener("click", () => submitDevelopmentDecision("reject").catch((error) => alert(error.message)));

renderTherapy();
renderDataSummary();
renderCaseState();
saveState();
syncSpeechPlaybackControls();
healthChecked = checkHealth();
healthChecked.then(() => {
  if (!runnerTrial.on) {
    refreshDevelopmentStatus();
    refreshGuidePacketStatus().catch(() => {});
  }
});
setInterval(() => { if (!runnerTrial.on) refreshDevelopmentStatus(); }, 5000);
