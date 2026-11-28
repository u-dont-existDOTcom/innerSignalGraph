# Private case continuity and fresh-session access

Status: merged PR #49 extends the encrypted case store with the InnerSignal Universal Handoff Binding and its complementary private mutation/audit orchestration path. `InnerSignal Private Continuity` remains deliberately read-only. Synthetic acceptance proves an immutable encrypted handoff can be created in Session A and loaded in a separate Session B using only `handoff_id` plus authorized transport context, including a history larger than 100,000 characters split into deterministic chunks no larger than 20,000 bytes. It also proves append-only transcript completions, immutable candidate versions, exact-version audits, bounded reconstruction, independent-auditor separation, and explicit approval/sent transitions. The real owner-supplied source remains outside Git.

## Acceptance contract

A case is continuation-safe only when an authorized loader, starting with no prior session memory, can use a stable case ID to recover all of the following:

1. current structured case state;
2. the last state diff;
3. the exact active therapy episode from its declared semantic start through the latest turn, with no missing, reordered, foreign-episode, or truncated turns;
4. the exact versioned pending candidate response, or an exact transcript-bound delivery completion after the candidate is sent;
5. older raw turns by query, provenance/item ID, or time range;
6. the current therapeutic episode; and
7. the constitution version/reference, without copying the constitution into the case.

`loadCaseContext`, `loadHandoff`, and the MCP `load_case_context` / `load_handoff` tools enforce this gate. A private non-enumerable alias locator additionally lets `load_case_context_by_alias` resolve a user-supplied case name to its opaque case ID before applying the same authorization and continuation-safety gate. Alias locators contain only a normalized-alias SHA-256 digest plus the opaque case ID; there is no list/search-all-cases tool. They fail with the same generic authorization boundary rather than disclosing whether an alias exists. These routes fail with `CASE_NOT_CONTINUATION_SAFE` rather than returning a public fixture, a summary, a hash, or regenerated prose when a required artifact is absent. `Create Handoff` may still freeze an incomplete snapshot, but it is labeled `BLOCKED_CONTINUATION_UNSAFE`; local encrypted round-trip alone remains `PENDING_FRESH_SESSION`, never `FRESH_SESSION_GREEN`. None of these APIs returns hidden model reasoning.

## Candidate audit and reconstruction gate

`src/supervisor/private-candidate-lifecycle.mjs` is the binding runtime rule. Audit approval is tied to the exact candidate ID, version, and encrypted exact-byte digest. Any substantive repair or reconstruction creates a new immutable child candidate in `reconstructed_pending_audit`, supersedes its parent, starts with no audit evidence or approval, and blocks delivery until that exact version passes a fresh independent audit and receives exact-version delivery approval. A parent audit never certifies changed bytes. The reconstruction producer cannot serve as its independent auditor, and a same-context self-critique cannot create delivery approval.

The independent audit of a reconstructed candidate must explicitly check causal overclaim, leading presuppositions, overly specific homework/tracking, verbosity/repetition, reduced information gain, safety inflation or underreaction, telos/steering drift, history omissions, hypothesis rigidification, unjustified treatment or behavior recommendations, and replacement of one problem with another. After two repair cycles, unresolved substantive/high findings route to the smallest discriminating question, explicit uncertainty, or blocked delivery; a third reconstruction is rejected.

Structured audit output produced by an independent auditor can be persisted later by the backend through `persistPrivateCandidateAuditResult`; the auditor-facing continuity service itself receives no mutation tool. `src/supervisor/private-case-orchestration.mjs` owns the retry-safe append/audit/reconstruction/handoff/approval/sent sequence. Its operator CLI accepts only protected files outside the checkout and a transport-owned token from the environment. See `docs/superpowers/specs/2026-09-10-private-case-mutation-orchestration.md`.

For ordinary app use, `src/supervisor/private-therapy-turn-controller.mjs` now owns the complete lifecycle behind the single `/v1/therapy/respond` request. It first persists an encrypted exact inbound record, produces an immutable candidate, starts a packet-only inference request whose actual provider response/session identity differs from the producer, binds the resulting audit to the exact candidate ID/version/digest, and atomically approves and delivers only a sufficient PASS. A substantive FAIL is persisted and automatically enters a separate repair context followed by another fresh audit. Two repair cycles are the hard maximum; a final substantive FAIL produces the current episode's one-line discriminating question and never creates a third repair. While `INNER_SIGNAL_OWNER_FALLBACK` is on (off by default, read like `INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS`, and reported by the server's `/health` as `ownerFallback`: `"off"` or `"on"`), on the four risk routes (`OWNER_FALLBACK_ROUTE_IDS`: `IC.SAFETY_ORIENTATION`, `IC.SUICIDAL_SELF_DEATH_INQUIRY`, `IC.SUICIDAL_ADULT_SEAT` and `IC.PRECIOUS_HUMAN_OPPORTUNITY`; owner question 55, answer A) it delivers instead the fixed message in `src/supervisor/owner-fallback-message.mjs`, recorded as kind `owner_fallback`: on the inquiry, adult-seat and precious-opportunity routes in place of the unaudited stored question, on the safety route when no sendable stored question exists, and on any of the four when an unresolved role or belief finding would otherwise end the turn as `PRIVATE_DISCRIMINATOR_ROLE_BELIEF_BLOCKED` (the turn is then finished, and the next message is accepted). The owner approved the wording as written (owner question 54, answer A, 1 Nov 2026, 12:00 UTC; the approval is recorded in the constant's comment). On every other route an unresolved role or belief finding still blocks the stored question, as before. With the setting off every route behaves exactly as it did before the fallback existed, a role or belief hold included, and no `owner_fallback` is ever written. Reading a saved fallback never depends on the setting: the validators and the store accept `owner_fallback` either way, so switching the setting off later cannot make a case that already holds one unreadable. A build older than this change cannot open a case once an `owner_fallback` discriminator is saved, even before it is delivered, so the sequence is: deploy with the setting off and check `/health`; switch it on, with the owner's yes, once the deploy is verified. Rolling back to a build older than this change is safe while the setting has stayed off; once fallbacks exist, any later rollback target must be a build from this change on. Findings under `SELF_DIRECTED_RISK_UNDERREACTION`, `SELF_DIRECTED_RISK_OVERREACTION` and `LONGITUDINAL_CONTEXT_MISSING` are stored as record-only (`record_only: true`, stored severity capped at `medium`, the reported one kept in `reported_severity`): they never block and never start a repair. The audit packet also carries `trajectory_digest`, worked out in code from the stored case without a model call: the whole-case turn count, where the current episode started, the route sequence, earlier turns about the person's own life that are outside the verbatim window (counting the three suicide routes and any reading above absent still in the record's 20-entry history, with `counts_are_a_lower_bound` set when readings have left it), and the `self_directed_risk` record. Up to three exact older turns are added to the audit packet and the repair packet only (never to the extraction or writing prompts): the turn that holds the person's highest earlier reading (the latest when several are equal) and the first turn at that same level (the earliest one still in the 20-entry history), both for as long as the record holds a level and for ten planned turns after it is lowered to absent, and the turn of the first reading above absent (stored once in the record's `first_reading`, outside the 20-entry history), for the rest of the case; a turn that is more than one of these is added once; none is counted as older raw evidence for the continuation gate. Operational invocation failures are retried only within `PRIVATE_RUNTIME_INVOCATION_ATTEMPTS` and otherwise return a concise failure without exposing or delivering the candidate.

The controller is restart-safe because semantic transitions and invocation attempts live in the encrypted record. Completed invocation output needed for recovery remains inside that record, not in a public ledger or HTTP error. A replay of an already delivered runtime-turn ID returns the exact persisted delivery without another model call. This automatic path replaces owner-mediated movement of candidates, audits, and handoff IDs during ordinary therapy; the backend-only operator CLI remains available for explicit migration/recovery work.

Handoff fidelity remains separate from candidate-audit and reconstruction-audit fidelity. Newly compiled private handoffs include a `candidate_lifecycle` component with the current candidate ID/version, parent and lineage, status, current version-bound audit status, previous findings, reconstruction-audit status, and delivery block. Schema-v3 handoffs created after delivery also include a `delivery_completion` projection whose candidate digest, approving audit, assistant turn, replied-to user turn, and timestamp are validated against the exact persisted transcript. Pre-binding immutable handoffs remain readable but carry no inferred approval; their pending candidate must pass the current fresh audit gate.

## Delivery states and communication evidence

A candidate that reads `sent` says little by itself: the application may have committed its exact bytes to the transcript, an operator may only have marked a status, or the owner may have reported sending the text. `src/storage/private-case-communication.mjs` derives a `communication_projection` from the record on every read (never from caller input) and keeps these apart. It is part of `loadCaseContext` and of every newly compiled handoff.

| State | Audience | Delivery evidence | Meaning |
| --- | --- | --- | --- |
| `draft` | client | `none` | A candidate version that no evidence says reached the client, including a failed or superseded one. An unsent draft can never count as delivered history. |
| `exposed` / `exported` | client or supervisor | `none` | The text, or a companion such as a translation, was shown to the supervisor or exported. This is never client delivery. |
| `reported_sent` | client | `owner_reported_sent` | The owner reported sending the text. It names an exact candidate version or an exact stored user/assistant pair; an ambiguous report names several candidates and stays unresolved. |
| `app_committed` | client | `application_persisted` | The application appended these exact bytes as the assistant turn answering a stored user turn, under the approving audit. |
| `unknown` | unknown | `unknown` | A raw `sent` status with no transcript proof, and assistant turns that nothing vouches for. Nothing is promoted from these. |

The projection lists `confirmed_or_reported_client_outbound` (only `app_committed` and `reported_sent`), `supervisor_only_artifacts` (drafts, exposures and exports) and `unresolved_delivery` (`unknown` items and ambiguous reports), each bounded with an explicit omitted count. Transport and recipient acknowledgement are reserved evidence levels that nothing records yet.

Each delivery exit resolves through one function, `resolveCandidateAppDelivery`, so the case context, the projection and the handoff cannot disagree:

- `deliverCandidateResponse` and the automatic `deliverPrivateRuntimeCandidate` both append the assistant turn to the exact inbound user turn's exchange and record `sent_with_audit_id`, `sent_turn_id` and `sent_in_reply_to_turn_id` on the candidate. A reply takes the user turn's episode, or the current episode when the user turn has none, and that rule is what the handoff validator accepts.
- A runtime delivery made before candidates carried those identifiers still resolves, from the runtime turn's own delivery receipt. No stored record is migrated.
- `deliverPrivateRuntimeDiscriminator` appends the discriminating question, or on the two risk routes the owner fallback message, and is listed as `app_committed` (route `runtime_discriminator` or `runtime_owner_fallback`); the failed drafts stay `draft`.
- `markCandidateSent` stays a legacy status-only transition. It now records `sent_status_only`, resolves to `unknown`, never supplies delivery evidence, and a later `deliverCandidateResponse` is refused rather than upgrading it.

Observations that are not application deliveries are appended with `recordCommunicationEvent` as immutable events (`exposed`, `exported`, `reported_sent`, or a `retraction` of an earlier event). An event never changes a candidate, writes an audit or approves anything; each event binds the exact bytes it names, a replay of the same event is a no-op, and a correction retracts the earlier event and records a new one. Provenance states how the observation reached the store: `owner_action` (a report the owner made through a verified path, recorded by trusted server code), `agent_relayed` (an authenticated agent relaying the owner's words) or `application`. The access service fixes every event it records to `agent_relayed`, so a caller cannot claim a verified owner event. Slice 1 itself exposed no end-user route that records an `owner_action` event. The owner's own report-sent route is described under "Controlled supervisor drafts and exact-bytes export" below; the importer remains later work.

An owner-reported delivery of an earlier reply is continuity provenance only. When no candidate governs the next decision and an `owner_action` report names the stored user/assistant pair that ends the transcript, `loadCaseContext` and the handoff carry `historical_delivery_completion`, and continuation no longer fails for lack of an exact candidate. The checkpoint binds the exact stored bytes by digest, records the reported send time or states that it is unavailable, and invents no earlier audit, candidate or approval. A newer turn, a retraction, an `agent_relayed` report, or a governing candidate each leave it out. A candidate governs while it is unsent in any active status (awaiting audit, audit failed, audited or approved) or is the latest sent candidate, even where the context selects only one awaiting audit; a packet that carries the checkpoint next to a pending candidate or a candidate delivery is invalid.

Compatibility: the encrypted record stays at version 7. `communication_events` is an additive top-level field; a record without it loads as no events, which says nothing about what was sent, and code from before the field preserves it through its own writes. The handoff packet stays at version 4 with two optional components, `communication_projection` and `historical_delivery_completion`, covered by the component manifest. An older reader that does not know them cannot verify the manifest of a handoff compiled after this change, so roll forward rather than back once such handoffs exist; handoffs compiled earlier remain readable.

This establishes that the authoritative context distinguishes draft, exposed, exported, reported-sent and app-committed text. It does not enforce anything about relevant history yet: using this evidence to decide what a reply may rely on is later work.

## Controlled supervisor drafts and exact-bytes export

A supervisor (a person or a host working with the owner) can have a draft reply to the client's newest message reviewed on the same private backend the automatic runtime uses, and can copy out only the exact text that passed. Four internal operations in `src/supervisor/private-supervisor-draft.mjs` do this through the access service and the encrypted store; the pure rules are in `src/storage/private-case-supervisor.mjs` and the stored shapes in `schemas/private-case/supervisor-artifact-v1.schema.json`. They are reachable through the loopback app (`POST /v1/case/supervisor/{prepare,submit,export,report-sent}` and the "Supervisor" panel in `apps/web`) and, only where a deployment turns them on, through five private MCP connector tools (see "Connector tools for reply drafts" below). **With that setting off, which is the default, the private MCP connector stays read-only**: it advertises none of them and no tool call reaches them.

- **`prepareResponseContext`** returns a case-authorized snapshot: the newest client turn, the digest of the case state a draft will be written against (the *basis*), the drafts so far, what the case can truthfully say about who has seen what, and a `review_scope` that states what an approval does and does not cover. It first records any current messages the owner supplies, as `client_message` (words the client wrote that are not in the transcript) or `supervisor_revision` (the supervisor's own instruction). These are separate inputs, never transcript turns and never mistaken for each other.
- **`submitCandidateForReview`** admits one draft. `external_draft` stores the exact client-language bytes the caller sent as an ordinary immutable candidate, marks the original writer `not_attested` (nothing here can verify who wrote them), and does not rewrite them. `backend_produced` has the existing runtime write the reply to the newest client message, with its usual inclusion receipts. Either way the existing independent audit judges the exact stored bytes, with the existing bounded repair (two cycles); an external draft that passes the full audit is admitted as written. If the repair limit is reached the review ends `blocked`, nothing is approved and there is no fallback text. Review runs behind one decision point (`admissionCheck`, then `assessSupervisorArtifact`), where a later shared source-support validator attaches.
- **`getApprovedResponseArtifact`** is the only way the approved bytes leave the application. In the same write that records the export, the store checks that the bytes match the audited candidate, the audit passed and approved those bytes, the draft is still the current candidate, and the case has not moved on (a newer client message or any other transcript change, a transcript correction, a protective-compatibility change, a delivery correction, an owner input added after the draft, or a newer draft). The access service has already re-checked, on this call, that the caller's authorization is current, so a revoked caller gets no new export. A refusal names fixed reasons (`SUPERVISOR_ARTIFACT_STALE` or `SUPERVISOR_ARTIFACT_NOT_APPROVED` with a list such as `newer_client_message`), never case content. An export is recorded as `exported`, is never counted as sent, and a replay returns the same artifact without a second event. The artifact id is an opaque handle that resolves only inside a case the caller is authorized for; it is not a link and grants nothing.
- **`recordReportedDelivery`** records that the owner reports sending a draft. It is a different fact from the export. When the owner's own app reports it, the event is `owner_action` and `owner_verified`; an authenticated agent that merely asserts the same words keeps slice 1's weaker `agent_relayed`, whatever it claims. A report with no artifact id resolves to the one exported, unreported draft without another confirmation; with several, it is recorded as an ambiguous report that reports none of them. The send time is `unavailable` unless supplied.
- **English companion.** A draft may carry a supervisor-language rendering, stored as its own artifact bound to the exact candidate bytes, addressed to the supervisor, never allowed to be sent to the client, and recorded as `exported` to the supervisor only. Its meaning is marked `unreviewed`, because no existing auditor judges a translation. Any change to the client-language text is a new submission with a new audit; edited bytes inherit no approval, and the companion of the old bytes does not attach to them.

**Who is calling.** The server decides the channel from how the request was authenticated, never from a request field. The owner's app sends no credential of its own (the server holds the owner's authorization), so a request without one is the owner channel, and a request carrying its own bearer token is an authenticated agent, which is not held to the browser checks below and is recorded as `agent_relayed` whatever it claims. Because the owner channel rides on the server's authorization, it accepts only a request that looks like the application's own page: `application/json` sent to a loopback `Host`, with an `Origin` that is present and names that same host over `http:`, and no cross-site `Sec-Fetch-Site`. A request with no `Origin` is refused (`SUPERVISOR_ORIGIN_REFUSED`), because a browser attaches the page's `Origin` to every POST it makes, same-origin ones included, and the panel's `fetch` keeps the default mode so that it does. That keeps a web page, a rebound host name and a client that does not imitate a page from reporting a send as the owner. It is the whole of what the owner channel can check, and it has a limit: the channel trusts the server's own owner credential on the application's loopback port, so a process on that machine that deliberately sends browser headers cannot be told apart from the owner's page. `owner_verified` therefore means the request came through the owner's application channel on that machine, not that a person was identified, and the application should run where agents and other software cannot reach its port without a token of their own.

**Retries.** Send an `idempotencyKey` with supplied inputs, submit and report-sent calls. A retry is the operation already done only if it repeats everything that defined that operation, and one comparison (`assertSameSupervisorOperation` in `src/storage/private-case-supervisor.mjs`) decides that for every keyed operation, both inside the store's writes and in the lookup (`resolveSupervisorSubmission`) the service uses to learn that a draft already exists. The service has no other way to find a draft, so it cannot answer a retry from the stored one on the strength of the key alone, and a draft the backend wrote (which a retry does not write again) is checked as strictly as one the caller supplied. What defines each operation: an input, its type, its exact text and the channel that supplied it; a submitted draft, its source (`external_draft` or `backend_produced`), the exact bytes of an external draft, its companion (language and text, or none) and the channel that supplied it, and the case state it was prepared against when the retry states one; a delivery report, its origin (an agent cannot replay the owner's key), source reference, quote, send time and the draft it names (a retry that names none asserts nothing about the draft); a repair, its parent, bytes and producer context. A retry that differs in any of them is refused with `SUPERVISOR_IDEMPOTENCY_CONFLICT` and the names of the fields that differ, which are fixed words and never case content; nothing is written, generated or returned from the stored record for it. A retry that matches is recognised before the present state of the case is looked at, so an answer that never arrived can be asked for again after the case has moved on: a submit retried that way returns the stored review as it stands now (not exportable, with its reasons, when the case has changed) instead of being refused for the case state it was prepared against, and a report retried after the first one took its draft out of the waiting set, whether or not the retry names the draft, returns the original receipt with `replayed: true` and records nothing new. A new submission is always checked against the case state it was prepared against. A submit without a key derives its identity from the source, the bytes, the companion and the case basis, so after the case has moved on (for example after an export) the same bytes are a new draft, and a report without a key and without a named draft needs exactly one exported, unreported draft. An export has no caller-chosen key: it is identified by its artifact, re-verified on every call, and recorded once by the first channel to release the bytes; an authorized caller on another channel gets the same bytes with `replayed: true`, and a stale draft is refused to every channel. A draft does not record which channel submitted it, so a retry is compared on the fields above and not on its submitter, except through its companion.

**Advisory mode (response evidence off).** Owner-supplied inputs are recorded and shown to the supervisor but are not part of the packet the independent auditor reads, which is the stored case record only (`review_scope.owner_inputs_in_audit_packet` is `false`). Source-support coverage of the draft is not enforced. Translation meaning is unreviewed. Nothing here sends a message to the client or confirms that one was received. The review of a real provider needs a continuation-safe case, as the runtime's own audit does.

**Compatibility.** The encrypted record stays at version 7. `supervisor_artifacts` is an additive top-level field; a record without it loads as no entries, and code from before the field loads such a record and keeps the field through its own writes. The reserved candidate metadata key `supervisor_draft` can be set only by the supervisor path, so no ordinary candidate write can claim a supervisor approval. A handoff compiles, is stored, reopens and validates for the current candidate at every step of its review, a supervisor draft the owner exported and reported as sent included: it carries the exact candidate, its latest audit and the candidate's own delivery gate (`APPROVE_FOR_DELIVERY` once audited, `DELIVER` once approved, each with the audit id), and a handoff written while a draft is unfinished or blocked carries the exact draft and no approval. The gate is compared by value, not by key order, because the stored handoff is canonical JSON with sorted keys and a gate that carries an audit id comes back in a different order than the one it was built in; a comparison by order refused every such handoff after its file was already written. Such a handoff is still marked `BLOCKED_CONTINUATION_UNSAFE`, because a continuation needs a pending candidate or an exact persisted delivery, and neither an export nor an owner's report of sending stands in for either. Rolling back needs no migration: older code treats a supervisor draft as an ordinary candidate and has no export route or panel.

### Connector tools for reply drafts (off by default)

`INNER_SIGNAL_MCP_SUPERVISOR_DRAFTS=true` on the hosted private-case connector (`src/cli/private-case-mcp.mjs`, set up in `src/server/supervisor-reply-setup.mjs`) lets ChatGPT, acting for the owner, run a reply to the client through the review above. It is off by default. With it off, the connector's tool list, server instructions, sign-in challenges and protected-resource metadata are byte-identical to before and the new permission is not advertised; a value other than true or false stops the connector from starting.

**One narrow permission.** `case:supervisor_draft` (`PRIVATE_CASE_SCOPES.SUPERVISOR_DRAFT`) can be granted in a case's access list like any scope and is asked for only by the five tools. It grants none of `case:read`, `case:write`, `case:audit` or `journal:submit`. A token that holds only it is refused by every existing tool and by every existing method of the access service (`withStore` refuses the scope outright, so a method that takes a scope as a parameter cannot be pointed at it), and a token without it is refused by all five. A hosted token needs it in its scope claim and in the case's access-list grant. Each ChatGPT account reconnects the InnerSignal app once to be granted it, and the authorization server must define the permission.

**The five tools** (`src/server/supervisor-reply-tools.mjs`; each rejects any argument it does not define):

- `get_reply_draft_context` reads the newest client message, the drafts and their review state, what the record can say about who has seen what, and the basis digest. It records nothing, not even the question.
- `submit_reply_draft` stores one draft and starts or resumes its independent review. `external_draft` is stored byte for byte with its writer `not_attested`; `backend_produced` has InnerSignal's runtime write it (which needs the OpenAI key as well; see "Which keys" below); an optional supervisor-language companion is part A's supervisor-only artifact. A retry is compared by part A's `assertSameSupervisorOperation`, an optional `basis_sha256` refuses a case that has changed, and the call answers within about 25 seconds, with `reviewing` if the review is not finished.
- `get_reply_draft_status` follows a review by `artifact_id` or `idempotency_key` and resumes one that stopped. It returns no client text.
- `export_approved_reply` returns the exact approved bytes as an exact block that says to show or copy them unchanged, and that an edited, shortened, translated or paraphrased text has no approval and needs a new review. It runs part A's checks in the same write (exact bytes, passed audit, approval, still current, case not moved on) and the caller's current authorization, so revoking access stops new exports. It is recorded as `exported` and never counts as sent. InnerSignal claims no control over what the host does with the words afterwards.
- `report_reply_sent` notes that the owner says a reply was sent. It is always `agent_relayed` and `unresolved`; no argument could say otherwise.

**Who reviews.** The caller's permission lets it ask for a review; it never performs one. The review runs under the access service's own authority (`supervisorDraftAccess` in `src/storage/private-case-access.mjs`), through a short list of methods, only for supervisor drafts, under a ticket that only `supervisorDraftAccess.authorize` mints, that names one case and that cannot be forged or used for another. The audit evidence comes from the backend's own model runtime; no tool argument can carry evidence, a finding, a verdict or an approval. The store's `approveSupervisorDraft` approves a supervisor draft only on the audit that draft's own review recorded and refuses any other candidate, so the existing independence, version-binding, repair-limit and delivery-gate checks all apply. Export and report never accept a ticket: they authorize the caller's own bearer again in the same call. A review already running when access is revoked finishes, and releases nothing.

**Everything here is the authenticated-agent channel.** The connector has no owner channel: an export is recorded from `authenticated_agent`, a report is `agent_relayed`, and a claim in a request changes nothing.

**Model access.** When the setting is on and `INNER_SIGNAL_MODE` is `api` or `cli`, the review's model runtime is built from the same configuration as the rest of InnerSignal, through `loadConfig` and `createProviders`. With `mock`, no mode, or incomplete settings, the tools are offered, say `SUPERVISOR_REVIEW_UNAVAILABLE` and approve nothing. The ready line says `supervisorReview: "unavailable"` and the `supervisor_review` event gives a fixed-word reason. With `api`, the case packets of a review go to the configured model providers under their retention terms, which is why `ACKNOWLEDGE_PROVIDER_RETENTION=true` is required. The owner chose to use his Anthropic API key for this deployment once the connector has a daily cap (28 November 2026, i87 1b).

**Which keys (`api` mode).** The independent reviewer, and the repair of a draft that fails its review, are Anthropic's models, so an `ANTHROPIC_API_KEY` alone is enough to review, repair and approve a draft someone else wrote (`external_draft`). A draft InnerSignal writes itself (`backend_produced`) runs the therapy pipeline, whose reviewed and deeper tiers use OpenAI for their case audit, so that source needs `OPENAI_API_KEY` as well.

- **Anthropic key only.** Only the Anthropic providers are built; no OpenAI provider is made from a missing or blank key, and the runtime handed to the review has no step that writes a draft. The start-up line says `supervisorReview: "available"` and `supervisorBackendDrafts: "unavailable"`. A `backend_produced` request is answered `SUPERVISOR_REVIEW_UNAVAILABLE` with the reason `backend_drafts_need_openai_key` before anything is stored or any model is asked, and the `submit_reply_draft` description says the same in plain words. An `external_draft` is reviewed, repaired and approved as usual.
- **OpenAI key only.** Nothing can be reviewed, because the reviewer is Anthropic's: the review stays unavailable (`BAD_CONFIG`) and no provider is built.
- **Both keys.** With priced models, the connector can also write drafts. The spending caps apply to this connector's Anthropic Messages API calls in `api` mode. In `cli` mode, provider subprocesses run without `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`.

**Which models.** In `api` mode set `ANTHROPIC_MODEL` to a model in the [Anthropic price table](../src/providers/anthropic-prices.mjs). The repair step uses `RESPONSE_RENDERER_MODEL` and follows `ANTHROPIC_MODEL` when only that setting is given. The built-in API defaults (`claude-fable-5` for review and `claude-opus-5` for repair) have no entry in the table. [`buildSupervisorReviewRuntime`](../src/server/supervisor-reply-setup.mjs) makes review unavailable from startup with `NO_PRICE_FOR_MODEL` if either model has no price.

**Waiting.** A review can take minutes (a model audit and up to two model repairs), so a submit starts it in the background (`src/supervisor/private-supervisor-review-runner.mjs`) and answers within about 25 seconds. Reviews for one case run one after another, at most two run at once, up to eight wait (past that a call is told `SUPERVISOR_REVIEW_BUSY`), and an identical request joins the review already running. What a review has done is the draft lineage in the case's store, so a restart loses only the running job and the next status call resumes it from the step it reached. After the model service fails, the same draft is not tried again for 30 seconds.

**Deploying.** Enable draft review, add `case:supervisor_draft` to the case's access-list grant, define the permission at the authorization server, and have each ChatGPT account reconnect InnerSignal once. API review requires `ANTHROPIC_API_KEY`, `ACKNOWLEDGE_PROVIDER_RETENTION=true`, and a priced `ANTHROPIC_MODEL`. If you set `RESPONSE_RENDERER_MODEL` separately, it must also be priced. Backend drafting also requires `OPENAI_API_KEY`. The hosted image carries the guide files the backend writer reads. Turning off the setting and restarting removes the tools. Stored drafts stay in their cases.

- With review on, `INNER_SIGNAL_SUPERVISOR_DAILY_CAP_USD` defaults to $5 (0–50) and `INNER_SIGNAL_SUPERVISOR_MONTHLY_CAP_USD` defaults to $150 (0–190). Invalid values stop startup. The ready line shows `supervisorDailyCapUsd` and `supervisorMonthlyCapUsd`. A zero cap blocks Anthropic API calls on this path.
- The ledger reserves the worst-case cost against the UTC dispatch day and calendar month before sending. It prices each UTF-8 request byte at the one-hour cache write rate and `max_tokens` at the output rate. A call is refused with `SUPERVISOR_DAILY_CAP_REACHED` or `SUPERVISOR_MONTHLY_CAP_REACHED` when its hold would exceed either cap. See the [ledger](../src/supervisor/supervisor-spend.mjs).
- A complete receipt replaces the hold with the priced cost. If that cost exceeds the hold, the connector attempts to record what was spent and refuses further calls in that process through the end of the UTC dispatch month with `SUPERVISOR_SPEND_ABOVE_HOLD`, even if the write fails. Without a receipt, the hold settles at $0 only for HTTP 400, 401, 403, 404, 413, 429 or 529 with a complete JSON object containing `type: "error"` and the `error.type` matching that status. Redirects fail and keep the hold. Other uncertain outcomes also keep the hold. See the [provider](../src/providers/anthropic.mjs) and [price table](../src/providers/anthropic-prices.mjs).
- Put the ledger and its lock on a writable, persistent volume. `INNER_SIGNAL_SUPERVISOR_SPEND_FILE` defaults to `supervisor-spend.json` under the connector's private storage root (`INNER_SIGNAL_PRIVATE_ROOT` on the host). If the hosted private vault is mounted read-only, set `INNER_SIGNAL_SUPERVISOR_SPEND_FILE` to a file on a writable, persistent volume.
- The connector takes an exclusive `<ledger file>.lock` and reads the ledger once at startup. An unreadable or invalid ledger, including one dated in the future, makes review unavailable with reason `SUPERVISOR_SPEND_LEDGER_UNREADABLE` and releases the lock. A competing process starts with reason `SUPERVISOR_SPEND_LEDGER_BUSY`. During review, the connector syncs the mode-`0600` ledger and its directory before dispatch. `SUPERVISOR_SPEND_LEDGER_UNREADABLE` also applies to ledger read and write failures during ordinary reservations and settlements. A daily-only ledger carries forward the spend from the day it records. See the [startup tests](../tests/supervisor-reply-deployment.test.mjs) and [ledger tests](../tests/supervisor-reply-spend.test.mjs).
- If the price bound is too low and writing the above-hold settlement also fails, a restart can lose the difference. A failure after the ledger file is replaced may leave the corrected balance visible.
- Node's fetch may retry HTTP 421 on a new connection under the same hold. A 421 can therefore cause a second call that the ledger does not count separately.
- Deleting the ledger before a restart resets the UTC day and month balances to zero.
- Replacing the lock file while the connector runs lets another connector lock the replacement.

The API account's own limit is the backstop (credit without a card on file, or a spend limit set in Anthropic's Console). The connector's caps serve only as a guard below that account limit and cover draft-review Anthropic API calls within one connector process.

**Not done.** A rule telling ChatGPT to use this path is a separate owner-approved change. The tools cannot make a host show the text unchanged or stop it paraphrasing; they make sure only the exact approved bytes carry an approval. Nothing here sends anything to the client.

## Response evidence (off by default)

`INNER_SIGNAL_RESPONSE_EVIDENCE` is an on/off setting, default off. Invalid values refuse startup. Off preserves advisory behavior: new lineages have no response-evidence snapshot, and the audit packets and schemas retain their existing bytes. The trusted store policy is `advisory` or `enforced`; an already-governed candidate remains governed even if the setting is later turned off. Enforced exits refuse pending ungoverned work; supersede it and submit a new lineage rather than silently migrating it. Already-sent history is unchanged.

With enforcement on, the automatic runtime and the supervisor draft service freeze a store-created, immutable snapshot before writing a candidate. It binds the inbound client turn, effective transcript and amendments, communication provenance, established case state, supervisor inputs, protective-compatibility state and journal generation/visibility bindings. Model-proposed state cannot corroborate its own reply. The snapshot distinguishes delivered text, reports of sending, unsent drafts, relayed client messages and supervisor instructions, retaining the input supplier. Backend writers receive the exact resolved view and return an inclusion digest. An external draft's writer is not attested; a supervisor repair also has no sealed writer attestation and must pass a fresh independent audit of its exact bytes.

The independent review covers prior delivery, personal history, history-dependent advice, claims of source consultation, and coverage limits/conflicts. Code locates exact UTF-8 candidate quotes, validates source identities and provenance capabilities, and derives substantive blocking findings for unsupported or contradicted items, incompatible sources and missing material history. A generic PASS cannot replace this review. The shared `assessResponseEvidenceAdmission` check binds the exact candidate, snapshot, writer provenance, approving audit and auditor inclusion receipt. It runs inside store mutations at audit persistence, approval, runtime/ordinary transcript delivery and supervisor export; controller/service pre-checks are additional. Legacy status-only sending refuses governed candidates and all candidates under enforcement.

Supervisor approval checks the evidence without requiring current dependencies: it releases no text. Export rechecks freshness atomically. A reviewed draft whose case moved on remains approved but cannot be exported, using the existing “the case has changed since” outcome and `SUPERVISOR_ARTIFACT_STALE` refusal. The generic operator approval still requires freshness. For a governed active supervisor draft, `review_scope.source_support_coverage` is `enforced` and `owner_inputs_in_audit_packet` is true; otherwise the advisory values remain.

Missing, refused, unavailable or timed-out journal evidence constrains historical claims without stopping a supported current-message reply. The runtime bounds retrieval and repairs, reviews an exact fallback question before storing it, and admits only a passing question or the existing authorized history-free owner fallback. A candidate found stale at delivery is refused and remains approved; there is no new runtime state. Inference/review outages retain `THERAPY_RUNTIME_UNAVAILABLE`; this is not an offline urgent-help service.

`createSessionUseJournalEvidenceProvider` is an opt-in adapter beside the private journal readers. It checks the case's `session_use` grant before inspecting the configured corpus, reads only its active published generation, performs one bounded targeted search, verifies exact quotation bytes, and returns locators, coverage, omissions and a receipt. Whole quotations are omitted when they exceed either the requested budget or the absolute 8,000-token/64,000-byte caps (serialized excerpt bytes, conservative bytes/3 tokens). The existing cache holds only result IDs and is scoped by case, corpus, purpose, generation, visibility epoch, query and filters; every call still reauthorizes and checks visibility. Refused material is never retried through another route. The adapter is not constructed by a server, CLI or default configuration; the supervisor path has no journal provider in this branch. Production wiring still requires source consent and release criteria.

Content-free health and connector-ready readback reports `runtime: advisory | internal_runtime_enforced`, `supervisorExport: advisory | supervisor_export_enforced`, and `journalProvider: unconfigured` in this branch. No case text, identifiers or digests enter that readback. Synthetic tests show propagation and deterministic refusals, not semantic truth, complete historical recall, real-model adherence, external sending, or control over host-side free text. Approval belongs only to the exact stored/exported bytes; a host's edit or paraphrase inherits none.

## Public/private boundary

Public Git contains the schemas, code, tests, synthetic fixtures, constitution, and this operational contract. It must not contain real transcript text, exact real candidate replies, credentials, key bytes, bearer tokens, or private-derived hashes. Opaque stable case/candidate identifiers may appear in a handoff only when the owner explicitly authorizes that disclosure; an identifier never proves that its payload is available.

The private store keeps separate fields for:

- append-only exact transcript turns (`id`, `exchange_id`, `role`, `text`, `at`, and optional `episode_id`);
- immutable completion amendments that bind a preserved raw turn to an exact source-artifact byte range and produce a deterministic effective transcript;
- provenance-aware structured state;
- state-diff history;
- tracker and journal data;
- immutable exact candidate versions and their status;
- append-only automatic runtime-turn state, invocation evidence, discriminator, and exact delivery records;
- immutable exact source artifacts plus a lossless byte-range/chunk integrity manifest; and
- current episode state through the structured record.

Each immutable handoff is stored separately as a mode-`0600` encrypted envelope below the private root. The handoff contains a canonical snapshot, component hashes, exact deterministic component chunks with contiguous byte ranges, and a retrieval index. An authorized loader can therefore reconstruct an oversized component without treating one source read larger than the 20,000-byte handoff ceiling as available. Private mode-`0600` locator records map opaque handoff or candidate IDs to the case required for authorization; they contain routing metadata only, never therapy text, candidate text, state, journal/tracker content, secrets, or private-derived payload hashes. Separate private alias locators use only a normalized-alias SHA-256 digest and opaque case ID; plaintext aliases are not stored in locator filenames or contents, aliases cannot be enumerated through MCP, and successful resolution still requires ordinary case authorization and keys. A production implementation should place this locator mapping in its authenticated private database rather than a public or client-controlled store.

Ordinary reasoning ledgers now default to `redacted`; that form excludes user-facing response text, case formulation, audit prose, and reasoning evidence. The automatic private controller forces the underlying candidate pipeline ledger off and persists its recovery state only in the encrypted case record. `LEDGER_MODE=full` remains an explicit operator choice for non-private diagnostics and is not the private case persistence mechanism.

## Repository interfaces

`src/storage/private-case-access.mjs` authorizes before requesting keys and exposes these operations:

| Operation | Meaning |
| --- | --- |
| `beginPrivateRuntimeTurn` / `getPrivateRuntimeTurn` | Persist the exact encrypted inbound before inference and restore its executable lifecycle frontier |
| `recordPrivateRuntimeInvocationEvent` / `transitionPrivateRuntimeTurn` | Append retry/restart evidence and enforce the explicit state graph |
| `commitPrivateRuntimeCandidate` / `commitPrivateRuntimeAudit` | Atomically persist immutable candidate/state or exact-version audit plus approval/repair/discriminator transition |
| `savePrivateRuntimeDiscriminator` | Freeze the final episode-permitted one-line discriminator after repair cycle 2, or the fixed owner fallback, which carries `kind: owner_fallback` and exactly the constant's text |
| `deliverPrivateRuntimeCandidate` / `deliverPrivateRuntimeDiscriminator` | Atomically append exact assistant bytes and the terminal sent/delivery state; the candidate exit binds the exact inbound user turn and transcript identifiers the way `deliverCandidateResponse` does |
| `saveCaseState` / `getCaseState` | Structured case state only |
| `saveCaseDiff` / `getCaseDiff` | Versioned turn-associated diffs |
| `appendTranscriptTurn` / `getRecentVerbatim` | Append-only raw turns and exact recent episode |
| `appendTranscriptCompletionAmendment` / `getTranscriptAmendments` | Persist an immutable completion source plus provenance-bound amendment; read the amendment ledger |
| `saveCandidateResponse` / `getCandidateResponse` | Immutable original candidate versions and `current_pending` / `current_candidate` resolution |
| `recordCandidateAudit` / `getCandidateLifecycle` | Persist exact-version audit evidence and expose the current version-bound gate |
| `reconstructCandidateResponse` | Create an immutable child version in `reconstructed_pending_audit`; never edit or reactivate the parent |
| `approveCandidateForDelivery` / `deliverCandidateResponse` | Enforce fresh exact-version approval, append the exact assistant response, and bind sent state to the approving audit and user turn |
| `markCandidateSent` | Retained legacy status-only transition for compatible operator recovery; it records `sent_status_only`, is never delivery evidence, and cannot be upgraded by a later delivery. Ordinary and migrated deliveries use transcript-bound delivery |
| `recordCommunicationEvent` | Append an immutable `exposed`, `exported`, `reported_sent` or `retraction` event with provenance; it audits, approves and marks nothing, and the access service records every event as an agent relay |
| `updateCandidateStatus` | Legacy/manual surface restricted to explicit supersession; it cannot bypass audit, approval, or delivery gates |
| `saveSourceArtifact` / `getSourceArtifact` | Immutable exact private source plus a contiguous byte-range integrity manifest |
| `retrieveCaseEvidence` | Raw older turns by query, stable provenance IDs, or time range |
| `getCurrentEpisode` | Current therapeutic path/episode |
| `loadCaseContext` | All-in-one fresh-session bootstrap and continuation-safety gate; when no unsent candidate remains, preserves the latest exact sent candidate plus transcript-bound delivery completion. Also returns the derived `communication_projection` and, when no candidate governs, any `historical_delivery_completion` |
| `bindCaseAlias` / `loadCaseContextByAlias` | Backend-only binding of a private name to an opaque case ID; read-only named-case bootstrap through the same authorization and continuation-safety gate |
| `createHandoff` / `loadHandoff` | Freeze and retrieve an immutable exact private continuation snapshot; the loader needs only `handoff_id` |
| `getStateDiffByReference` / `getRecentVerbatimByReference` | Read current or handoff-frozen state diff and exact recent episode |
| `getPendingCandidateByReference` | Resolve exact text using only `candidate_id` or `handoff_id` |
| `getTrackerWindowByReference` / `getJournalEntriesByReference` | Query current or handoff-frozen longitudinal records without causal promotion |
| `exportHandoff` | Export the already-encrypted handoff envelope as a portable private fallback |

Candidate audit code in `src/supervisor/private-candidate-audit.mjs` accepts a candidate ID, resolves the exact private text through `loadCaseContext`, invokes the configured independent auditor, derives rather than trusts the pass/fail status, and persists the resulting evidence against that exact candidate version.

An externally supplied fresh-audit FAIL may be ingested when the external auditor/session identifier or exact completion time is unavailable. Those facts are stored explicitly as unavailable, never as fabricated identifiers or timestamps. Separate structured provenance records the owner-authorized source, receipt time, and the exact producer context from which independence was reported. This exception is fail-closed: it requires a blocking finding, can never be sufficient for approval, and cannot authorize delivery. A passing approval audit still requires a known context distinct from the candidate producer and a known completion time.

The public schemas for transcript amendments, candidate versions, candidate audits, automatic therapy-turn lifecycles, communication events, the communication projection, and backend operation requests are in `schemas/private-case/`. Schemas describe transport/storage shape; runtime validators additionally enforce cross-record integrity, exact byte digests, lineage, independence, event replay, and allowed state transitions.

## Encryption and key-provider model

Each case is one mode-`0600` AES-256-GCM envelope below a mode-`0700` private root. A random data-encryption key is wrapped twice: once by a 32-byte routine key and once by a recovery key derived from the user-held recovery secret with Argon2id. Ordinary authorized updates decrypt the wrapped data key with the routine key, replace the encrypted payload with a fresh IV, and preserve both key wraps. The recovery secret is required to create a new envelope but need not be released for routine reads or updates. There is no plaintext fallback.

The access service accepts two injected boundaries:

- `authorizationProvider.authorize({ caseId, authContext, requiredScope })` returns an authenticated principal and case-scoped `case:read`, `case:write`, or `case:audit` grants.
- `keyProvider.getCaseKeyMaterial(...)` returns routine key material only after the provider's unlock/reauthentication policy succeeds. A recovery secret may additionally be returned when a case is created.

The bundled development provider is deliberately not production security. It reads one non-symlink mode-`0600` JSON file outside the repository, matches SHA-256 bearer-token digests in constant time, scopes grants by case, and loads per-case test keys. It reports `productionReady: false` and returns the explicit `development_external_file` assurance. The access service rejects that assurance unless its local-only `allowDevelopmentFileProvider` switch was deliberately enabled; it never presents the file as OS-backed reauthentication.

Hosted mode uses `src/storage/hosted-private-case-providers.mjs`. It verifies every JWT signature against the configured JWKS and requires the exact issuer, resource audience, expiration, requested OAuth scope, authenticated subject, and a server-side subject-to-case ACL before key acquisition. Case keys are supplied by the host's managed secret boundary through `INNER_SIGNAL_CASE_KEYS_JSON`, copied only after authorization, zeroized on close, and removed from the child process environment after provider construction. The encrypted vault itself resides at the volume-backed absolute `INNER_SIGNAL_PRIVATE_ROOT`; it must remain outside the public checkout. This is a production-capable resource-server/key-provider boundary, not evidence that any particular host or identity-provider configuration is live.

Its external credential file has this shape; placeholder values are not usable secrets:

```json
{
  "schema_version": 1,
  "root_dir": "/absolute/private/path/vaults",
  "grants": [
    {
      "token_sha256": "<64-lowercase-hex-digest>",
      "principal_id": "<authenticated-principal>",
      "case_ids": ["<stable-case-id>"],
      "scopes": ["case:read", "case:write", "case:audit"]
    }
  ],
  "case_keys": {
    "<stable-case-id>": {
      "routine_kek_base64": "<base64-encoded-32-byte-test-key>",
      "recovery_secret_base64": "<base64-encoded-development-recovery-secret>"
    }
  }
}
```

Do not put this file beneath the checkout. The loader rejects repository-contained credentials and storage roots.

The ordinary local app activates the encrypted automatic controller when these process-private settings are present:

- `INNER_SIGNAL_PRIVATE_RUNTIME_MODE=development`;
- `INNER_SIGNAL_PRIVATE_RUNTIME_CREDENTIALS=/absolute/outside-repository/credentials.json`; and
- `INNER_SIGNAL_PRIVATE_CASE_OPERATION_TOKEN`, supplied through the process environment rather than a URL, request body, or Git-tracked file.

While it runs, the app holds the vault's writer lock, so a one-shot operator write or a journal publication is refused until it stops (see `docs/PRIVATE-CASE-OPERATOR.md`).

Hosted app mode uses `INNER_SIGNAL_PRIVATE_RUNTIME_MODE=hosted` plus the managed private-root/OAuth/ACL/key settings below. Each request supplies its bearer token. Both modes compose the same authorization-first access service; the key provider is never consulted before case/scope authorization. The runtime needs `case:read`, `case:write`, and `case:audit`. This does not add mutation scopes or tools to the read-only MCP.

For hosted mode, configure the deployment platform's secret manager rather than a repository `.env` file:

- `INNER_SIGNAL_PRIVATE_ROOT`: absolute mounted private volume path;
- `INNER_SIGNAL_MCP_RESOURCE`: canonical public HTTPS resource identifier;
- `INNER_SIGNAL_OAUTH_ISSUER`, `INNER_SIGNAL_OAUTH_AUDIENCE`, and `INNER_SIGNAL_OAUTH_JWKS_URI`: established identity-provider values;
- `INNER_SIGNAL_CASE_ACL_JSON`: subject-to-case/scopes grants;
- `INNER_SIGNAL_CASE_KEYS_JSON`: secret per-case routine/recovery key material; and
- `PORT`: host-assigned listening port.

Run `npm run private-case:mcp:hosted`. The server binds on `0.0.0.0`, publishes RFC 9728 protected-resource metadata, advertises per-tool OAuth schemes, emits MCP authentication challenges, and reports production auth ready only in hosted provider mode. The identity provider must independently provide OAuth 2.1 authorization-code flow, PKCE S256, issuer identification, resource/audience echo, and CIMD, DCR, or a pre-registered ChatGPT client.

## Executable repository bridge

Start the separate read-only MCP service with the external development credential file:

```bash
npm run private-case:mcp -- --credentials /absolute/private/bridge-credentials.json --port 0
```

The process prints a local `/mcp` URL. Authentication is an HTTP bearer token supplied by the transport, never a tool argument. Its read-only tools are:

- `load_handoff`
- `load_case_context`
- `load_case_context_by_alias`
- `get_state_diff`
- `get_recent_verbatim`
- `retrieve_case_evidence`
- `get_pending_candidate`
- `get_tracker_window`
- `get_journal_entries`
- `get_candidate_response`
- `get_source_artifact`
- `check_case_known_vs_new`

No private mutation operation is registered as an MCP tool. Backend/operator mutation runs separately through `npm run private-case:operations` and requires `case:write` or `case:audit` at the existing access boundary.

A fresh client normally performs this exact bootstrap call after transport authentication:

```json
{
  "name": "load_handoff",
  "arguments": {
    "handoff_id": "<stable-handoff-id>"
  }
}
```

The returned packet includes its `case_id`, pending candidate IDs and exact text, canonical state, frozen diff, exact recent episode, complete transcript archive, tracker/journal records, version references, retrieval index, and continuation evidence. The connector adds `therapy_rules` to it, as it does to `load_case_context` and `load_case_context_by_alias` results: two of the served therapy protocol's reference files and its identity (issue #172); it is public protocol text, not case content. It also adds `case_plan`, read from the packet's or the record's own case state: the recorded plan (`case_state.roadmap`) as a view, or, when none is recorded, a reconstruction labeled a proposal and never stored. The view lists goals by whose they are, the client's first, then an authorized plan's, then a model's proposals, each in its recorded order, and takes the current step from the highest of these that has a step. An authorized operator records plan decisions with the `record_roadmap_decision` operation of `npm run private-case:operations` (audit scope); see `docs/superpowers/specs/2026-10-17-case-roadmap.md`. The caller can then use the narrower tools. `load_case_context` remains available for live case-ID bootstrap and `retrieve_case_evidence` can query the returned `case_id` by text, provenance IDs, or time range.

The full executable gate is `npm run private-case:acceptance`. It creates an external temporary private store in Session A, compiles an immutable handoff, exits that process, deletes candidate/case expectations from the child environment, and has independent Session B recover exact text using only the stable handoff ID and authorized test transport. Its synthetic longitudinal history exceeds 100,000 characters; Session B reconstructs the transcript component from contiguous exact chunks, each no larger than 20,000 UTF-8 bytes. The test compares the decision-relevant continuation projection as well as exact candidate/recent-turn content. It also tests denied authorization, missing/wrong keys, ciphertext at rest, full-episode retention, historical retrieval, exact candidate audit, blocked acceptance, public-path leak prevention, lossless Unicode/newline reconstruction, automatic one-message delivery, repair/re-audit, self-certification denial, maximum-cycle discrimination, bounded retry, and restart persistence. Chunk manifests reject gaps, duplication, reordered chunks, altered byte ranges, and changed bytes.

The loopback web server is not a replacement for the authenticated ChatGPT MCP boundary and intentionally has no raw transcript or candidate inspectors. When its private-runtime environment is configured, ordinary therapy requests do pass through the authorization-first encrypted mutation controller; without that configuration, non-mock therapy fails closed rather than silently using session-only storage. The existing **Current saved state** and **What changed this turn** views remain structured/no-raw-content controls; exact **Recent Verbatim** and **Pending Candidate** inspection remains available only through the authorized read-only MCP tools.

## First-class private handoff format

`compilePrivateHandoffArtifact` in `src/storage/private-case-handoff.mjs` canonicalizes one immutable packet containing:

- canonical state and current episode/path;
- the last state diff, or explicit `null` when the handoff is blocked;
- exact recent turns selected directly from the private transcript;
- every currently pending exact candidate version, or an exact persisted delivery completion after sending;
- exact current candidate lineage, audit state, previous findings, and delivery/await-next-turn gate;
- the full private transcript archive and tracker/journal snapshot;
- the preserved raw transcript archive, immutable completion-amendment ledger, and deterministic effective transcript;
- constitution, runtime, and audit version references;
- indexes for transcript, tracker, journal, intervention, adverse-event, historical-decision, and source-artifact IDs; and
- component byte counts/hashes plus contiguous 20,000-byte-or-smaller artifact chunks.

For a sent candidate, schema-v3 packets carry no pending artifact. Instead, `delivery_completion` binds the exact transcript bytes to the sent candidate ID/version/digest, approval audit, assistant turn, replied-to user turn, and delivery time. A mismatch at any of these surfaces makes the packet invalid rather than continuation-safe.

Newly compiled packets also carry the derived `communication_projection` and, when no candidate governs, `historical_delivery_completion`, both validated against the preserved raw transcript. A projection that lists a draft, export, translation, raw `sent` status or ambiguous report as client delivery makes the packet invalid, and a historical checkpoint that is not bound to the stored pair ending the transcript does too. See *Delivery states and communication evidence* above.

The packet is wrapped as an exact artifact, encrypted with the existing dual-wrap case keys, stored outside Git, reopened, and compared byte-for-byte before `local_round_trip_verified` can be true. `load_handoff(handoff_id)` resolves the private locator, authorizes the resolved case before obtaining key material, decrypts and validates every identity/integrity relationship, and then applies the continuation gate. A missing or incorrect grant/key fails without falling back to a public or de-identified substitute.

The older `createPrivateCaseHandoff` reference-only record remains for compatibility, but it is not the Universal Handoff artifact or its fresh-session evidence.

The owner-authorized opaque identifiers for the pre-audit private state are case `case-57a69465-4434-41cf-ad24-310b13a2cc81`, superseded v1 `candidate:pending:50804229-a5b2-4760-b956-4e5926a56051`, superseded v2 `candidate:repair:f45e8a19-47b5-49fb-8a14-c5c66482875c`, v3 `candidate:repair:abdd6d89-68fa-4e4e-bb89-96b7d206327b`, and historical handoff `handoff:da297f25-1ae4-4494-b8e1-63591e438d88`. The raw target turn remains byte-identical; an immutable source artifact and provenance-bound completion amendment supply the effective transcript without overwriting it. Failed audits remain bound to their exact immutable candidate versions. The externally supplied v2 FAIL preserves unavailable auditor identity/time explicitly and cannot authorize approval. V2 is superseded, not approved, and not sent. The authoritative fresh independent v3 audit has a known context distinct from its producer, is persisted against exact v3 with the complete repair-induced checklist, and passed without a blocking finding. V3 was explicitly approved and delivered unchanged as an exact assistant transcript turn. A new continuation-safe schema-v3 handoff binds that sent response to the candidate, audit, replied-to user turn, and delivery time; its private identifier and all private-derived hashes remain outside Git. The next action is `AWAIT_NEXT_USER_TURN`.

## Hosted production/ChatGPT acceptance evidence

Repository-local success alone does not make a tool callable from a new ChatGPT conversation. The real handoff passed every external layer on 2026-09-10:

1. Hosted mode runs behind stable HTTPS with a publicly reachable dedicated Keycloak identity provider.
2. OAuth discovery exposes the exact issuer, authorization/token/JWKS endpoints, PKCE S256, resource audience, and the pre-registered ChatGPT CIMD client identifier and redirect URI.
3. The owner-controlled host injects the case key and subject-to-case ACL from a mode-`0600` secret environment outside Git; the provider removes raw key JSON from the child environment after construction and zeroizes its in-memory copies on close. The ciphertext vault/handoff is mounted read-only from mode-`0600` files. A future platform secret-manager migration can harden host operations further without changing the provider contract.
4. ChatGPT plugin `InnerSignal Private Continuity` is registered, OAuth-connected, and scoped to `case:read` plus `case:audit`.
5. A new post-registration ChatGPT conversation received only the real `handoff_id` and executed `load_handoff`.
6. A separate hosted OAuth loader compared the same immutable response's exact candidate and recent turns with the private source; both matched and an unauthorized request returned no private content.
7. After the provenance amendment and v2 reconstruction, another newly created ChatGPT conversation received only the v2 handoff ID, called the read-only tool, and confirmed exact v2 retrievability plus the closed fresh-audit gate without quoting or mutating private material.
8. After the externally supplied v2 FAIL and maximum-cycle v3 reconstruction, a further new ChatGPT conversation received only the v3 handoff ID and confirmed exact v3 lifecycle metadata, zero audits, and the closed fresh-audit gate through the same read-only tool without quoting or mutating private material.
9. The completed independent v3 audit was resolved to a known authoritative conversation context distinct from the producer, persisted as an exact-version PASS, explicitly approved, and delivered unchanged. The resulting private schema-v3 handoff validates the exact transcript-bound delivery and awaits the next user turn.

Candidate v3 is sent after an approval-sufficient exact-version audit; there is no pending candidate and no re-audit or repair action. Official OpenAI references: [Build an MCP server](https://developers.openai.com/plugins/concepts/mcp-server), [MCP authentication](https://developers.openai.com/plugins/build/auth), [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), and [Connect from ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt).
