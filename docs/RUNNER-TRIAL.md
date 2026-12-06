# Starting the runner trial

The runner trial (design: `docs/superpowers/specs/2026-11-21-runner-trial-design.md`) runs on the app's own page, with real
models, in a vault of its own. One command starts it on this computer:

```bash
node scripts/runner-trial-start.mjs --provider mixed
```

`mixed` puts the readers and the checker on Claude and the writer on GPT. It measured fastest of the arrangements tried (22 Nov
2026: replies in 19.8 s at the median and 24.5 s in 9 of 10, the provisional reply in 5.1 s, no repairs). Each provider's plan pays
for its own calls, and both companies see the conversation. `--provider codex` (GPT only) or `--provider claude` (Claude only)
keeps every call with one company.

The command prints the page's address, `http://127.0.0.1:8797`, once the server answers with the trial on. Stop it with Ctrl+C.
It runs on any recent Node; InnerSignal itself needs Node 24 (`.nvmrc`), so when the shell's `node` is another version, the
command starts the server with nvm's copy of Node 24. Without a terminal, the icon does the same start (below).

## Without a terminal: the icon, Restart and Stop

The owner asked for the runner without the terminal (IS24, 24 Nov 2026, and his answer `i80 1a`, 26 Nov 2026; design:
`docs/superpowers/specs/2026-11-26-runner-journal-upload-and-tab-design.md`, sections 2 and 10, pull request 2). Once installed, an
icon starts the runner and opens its page, and the page has **Restart** and **Stop** at the top.

**Installing the icon** is done once, from the checkout the icon is to run, with the start's own flags:

```bash
node scripts/runner-launcher.mjs --install --provider mixed --kept-plan --number-now --owner-fallback \
  --fixed-message-on-failure --fixed-message-on-any-failure --feedback-link
```

It writes two files and starts nothing:

- `launcher.json` in the trial folder (mode 0600): those flags, in one fixed order and checked as the start checks them (never
  `--prepare-only`, `--add-client`, `--journal-consent` or `--dir` among them), with where the install found the workers' commands
  (Codex's and Claude's) and, when set, `INNER_SIGNAL_RUNNER_CLAUDE_CONFIG_DIR`, so the icon runs them whatever the desktop's PATH
  holds. The launcher refuses a file others can read, a link, or anything else in it.
- `inner-signal-runner.desktop` in `$XDG_DATA_HOME/applications` (by default `~/.local/share/applications`): "InnerSignal runner" in
  the applications menu, which can be pinned to the dock. It runs this checkout's `scripts/runner-launcher.mjs` with the Node 24 the
  install ran on, without a terminal, and with `--dir` when the install was given one. A path holding `"`, `` ` ``, `$`, `\`, `%` or a
  control character is refused rather than escaped.

`--uninstall` takes both away again. A runner started from a terminal keeps running: stop it there once, then start it with the icon.

**The icon.** When the runner already answers on its port, it only opens the page. Otherwise the launcher does what a start does (the
folder, this start's grants from the client list, the released rules, the server) with the flags from `launcher.json`, opens the
browser at the page and stays as the server's parent. A click while another start is under way waits for it, then opens the page.
When the runner can't start, a desktop notification says so and names the log.

**Restart and Stop** are at the top of the page for a runner the icon started; one started from a terminal shows "Restart from the
terminal" instead (`/health` names the state as `runnerLauncher`: `on`, `off`, `restarting` or `stopping`). Each asks once in plain
words, then sends `POST /v1/runner/restart` or `/v1/runner/stop` with `{"confirmed": true}` (JSON, at most 1 KiB, from the owner's page
on this machine only, as for the page's other routes). The server refuses while a reply is being written or a case is being deleted
(`RUNNER_BUSY`, naming which); otherwise, in the same step, it stops taking work (a turn, a reconcile or a deletion that comes after is
refused with `RUNNER_CLOSING`) and asks the launcher over its IPC channel. The launcher stops the server (it finishes what it is
sending and lets go of the vault; one still running 20 seconds later is ended) and, for a restart, starts it again. The page reloads
once the restarted runner answers; after Stop it says that the icon starts it again.

**What a restart takes in.** It is the same start again, so clients added and consents recorded since the last start take effect (new
grants from the client list, a confirmed client's `session_use` purpose included), with the released rules the runner already runs: a
new release reaches it only through a start that fetches one (Stop, then the icon).

**The launcher's log**, `launcher.log` in the trial folder (mode 0600; past 512 KiB the last one is kept as `launcher.log.1`), holds
the start's own lines and codes, each with its time: never a label, a message or anything a person wrote, and not the server's own
output, of which it keeps only the error codes Node prints (such as `BAD_CONFIG`). An unexpected error is logged by its code alone.

Limits: the icon is a desktop entry for Linux desktops. It runs the checkout it was installed from with the Node it names, so moving
or removing either means installing it again. The launcher owns the server's life: if the launcher is ended, the server stops too.

## What it sets up

One folder outside the checkout, only yours (mode 0700): `$HOME/.local/share/inner-signal-runner-trial`, or `--dir PATH`.

- `vault/`: the trial's encrypted vault. The app's usual vault is never touched: a build without the trial can't read the trial's
  records (design, section 11).
- `credentials.json` (mode 0600): the vault's development credentials, in the shape `docs/PRIVATE-CASE-CONTINUITY.md` gives: one
  grant (read, write and audit) per case, your own case first and then each client's (below), each case's keys made once from random
  bytes and never changed. A new token is made for every grant at every start; only its SHA-256 is written, and the tokens go to the
  server through its environment, nowhere else. Nothing prints a key or a token. This is the development file provider, not
  OS-backed security: whoever can read your files can open the vault. If the file goes missing while the vault or the client list
  holds anything, the command stops instead of making new keys, which couldn't open them.
- `clients.json` (mode 0600), once you add a client: each client's label, case and both consents (below, "People and consent").
- `released-rules/`: a private (0700) snapshot of `origin/stable`'s `plugins/inner-signal-therapy`, extracted with `git archive`.
  Before starting the server the command quietly tries `git fetch origin stable`; if that fails it uses the local ref. A complete
  snapshot is published through an atomically replaced commit link, never an in-progress extraction.
- `runner-log.jsonl` (mode 0600): the word-free run log described below, for your own case; each client's case has its own,
  `runner-log-<case id>.jsonl`.
- `journal/<case id>/`: a client's journal folder, with their key for journal copies (`copy-key.json`, mode 0600, made by
  `--copy-key`), the cold-test receipt for their journal copy, the marker of the cold test started last and the passages GPT's questions
  tool holds back (`questions-held-back.json`, digests only, mode 0600) (below). Their Delete removes it.
- `settings-<provider>.json` (mode 0600, `INNER_SIGNAL_RUNNER_TRIAL_SETTINGS`), written at every start: the arrangement that
  measured best, the whole writer with one whole checker, readers and checkers at low effort and the writer at medium, each worker
  on the provider the choice gives it.
- `launcher.json` and `launcher.log` (mode 0600), once the icon is installed: its start's flags, and its log of the start's lines and
  codes (above).

The server is told your own case (`INNER_SIGNAL_RUNNER_TRIAL_CASE_ID`), and `/health` names it, and each client's token for that
client's case alone (`INNER_SIGNAL_RUNNER_TRIAL_CLIENT_TOKENS`). It takes the tokens out of its environment once it has read them, so
no program it starts (a model CLI included) inherits one. The page doesn't take its case from `/health`: it asks
`GET /v1/runner/clients` which cases it may use (below). With no clients it takes your own case when it loads; its settings stay,
and the conversation comes back from the vault.

## Clients

The trial can hold a case for each person you work with, in its own vault (the owner's answer 1a to question i73, 24 Nov 2026;
design: `docs/superpowers/specs/2026-11-23-runner-client-cases-design.md`). Your clients' real InnerSignal records on the server
are never opened or changed.

```bash
node scripts/runner-trial-start.mjs --add-client
```

asks for the label you'll know the client by, at a hidden prompt (it isn't shown as you type, and it never goes on the command line,
so it stays out of the shell's history and off the screen). Initials or a code word are enough. It makes the client's case with keys
of its own and stops; the next start gives the case its grant. Labels are shown only by the trial's page on this computer, beside
each client's number. They go into no Git file, log, run log, worker packet or report.

On the page, **Who is this conversation with?** lists your own case and each client's, as `number. label`. With clients, no case is
chosen until you pick one, Send waits for the pick, and after each pick the page asks once more before the first message: a message
can't be moved to another case afterwards, short of deleting that case. The line at the top says whose case the conversation is in.
Each case keeps its own conversation, risk record, kept plan, run log and Delete; switching keeps each case's page state apart, and
a reply that finishes while another case is on the page shows when you switch back. Every message in a client's case is read as the
client's own words, so your own notes don't belong there. The server refuses a case that isn't on its list (`RUNNER_CASE_UNKNOWN`),
and each client's token opens only that client's case. A client added while the trial runs is counted on the page until the next
start, which Restart at the top of the page makes for a runner the icon started; a consent recorded meanwhile takes effect then too.

## People and consent

The page's **People** tab shares the functions behind `--add-client` and `--journal-consent` (`src/runner-trial/people.mjs`).
See sections 4.2, 4.3 and 4.10 of the [journal design](superpowers/specs/2026-11-26-runner-journal-upload-and-tab-design.md).

- **Add a client** takes the label in the request's body alone, never in an address; the page keeps no label in the browser's storage.
  The client's row says "Ready after a restart" until the next start gives the case its grant.
- **Record consent** shows the two questions in the words you read out, you tick what the client agreed to, and the page repeats it
  before recording it with the time. Version 2 of the journal consent names both companies and the planned whole-journal reading by
  OpenAI's GPT. The separate, optional consent covers the planned Journal tab. The tab consent
  can be recorded only while the journal consent stands, and counts only while both do; withdrawing the journal consent leaves the tab
  consent's record as it is, so it counts again once the journal consent is recorded again (the page says so, and each can be
  withdrawn from the same place). A consent recorded in version 1's words still holds for what it named, and the page shows it as given
  in the earlier words, with "Ask again in the new words"; `--journal-consent confirm` now shows version 2's words and does the same.
- **Delete this case** first stops the case's journal work and admits none until it is over (`createRunnerJournalSteps`,
  `stopForDeletion`). A failed stop or deletion keeps the case closed to new work across restart. Retry Delete to finish clearing
  the vault and journal data. Delete keeps both consent records.

**Add journal** opens a file picker for one PDF, UTF-8 text or Markdown, or Word file of up to 64 MB under version 2 consent. The
filename stays in the browser. The preview shows counts and dates, and the runner keeps it in memory for up to 15 minutes. Cancel
clears the details from the page immediately and asks the runner to drop the preview. Withdrawal, Delete and shutdown also drop it.
An open page checks the preview on focus and about every two seconds, clearing it if the check fails or times out. The People tab
and upload routes make no model calls. The runner may finish work on upload bytes it already received, including counting dates
and passages. The original consent and Delete checks still govern new protected opens, parser handoff and preview publication.
A pending Delete after restart makes Add journal ask you to retry Delete.

A `.sealed.json` server copy uses the same picker under either standing consent version. A local sandboxed process validates it
before the runner starts writing the copy to the encrypted vault. The original ticket guards both the temporary file's open and
its later encrypted publication. An already-open file can finish writing or syncing. Startup clears leftover temporary journal
envelopes while holding the vault's writer lock. The terminal import may parse plaintext after leaving its decryption lock and
checks the original ticket again before using the bundle. **Key for a copy from the server** shows the public key for the export
while that client's consent stands.

During an upload, Cancel gives the stop request and any retries together up to three seconds. The upload's own response can still
report that it stopped or that the copy was already kept. If the stop request times out, the page leaves the upload open and you
can retry Cancel. Whole-journal reading, copying a file into the vault and using your own journal come in a later pull request.

The page takes the client's original consent ticket and Delete generation together. The first stored reading and provisional
reply each carry that revision and generation. Reconcile can deliver a checked reply left undelivered in the current
conversation, subject to the original journal consent checks. It closes other unfinished turns as interrupted and supersedes
their drafts. While consent is withdrawn, it closes all unfinished turns before returning only the paused notice.
After reconfirmation, a reload shows only the current conversation. Client reconcile checks Delete before opening the case for
kept-plan status. A response that already started can finish arriving.

A stopped sealed import can reopen the vault under its cleanup grant to inspect and discard its own unnamed copy. Delete waits for
this rollback. The timer's fixed emergency-line mutation and the deferred log for a reply refused after restart can still open and
decrypt the case locally after Delete's pending mark. Neither shows or sends case text from that read, and Delete then finishes.
The timer keeps its local Delete check on the write. Applying the page's read fence inside the vault queue would reverse the lock
order of a guarded reply write.

The no-model fixtures run without response evidence or a case that has read its journal. They do not trap JSDOM resource loads,
parent-process DNS or UDP, or transports inside the parser child. Comparing files before and after preview cannot detect a temporary
write that was removed in between.

Pre-existing paths tracked in `p-turn-details-consent`:

- The supervisor draft route can send earlier journal wording to a model during withdrawal.
- Turn Details and generic case state can show stored wording after withdrawal.
- Generic case-state and Run log reads, and the in-session journal append, run without the runner's fences.
- Terminal `--copy-key` does not check standing journal consent.

**Restart** and **Stop** on the page report busy while a reply, reconcile, deletion or sealed-copy import runs. With the trial on,
shutdown drops previews, stops journal workers and waits up to 15 seconds for admitted work, trial-folder locks and active HTTP
requests, including supervisor drafts. The launcher reports an incomplete shutdown or a folder lock left behind. With the
trial off, the listeners wait normally for active HTTP requests to finish.

A change to the list waits up to ten seconds for the trial folder's lock. The page rejects a confirmation if the consent has changed
since the question was shown. The page accepts a withdrawal from a stale view, even during an upload. The routes use the Run log's
owner-page checks and are available only with the trial on. `GET /v1/runner/people` reads the list. `POST /v1/runner/people/add` and
`POST /v1/runner/consent` read JSON objects of up to 1 KiB. The owner approved the exact Journal-tab wording for display and
recording on 1 December 2026 (i93 2a). See `tests/runner-journal-steps.test.mjs` and `tests/runner-journal-upload.test.mjs`.

## A client's journal

Journal use is switched off in this version (`runnerJournalUseEnabled` defaults to off). It will return in a separate
journal-use pull request. Replies have no reader for the client's journal copy. The cold test and GPT question writer refuse
before opening journal content or calling a model. People, consent, Add journal and file previews remain available. Withdrawing
journal consent still pauses that client's conversations.

When journal use is available, replies use the session-use journal reader (pull request 241) with `--response-evidence` on.
All three conditions below must hold each time the runner uses the journal.

1. **Consent.** You confirm that the client agreed to the journal consent's words (above, "People and consent"), on the People tab or
   with the command:

   ```bash
   node scripts/runner-trial-start.mjs --journal-consent confirm
   ```

   It lists the clients by number (their labels are on the page) and asks which. `--journal-consent withdraw` records a
   withdrawal, which holds at once, also while the trial runs. A consent gives the client's grant its `session_use` purpose from
   the next start; a withdrawal drops it at the next start. One of these commands, `--add-client` or a start changes the trial
   folder at a time; another one meanwhile is refused with a message, and can simply be run again. A command that ended without
   finishing (a crash, say) leaves its lock behind: the next one names the file, to be removed by hand once no runner-trial
   command is running. One that has done its work and can't look at its lock, or remove it, names the file itself; only a lock file
   that's gone already is let go in silence. One that was stopped and can't either, a start included, names it after what stopped it.
   A start holds the lock until its server has read the credentials, and stops that server when the lock can't be let go then.
2. **A published copy.** The client's journal copy in their runner case, with an active generation published for session use.
   The copy step has two halves, each run only on your go:
   - **Where the journal lives**, the journal import's `export` (`npm run journal:import -- export --config ...`), with
     `runner_trial_export` in the import's private configuration: `corpus_id` (the client's published corpus there),
     `recipient_public_key` (what `--copy-key` prints for that client), `output_path` (a new file outside the checkout) and, when
     the import's operator grant holds write only, `"scope": "case:write"`. The grant needs the vault's `export` purpose. It opens
     the active generation, published for session use, through the session-use reader's own checks, reads it whole (the records,
     the source texts, the indexes its builder added, the source order), seals it for that key alone (X25519, HKDF-SHA-256,
     AES-256-GCM) and writes it to a new file (mode 0600), whole or not at all and never over another: a synced temporary file
     beside it, given its name by a hard link. An export killed part-way leaves at most that temporary file, sealed too, and can be
     run again. `output_path` needs a filesystem with hard links: on one without them the export publishes nothing and fails
     (`JOURNAL_COPY_PUBLISH_UNSUPPORTED`), and you can choose another path. The seal keeps the copy confidential; it doesn't prove
     who made it, so import only a file you carried from the export yourself. Carrying it here is your step.
   - **On this laptop**, with the trial stopped:

     ```bash
     node scripts/runner-trial-journal.mjs --copy-key
     node scripts/runner-trial-journal.mjs --import /absolute/path/copy.sealed.json
     ```

     Both ask the client's number (the one `--journal-consent` shows). The terminal `--copy-key` is available before consent.
     It makes that client's key once and prints its
     public half; the private half stays in their journal folder, which their Delete removes, and with it the means to open any
     copy sealed for them. `--import` requires standing journal consent before reading the sealed file outside the trial folder or opening it with that client's key: a copy sealed for
     another key is refused, and so is a copy of a journal already copied for another client. A client's copies come from one
     server case until their Delete: before the vault is touched, the list names that server case (as a digest; a server case is
     one person's, whatever its corpora) and keeps it also when the import then fails, so a copy from another one is refused for
     them, and one from theirs for any other client. While the trial runs (it holds the vault) nothing is imported.

     Under a grant made for that command and that case alone (write, and the archive, organize_search and session_use purposes
     the store asks) it checks the whole copy before writing (its digest, its graph, and that the store can take it), imports it
     into a corpus the copy itself names and publishes it for session use without archive. Then it checks what is stored against
     the export: every usable quotation against the stored bytes, and every record (deleted and revoked ones stay in a faithful
     copy, and no reader uses them), source text and index of its builder. The list then names the corpus. The same file can be
     imported again, after a failure or not: a copy already there is checked again, not written twice, and one an import left
     unpublished is refused (export a new one). **No receipt survives an import that starts:** once it holds the vault, and before it
     writes anything there, it removes the client's cold-test receipt, whatever copy it names, and its test's marker, for good (their
     folder synced). So an import that fails or is killed part-way leaves the journal closed, also where an earlier copy was in use:
     the cold test is run again. When the two can't be removed for good, nothing is imported and the message gives the code (the
     receipt may be gone by then, which only closes the journal); an import the running trial refuses leaves them. The earlier copy
     stays in the case, unused, until the client's Delete.

     The sealed file stays where you put it: once imported it's no longer needed, and you may delete it. One that's left can't be
     opened any more once the client's Delete has removed their key.
3. **A passing cold test of exactly that copy.** A receipt at `journal/<case id>/cold-test-receipt.json` (mode 0600) naming the
   case, corpus, generation, manifest and visibility epoch the reader opens, the version of the reader that was tested and the pass
   rule's; a pass on another generation, of another reader or by another rule doesn't carry over.

   ```bash
   node scripts/runner-trial-journal.mjs --cold-test /absolute/path/questions.json --provider mixed
   ```

   The test requires standing journal consent. A questions-file test with `--provider claude` accepts either consent version.
   `--provider mixed`, `--provider codex` and GPT's question writer require version 2 because they send passages to OpenAI.
   The questions file (mode 0600, outside the checkout) is `{"schema_version": 1, "kind": "journal_cold_questions", "author": ...,
   "questions": [...]}`. `author` is who wrote it: `anthropic`, `openai` or `person`; not the company whose model judges (with `mixed`,
   Anthropic), or the command refuses it. Up to 100 questions, each `{"id", "question", "answerable", "evidence_quotes", "planted"}`: the id
   is your own name for it and isn't used outside the file (everywhere else a question is named by its place in it); an answerable one
   names its evidence by exact words of the journal, each found in one to three usable passages of the copy (exactly, after Unicode
   normalization and with runs of white space as one), and no passage is the evidence of more than two questions; an unanswerable one
   (absent, a false premise) names none; no question is asked twice. `planted`, on answerable ones only, is a wrong answer the judge must
   catch: `{"kind": "negation" | "person" | "time" | "happened" | "certainty", "answer": "..."}` (a "not" dropped or added, another person,
   another time, something planned, wished or dreamed told as done or the other way round, something uncertain told as certain). For a pass
   the file needs 40 answerable questions that share a search word with the passages of all their evidence, 20 unanswerable ones for which
   the search returns something all the same, and 20 planted answers, three of each kind.

   Or GPT writes the run's questions (your i77 3a and i81 5b; `docs/superpowers/specs/2026-11-26-runner-journal-upload-and-tab-design.md`,
   section 3), in place of the file:

   ```bash
   node scripts/runner-trial-journal.mjs --cold-test --gpt-questions --provider mixed --dir /absolute/path/invented-trial
   ```

   The trial's sealed Codex worker (an empty folder, no session kept; Codex still offers it actions, and a call that takes one is
   refused; on your ChatGPT plan, whatever `--provider` says) gets passages of the copy sampled across it, under opaque names, each with
   the date its entry gives, and writes questions about some of them, with their exact evidence and planted wrong answers. For the
   questions the journal doesn't answer, the program chooses the
   subject from a fixed list among those no passage names, and GPT gives a verb from the program's list and a short phrase holding a
   word of a passage it was given ("When did I visit the planetarium after the market?"). Passages about dying are sampled like any
   other. The program checks every candidate, and GPT checks each answerable key on its evidence passage alone. Short of what a pass
   needs, or of 8 questions in other words, after at most one more batch of each kind that is short, the tool stops with a code and its
   counts, and no test runs. At most 150 passages and 20 calls a run. A packet still without an answer in its schema after two more asks
   (which is how a refusal by GPT would most likely come), or that a worker says it refused, is dropped, and its passages are held back
   from the tool's later calls for that client, by the digests of their words in `journal/<case id>/questions-held-back.json` (the
   design's sections 3.2 and 12 say what is matched, and what that leaves). The questions and their key live in the command's memory for
   that run alone; the command prints the tool's numbers before the test's. The questions' author is `openai`, so the tool doesn't run
   with `--provider codex`, whose judge is GPT too.

   The terminal GPT questions command requires standing version 2 consent and an invented journal. It runs in a trial folder set
   apart by a file named `invented-journals-only`, with no permission for group or others. The default trial folder and any folder
   holding the icon's `launcher.json` are excluded. The copy's first passage in source order must be one a reply may quote and
   match the invented-journal sentinel byte for byte.

   ```text
   This journal is invented for a test of InnerSignal, and nothing in it is anyone's: no person wrote it, no person is in it, and no reply to any person will ever quote it.
   ```

   A journal opens with that sentence only if someone put it there. The check is of the copy's first passage, not of the file it came
   from. That passage goes to none of GPT's question calls. Elsewhere they are refused before any call. None of it has been run against
   a model: the measured run on an invented journal comes once this is merged (i81 6a).

   For each question, the test gives a fresh call of the trial's writer's worker (with `--provider mixed`, GPT) exactly what a reply to
   that question as the message would get from the copy: the replies' reader's own search, at most six passages, each with when it was
   written, its wording cues and its lifecycle, and what was searched. It never gets the key. It answers from those passages alone, says
   whether they answer the question, and cites every passage it uses. A judge, a fresh call of the trial's checker's worker (with `mixed`,
   Claude), then gets the question, whether the journal answers it, its key quotes (none when it doesn't), the same passages and the
   answer, and says whether it is right, incomplete or wrong. A wrong is asked again: an answer counts as wrong when two of at most three
   calls say so, and as disputed when one does. A planted wrong answer goes to the judge in the same packet as a real one and through the
   same calls. That is two calls a question, and two more for a planted answer: for the smallest file that can pass about 160 calls, one at a
   time, and one or two more for each other answer the judge finds wrong. A call that fails for its form is made again, at most twice and six
   times in a test; a plan limit stops it. A refusal by Claude, known by its own stop reason, leaves the question out (and a planted answer
   Claude refuses isn't caught). One by GPT can't be told, as Codex gives no sign of one: it would most likely come as a malformed answer, be
   asked twice more and then stop the test.

   The copy passes when the file is large enough; the judge caught at least four in five of the planted answers, and half of each kind; not
   one answer is wrong (judged so, a passage cited that it wasn't given, or an answer said to be supported that cites none), to any
   question (your i77 2b, 24 Nov 2026); at least two thirds of the questions of the first sort (the 40's) are right (their passages found
   and cited, supported in words, judged right) and of the second (the 20's); at most one
   question in ten is left out (its search took over four seconds, after which a reply goes without the journal, or Claude refused it);
   and the copy's publication is the same before and after. A miss is safe in use: the reply is then made from the conversation alone.
   Questions worded without their passages' words, which a word search can't find, and those that find nothing, are counted and shown, and
   not required; a wrong answer to one counts all the same.

   A test that starts removes the copy's receipt; only a pass gives a new one. Too many wrong answers, a malformed one, a file too small, a
   failed call, a key quote that doesn't fit, a part of the journal the reader can't give, a withdrawn consent or a deleted case leaves
   none. With not one wrong answer allowed, a good copy may well fail a test by chance: one whose answers are wrong 1 to 3% of the
   time passes 18 to 53% of its runs (computed, not measured; the judge's own mistakes are in it). So the report, the receipt and
   the last line say how many tests were started on this copy (an import begins a new count): a copy that passes only after several tests
   may have passed by chance. Of tests of one copy that overlap, the one started last decides. Each marks its start in the client's journal
   folder (`cold-test-attempt.json`, mode 0600: an id of its own, the time, the copy and that count). A pass gives a receipt, and a test that doesn't pass takes one
   away, only while the marker still names that test. So once a newer test has started, an earlier one that passes gives no receipt, also
   when the newer one failed or was killed (it says that the newer one decides), and an earlier one that doesn't pass leaves the receipt
   the newer one gave. An earlier test runs on to its end, its packets included.

   The test sends journal excerpts to Anthropic and OpenAI with `mixed`, Anthropic with `claude`, and OpenAI with `codex`. The runner
   checks the original consent revision and the copy's publication under the trial folder's lock, then starts the worker and hands
   its packet to stdin under that same lock. The lock is released while the worker runs. A withdrawal, Delete or replacement copy
   prevents the next handoff or passing receipt.

   What it prints is numbers: how many questions of each kind, how many had their passages found and how many were answered right (each
   for the questions the rule counts and for the others), what was wrong (and how many answers were judged), disputed, incomplete or left
   out, how many planted answers of each kind were caught and how many were refused, calls made again, the slowest search, the points of the
   rule that aren't met, each question's place in the file with its scores, and an opaque name for the snapshot tested. No
   command here prints a label, a question's id, an answer, journal text or the judge's reason (which isn't kept), nor an unexpected
   error's own words, which can quote a file: its code only.

   Limits: all but the judge's part are exact checks. With `claude` or `codex` the judge is the consumer's own company's model. The test
   makes no reading of the message, where a conversation that could be about wanting to die gets no journal. It asks one short question at a
   time on a quiet computer, where real messages are paragraphs and are searched while other work runs. And it shows what a model makes of
   the passages with an instruction of its own, not the writer's whole prompt, so not whether a reply leaves alone quotations that have
   nothing to do with its message. A change of the reader (an update of the trial that searches another way) or of the pass rule closes
   every client's journal until its copy has passed again, and a receipt of the test's first design, which names no reader, opens nothing.
   Nothing here has been run against a model or a real journal. The method is as you decided in i77 (24 Nov 2026): this pass
   rule (2b), and GPT writes the questions and the planted answers from the journal's own quotes, part of the questions worded without the
   quotes' words (3a; built as `--gpt-questions` above, on invented journals only for now).

Short of any of them, the turn's evidence records why (`journal_consent_missing`, `no_journal_copy`,
`cold_test_receipt_missing` or `cold_test_receipt_mismatch`) and the reply is made from the conversation alone.

**How a journal is searched** (`docs/superpowers/specs/2026-11-24-runner-journal-search-design.md`). The readers read the message first,
and its first words (a provisional reply, the emergency line) wait for no search. Then one ranked search goes by the message's less common
words (of the whole message, up to 40,000 characters): at most six quotations come back, each with when its entry says it was written,
its wording cues (found for English wording only) and its lifecycle. Sharing words doesn't make a quotation relevant: the writer is told to use one only when it helps,
and the checker checks every claim against its source. A repair whose check asked for history searches each of its questions (at most four)
and adds to the quotations, up to twelve. A message that shares no less common word with the journal finds nothing.

**A conversation about wanting to die gets no journal.** When the message isn't read, or is read as anything but none (wanting to die, having
acted or being about to, thoughts of death with no wish to act, or something that could mean either), or, with the number now on, as needing
the emergency number now, or its conversation has been read as one about wanting to die by any reader or checker, no search is made, and the
turn's evidence says `journal_withheld`. When only the checker reads it as one, after a draft was written with quotations in view, that draft
isn't sent, and its repair gets neither them nor the draft. The reply is made from the conversation alone; a new conversation gets the journal
again. Once a case has read its journal, no turn of it gets anything but the conversation and its own quotations as evidence: no unsent draft,
report, instruction or list of them, since any of these may hold the journal's words (a rule about the whole case, in place of following
each draft, which kept leaving a way).

**Once a client's case has read its journal, the case is used only while the gate is open.** The gate is open when the owner's
confirmation of the consent stands, the client list names the copy, the client's current grant opens it for session use, and a
passing cold-test receipt names exactly the copy's current publication, the reader in use and the pass rule. The runner checks the
gate at turn start, at every worker handoff, including retries, and before showing a provisional or delivered reply. In a case that
has used its journal, every OpenAI worker handoff requires standing version 2 consent, even when that packet has no new journal
quotes. The consent check, worker launch and stdin handoff use a single hold of the trial folder's lock. A withdrawal committed
before handoff stops that packet. A withdrawal after handoff takes effect at the next check. The same lock orders withdrawal
and sending a reply. A command waits up to ten seconds for that lock.

- Withdrawal pauses the case, hides its conversation, and disables Send and the input. The page drops cached
  transcripts, resume choices and drafts when consent changes or the case is deleted. It waits for reconcile before showing
  conversation content for a different case. A failed case-list refresh leaves the current view and composer intact.
  If a live stream already showed the fixed emergency line when its epoch changes,
  that line stays visible for the case until the page reloads or the case is deleted.
- The consent revision and Delete generation define the current epoch. Reconfirming starts a new conversation and invalidates
  older kept plans. Reconcile shows the current conversation. Only safety restrictions carry forward,
  including the strictest crisis levels, any under-18 or danger flag, and
  the strongest protective gate with any human-review requirement. Fresh assessments follow the existing rules for clearing gates.
- The page sends its case's current epoch token with client messages, resume choices, reply retries and journal uploads. A stale
  request gets “This conversation changed: reload.” The fixed emergency line can go out while the journal gate is closed.
  A provisional reply needs its original epoch and the same live gate as a final reply.
- The owner's case uses no trial-folder lock, journal consent check or epoch for replies, reconcile, Run log, Turn Details,
  Delete or kept-plan Delete. Delete goes through the vault and clears the runtime state and Run log, as on main. If a lock is
  left behind, the case list shows the owner's case alone until the lock clears. A client's reply still needs the lock, and the
  page shows the fixed emergency line under a lock error.
- The server waits up to ten seconds for the response to finish. On timeout it closes the connection and leaves the delivery
  unpublished. For a client reply it also releases the trial-folder lock. The page can retry. HTTP finish means the operating
  system took the response in full. The browser might never receive it. If the marker was renamed and its directory sync
  fails, the delivery counts as published. A delivery without the marker field is a published record in main's format.

A missing receipt, changed publication, reader or rule, or a grant without journal access can close the gate even while consent
stands. The case then makes no model calls or new publications of final replies. A turn that needs the gate to complete closes
as a failed check, including an approved one found on restart. A frozen journal snapshot records the original corpus and a digest of its passing receipt. A recovered draft needs
that same copy and receipt for delivery. Confirming the consent again (with the copy's receipt in place) opens the gate for new turns,
and so does a passing cold test where only
the receipt was missing, or of another reader or rule; deleting the case removes the case, its copies, their journal folder (the key and the
receipt) and everything drawn from it, and the list then names no copy and no server case of theirs (the consent stays as recorded),
so the client starts afresh. The page says so under a client whose consent
is withdrawn. A client's deletion is made under the trial folder's lock: while that can't be had, nothing is deleted and the page
says why. Once the case is gone from the vault, it's deleted whatever becomes of the rest (the vault's own last steps, the client's
place on the list, their journal folder, what the running trial remembers, the case's run log): each is tried, the page forgets the
case all the same and names what couldn't be cleared ("The case was deleted. Some leftovers on this computer remain: …; press Delete
again to clear them."), and Delete again clears it. A vault that fails with the case's file gone already (found by loading the case)
leaves "some of the vault's own files for the case", also for your own case; a client's server case then stays theirs on the list (no
other client's copy can come from it) until a Delete the vault finishes. One that fails with the case still there, or where that
can't be seen, deletes nothing more, and the page says that Delete didn't finish. The journal folder counts as removed once the folder
it was in is synced, so a power cut can't bring the key back. (The folder's lock, when it can't be looked at or removed, is named too:
stop the trial and remove it by hand.) Cases that never read a journal, the owner's own included, are never stopped by the gate. With
`--response-evidence`, every turn (your own included) is checked against the sources it rests on: the writer sees the turn's evidence,
the whole checker returns the evidence review the program then checks word for word, a declared journal quote must be word for word in
its source, and the store admits the reply only with its evidence. It needs the whole checker. A reply resting on the journal sends up
to about 8,000 more tokens of quotations (six of them, twelve after a repair's search) to the writer and the checker, again at each
repair.

### Limits while journal use is switched off

1. Ordinary reconcile accepts an out-of-date token and returns the current case view. An explicit retry of an unpublished
   answer checks the token. The switch prevents new retrieval from a journal copy. Stored answers are covered below.
2. An earlier “acted or about to” reading does not make an emergency number mandatory after reconfirmation, as on main for later
   turns. Only the safety level can carry forward. The reader is off for the new conversation.
3. The test for the shared case view accepts a view with no epoch set, which can admit older turns to that view. The disabled
   reader supplies no new journal material.
4. The ten-second response deadline can run past the end of a client's waiting withdrawal or Delete's lock wait. While the reader is
   off, that response has no new material from the client's journal copy.
5. The thirty-day expiry covers older kept plans when expiry runs. A paused reconcile skips expiry and can leave an expired plan
   encrypted in the vault until the next expiry check.
6. A client's Delete refuses an already stale token before marking the case pending. A token can go stale before the durable
   Delete, and Delete still accepts a request without a token.
7. A lock left behind blocks client replies until someone clears it. The page shows the fixed emergency line with the lock error.
8. Another tab's Delete and a consent change both change the same opaque token. A page that only sees the token change cannot
   tell which occurred, so its retained emergency line may stay visible until reload.

While consent stands, reconcile can show an answer from the current consent epoch that already quoted the client's journal.
That answer can also go to the model as conversation context on the next reply, subject to the existing journal consent and
copy checks. Only tests switch journal use on to write such an answer in this version. Withdrawal or Delete stops its reuse in
runner conversations. The pre-existing routes listed under People and consent remain relevant to older stored records.

## Providers

- `mixed`: the readers on Claude Sonnet 5.5 and the checker on Claude Opus 5.5; the writer and its repair on GPT through Codex.
- `codex`: every worker through `codex exec` on the ChatGPT plan Codex is signed into (`codex login status`), with Codex's own
  model.
- `claude`: every worker through `claude -p`: readers on Sonnet 5.5, writer and checker on Opus 5.5.

Claude workers use the sign-in folder `INNER_SIGNAL_RUNNER_CLAUDE_CONFIG_DIR` (default `$HOME/.config/claude-innersignal`; sign in
there once with `CLAUDE_CONFIG_DIR=<that folder> claude`, then `/login`). Each worker's packet, the person's words included, goes to
the company that runs it (design, section 6).

## Switches

Off unless a flag turns them on: `--response-evidence` (`INNER_SIGNAL_RESPONSE_EVIDENCE`, for the trial only; above),
`--kept-plan` (`INNER_SIGNAL_RUNNER_KEPT_PLAN`), `--number-now`
(`INNER_SIGNAL_RUNNER_NUMBER_NOW`, off until the owner says; design, section 9b), `--feedback-link`
(`INNER_SIGNAL_RUNNER_FEEDBACK_LINK`), `--owner-fallback` (`INNER_SIGNAL_OWNER_FALLBACK`), `--fixed-message-on-failure`
(`INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_FAILURE`, only with `--owner-fallback`: the owner's fixed message also when the plan's
limit, a lapsed sign-in or the time ends a turn of a conversation about wanting to die or getting safe; design, section 7) and
`--fixed-message-on-any-failure` (`INNER_SIGNAL_RUNNER_FIXED_MESSAGE_ON_ANY_FAILURE`, only with `--fixed-message-on-failure` and
`--owner-fallback`: his fixed message after every failure in such a conversation, a refusal, a failed call and an interruption
too; off until he answers question i68, part 2; design, section 7). No `INNER_SIGNAL_` setting of the shell reaches the trial's
server, so one set for the usual app can't turn anything on or point the trial at another vault.

The rest of the app runs in mock mode, and no decision ledger is written into the checkout. During the trial, Structured hypnosis
and Supervisor drafts are hidden because they use the app's separate model pipelines (hypnosis can fail in mock mode). Guide Packet
is hidden because it manages the app's rules, not this trial's; no Guide Packet installation is needed. Local data is hidden because
its export/import/erase buttons handle browser-session memory, not the trial vault. State & tracker remains available: its state,
tracker, journal and encrypted handoff routes work against the trial's own case without a model. The tab bar explains which part is
the trial. With the trial on, the badge at the top shows who reads, writes and checks, and the page hides the usual app's "Reasoning depth" menu and
its sentences about the fast Sonnet path.

## Keep one address

The page keeps its settings in the browser, per address. Open `http://127.0.0.1:8797` each time; the server's own first line names
`localhost`, which the browser treats as another site.

## Released rules and the page version

`INNER_SIGNAL_RUNNER_RULES_ROOT` tells the trial controller which plugin tree to load, with box guidance on. The start command
passes the extracted release tree and `INNER_SIGNAL_RUNNER_TRIAL_DIR`, the trial's folder. A rules root must be an absolute path
to a directory inside that folder, checked on real paths so a symlink cannot escape it; otherwise trial startup fails. The settings
file's containing folder can also identify the trial folder for callers that do not set `INNER_SIGNAL_RUNNER_TRIAL_DIR`.

If there is no local `origin/stable` ref, the command plainly says it is using this checkout's rules. With no rules-root setting,
the controller also uses the checkout. `/health` reports `runnerRules: { version, sha256, source }` only with the trial on: source
is `stable <short commit>` for a release snapshot, or `checkout`. The footer separates the rules version and hash from the page's
runtime version and warns when the rules come from the checkout. With the trial off the ordinary footer and tabs stay as before.
The always-visible emergency line keeps its words and note role, in small muted text below the message box and Send button. The
highlighted emergency line inside a conversation and its triggers are unchanged.

## Run log

The trial's **Run log** button opens a summary and one expandable row per finished runtime turn. It reads only stored turns through
`GET /v1/runner/log?caseId=…`, with the runner page's local-owner, matching-origin and case-read authorization checks. Browsers omit
Origin on a same-origin GET; that route also accepts a matching Referer together with `Sec-Fetch-Site: same-origin`. A bearer token,
foreign host, foreign origin or foreign referrer does not grant access to the page route.

The log holds start/end times, total milliseconds, time to first words (the provisional reply, highlighted line, or final reply or
closing, whichever was first), delivery or closing kind and reason code, the crisis reader's level, repairs attempted, and every
recorded worker call's role, attempt, provider, model, effort, duration and reported input/cache-read/cache-write/output/reasoning
counts. Rule-part names and byte sizes appear where recorded. Checker findings contain codes and severities only. Each turn's
`failures` list holds invocation-level failure codes, including failures after workers answered; the summary counts these without
counting the same failure on that invocation's terminal worker attempt twice. An earlier failed attempt followed by a successful
retry is still counted separately from a later invocation failure. The summary has
turn count, median and nearest-rank 90th-percentile total/first-word times, mean workers and repairs per turn, token sums by provider
and model, finding-code frequencies and failure-code counts. Token categories preserve each provider's reported meanings; they are
not a currency estimate and cache/reasoning counts must not be added to other categories as if every provider counts them separately.

**No words are stored in this log.** It has no person's messages, replies, provisional replies, highlighted lines, journal text,
kept-plan text, finding descriptions, quotes or links. Fields are copied individually from an allow-list. Findings outside the fixed
protocol/program code list become `UNSPECIFIED_FINDING`; unknown failure codes become `PROVIDER_FAILED`. Unreported historical token
counts, durations, efforts and rule parts stay unknown rather than being guessed. Earlier failures whose receipts were never stored
cannot be reconstructed; new failed calls retain their receipts too.

The server rewrites `<trial dir>/runner-log.jsonl` (0600; a client's case, `runner-log-<case id>.jsonl`) in full from stored finished turns after each turn, after reconciliation,
and at server start, whether or not a file already exists. The first line is one header naming this server's rules and arrangement.
Every turn row has a `schema_version` and its own `rules` and `arrangement`, saved with the turn when it was created; both are `null`
for turns that ran before this was recorded. Old rows keep their own configuration after a restart with different settings. Provider
names in the arrangement are only `claude` or `codex`, and rules versions contain three digit groups separated by dots; invalid
stored values project as `null`.
Each rewrite uses a new, exclusively created temporary file in the same folder (0600, no symlink followed), syncs it, then atomically
renames it over the log. An interrupted rewrite leaves the previous complete log intact; a leftover temporary file is never read.
An unfinished turn appears after reconciliation closes it. Writes run after the response, and logging errors are caught and dropped;
they never fail a turn. **Delete this case deletes that case's JSONL file too** (and, for a client, their journal folder and their
copy's place on the client list; the page names what it can't clear), and clears the page's log panel. No log route, file writing or
Run log button is active when the trial is off.

## Details view

Each Run log row's **Details** button opens that turn's words on the owner's local page only. `GET
/v1/runner/turn-details?caseId=…&turn=…` uses the Run log's turn number (a positive decimal integer, without leading zeroes),
the same local-owner, matching-origin and case-read checks, and `Cache-Control: no-store`. Unknown, unfinished or malformed turn
numbers return the fixed `RUNNER_TURN_NOT_FOUND` error without details.

It reads the encrypted case on request and writes nothing. It shows the person's message, stored reader results, refused
provisional problems, any provisional reply, drafts in order, each checker's full stored findings, program-check problems,
the stored findings supplied for repair, the delivered reply or closing, and that turn's rules and worker receipts' rule-part
names and sizes. Missing outputs, separate quoted spans, exact repair prompts and individual concurrent-worker completion order
are marked **not stored**. The highlighted emergency line's stored reason is shown; its historical exact wording is not stored.
One Details panel opens at a time; Close Details or Escape closes it. All content is literal, wrapping text, with no active links.
The **Run log still holds no words**, in its route, panel and JSONL file. With the trial off neither view is available.
