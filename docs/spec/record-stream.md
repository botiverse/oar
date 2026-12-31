# One stream, three record kinds

> Part of the [record-stream spec](README.md). Related design pages:
> [hard problems 5-8](../design/hard-problems.md#the-session-and-event-model),
> [foundations](../design/foundations.md).

Control (open / prompt / steer / queue / withdraw / abort / stop_task / compact / configure / goal controls / dispose and their replies) and
facts (what the runtime actually said) are records on one stream, and
control never decides whether a fact exists. A model that pushes both
through control objects lets the control plane trim, synthesize, and
constrain facts, so whether a fact exists depends on whether an object is
still alive. Attribution, the session graph, and the cursor cannot be built
on a stream that loses facts. The five ways such a model loses facts are in
the [decision](../design/decisions.md#control-objects-as-the-event-model-2026-09-03).

## Evidence B: why the fix is not split into two channels

Control and facts share one channel because two paths share no seq: "did
the abort land before or after that tool_result" would become unanswerable.
Every shipped runtime carries both on one channel as well; the vendor
evidence is in the
[decision](../design/decisions.md#separate-channels-for-control-and-facts-2026-09-03).

## The rules

### Placement and release

`Runtime.execution` is a readonly, static adapter declaration: `process` for
native process execution, `in_process` for an SDK running inside the host, or
`null` when the adapter has not declared it. It is available before installation
or session open, does not vary by installed version, and keeps the same value
on every instance returned by `withPlacement()`. It does not declare sharing
support; the adapter checks that separately at open. Pi's and Cursor's
subprocess modes declare `process`; Pi's SDK, Cursor's default in-process
mode and Pi Durable declare `in_process`.
Cybion, Morph and undeclared custom adapters report `null`.

A host that wants no process sharing chooses by this declaration:

```ts
const selected = runtime.execution === "process" ? runtime.withPlacement("isolated") : runtime;
```

This leaves SDK and undeclared adapters on the host's existing runtime instance.
`null` is not evidence of either execution mode or isolation.

`Runtime.placement` is the host's request: `auto`, `shared` or `isolated`.
`withPlacement()` returns a new instance with its own process pool. Module-level
default instances request `auto`. At session open, the adapter checks the
installation's version and platform against its observed sharing support.
`auto` uses isolated processes until that evidence exists; explicit `shared`
is refused with `UnsupportedOptionError` on `placement`. An in-process runtime
also refuses explicit `isolated`. No native runtime is admitted to shared
placement in the current release
([admission status](acp-shared-connection.md#admission-status)): OpenCode
2.2.3 and 2.2.5 shared under 0.81.0 and 0.82.0 until 0.83.0 withdrew that
admission, so every OpenCode `auto` open is isolated
([admission boundary](../runtimes/opencode.md#shared-process-admission-boundary)),
and Grok sharing is refused. The in-process SDK runtimes use `in_process` under `auto` and refuse both
explicit process placements. Custom adapters without a placement declaration
keep their existing `auto` behavior and refuse explicit placement requests.

Each session from an adapter with declared execution exposes its actual `placement` (`shared`, `isolated` or
`in_process`). An `open` request records the requested placement and its
`opened` response records the actual placement, without recording environment
values or process configuration. A pool belongs to one runtime instance;
every process-level field of `ProcessConfiguration`
([`shared/process-pool.ts`](../../packages/oar/src/shared/process-pool.ts))
must match before sessions join it.
Environment matching includes resolved inherited values, not only the overlay.
Session-level cwd, model, effort and MCP settings may share a pool only where
the runtime's protocol has proved their isolation. Legacy custom adapters and
logs without an `opened` record report `Session.placement` as `null`; OAR never
guesses it from the runtime's name. The community Morph adapter also keeps
its existing undeclared placement: it attaches to a Console or shares one by
state directory, outside this runtime-instance pool contract. Morph has no
open/opened pair and rejects explicit placement requests until it is migrated.

For adapters with declared execution, every successful open, including `resume`, begins at seq 0
with `toRuntime` request `{ kind: "open", placement: "auto" | "shared" | "isolated" }`.
Seq 1 is its paired `{ kind: "opened", placement: "shared" | "isolated" | "in_process" }`
response. These are OAR lifecycle records, not native initialization frames.
Native initialization frames and requests follow them in their original wire
order, including frames that arrived before the native session's opening reply.
An open that rejects before returning a Session exposes no session stream.

Runtime definitions include `execution`, `placement` and `withPlacement`; custom runtime
objects can use `defineRuntime` to obtain these members. Its second argument's
`execution` declaration controls both the public field and placement selection;
omitting it yields `null`. Supplying `shared` hooks requires `execution: "process"`;
`defineRuntime` rejects a missing or incompatible declaration, including for
JavaScript callers. Manually constructed `Runtime` objects must supply
all three members. The `open`, `opened`, `cleanup` and `released` bodies and
the `released` event are members of the public TypeScript unions; exhaustive
consumers must handle them. Hosts must not assume
the first record is a native frame or a prompt. `events()` omits open, opened
and cleanup; it projects released as an OAR event. Voyage records retain all
these bodies unchanged, and `redactRecord` preserves these credential-free
lifecycle shapes. Logs without opening records remain replayable: folds do not
invent placement or extra records for them.

A `released` response is OAR's own observation: it stopped controlling this
session while peers can still use the process. It answers a dispose or an
accepted abort that reached its fallback. It explicitly says the native turn
may still run and work started after cleanup may continue. It is not a native
`turn_ended`, a process exit, or Pi Durable's watch-only dispose.

Release ends the waiting turn as `aborted` only after that turn's accepted
abort or dispose request, using the same stop-evidence rule as exit. Later
controls are rejected. `session_released` means an abort fallback released the
session without a host dispose request. Once the host requests `dispose`,
`disposed` takes precedence, including shared sessions; an actual process exit
still takes precedence as `runtime_exited`. Exhaustive TypeScript switches
over `RejectionCode` must handle `session_released`. Every late native frame remains recorded,
including tool and usage evidence; it cannot reopen OAR's released turn.
Neither tools nor background tasks are inferred stopped from release. A view
may show late native content in a new display segment, while its OAR status
stays released and its settled wait keeps the original outcome. Pending input
delivery is not declared failed or safe to retry merely because control was
released: the native process can still consume it. A `cleanup` response
records whether the per-session cleanup completed or failed; failure never
claims that work stopped. Cleanup runs at abort fallback and again at dispose.
Abort fallback records `accepted` only if the abort is still pending, then
records `released` before awaiting bounded cleanup,
so late native completion cannot admit another prompt during that cleanup.
The cleanup result is recorded separately even if the process exits meanwhile.
Shared disposal releases this session, or records an actual exit when the last
session disposes the process. A completed dispose that releases a lease
unsubscribes from process exit; that session receives no later exit report.
Abort fallback alone retains the lease and exit observation until dispose.
Dispose after an abort release does not repeat `released`; it answers with
`accepted` after relinquishing the lease, or `exited` if it stops the process.
A failed process stop answers dispose with `rejected`, retains shutdown
ownership and permits a later dispose to retry. New opens never join a
process whose shutdown began. A process fault records its exit for every
still-attached session. Sessions and processes are never silently restarted.
The internal [ACP connection ownership](acp-shared-connection.md) mechanism
implements these boundaries with explicit native id routing; the mechanism
alone admits no native runtime to sharing.

**frame**: the runtime's own words. Expects no reply; append-only;
monotonic seq. oar never synthesizes a native turn start or turn end frame. The turn's start *is* the
prompt request itself, and its end is the runtime's own completion event
(claude's `result`, codex's `turn/completed`); if a runtime doesn't report
one, it is honestly absent. Explicit adapter-named control-observation frames
(such as `$/cancel_request` on ACP when withdrawing an unanswered `toApp`
approval on cancellation, accepted `abort()`, turn closure, exit or disposal,
and `oar/approval_withdrawn` on Muse on turn closure, exit or disposal, or `codex/held_refused`, `pi/held_refused` and
`cursor/send_rejected` on held-queue dispatch refusal) carry their own
discriminators rather than impersonating native turn frames.

**request**: an action record that expects an outcome; bidirectional.
App-to-runtime actions are defined by [`RequestBody`](../../packages/oar/src/contracts/records.ts). Runtime-to-app actions include
approvals, questions, external tools. toApp request bodies are runtime
verbatim with an open vocabulary, so `direction` is the only way a server
can decide "does the app need to answer this" without understanding the
body.

**response** records an observed outcome. Its `requestId` identifies the
request when one caused the outcome. A spontaneous process exit has an
empty `requestId`. A response exists *only* when oar observed an outcome the
runtime will not say itself (e.g. the process exit code after a dispose).
Outcomes the runtime does say (a prompt completing) are answered by its own
frames, and oar adds no echoing response (it would be a synthesized
`turn_ended` under a new name). A request without a response is an honest
record: the action was initiated and the outcome was not observed (crash,
oar itself killed). Backfilling a guessed response is forbidden.

An `exited` response can carry an optional `reason` when OAR itself
terminated the owned process or could not verify descendant cleanup during
that shutdown. It explains OAR's decision, such as receiving a frame for
another session, and any observed cleanup limitation. Root exit does not
prove every descendant stopped. An independent native exit has no `reason`;
OAR never guesses its cause. The derived `exited` event preserves the same field,
and an unfinished turn's `runtime_exited` outcome uses it as its explanation.
This is an OAR control outcome, not a synthesized native frame or `turn_ended`.

Further rules:

- **Credential configuration values do not enter records.** This is the
  exception to verbatim recording: adapters replace documented credential
  fields with `[redacted]` before the kernel retains or publishes a frame,
  preserving names and other fields. Live observers and replay see the same
  redacted frame; the runtime's configuration is unchanged
  ([Grok MCP evidence](../runtimes/grok.md#session-mcp-servers)). Records a
  host stored before a rule existed are cleaned with `redactRecord` (root and
  `@botiverse/oar/observe`): it applies the current rules to one stored
  record, returns a changed copy only when it changed something, and is safe
  to run over all storage on every start (grok MCP notifications recorded
  before 0.32.1 carry the user's own MCP `env` values). `REDACTION_RULES`
  (same exports) says when and where to run it: `version` goes up whenever a
  rule is added or broadened, so a host rescans stored records only when it
  changes; `frameTypePrefixes` lists the `body.type` prefixes a rule can
  change, and a frame matching none is never changed, so storage can be
  pre-filtered by them. Version 2 adds CodeBuddy's `_codebuddy.ai/authUrl`
  prefix: the exact notification's `authUrl` field is replaced with `[redacted]`
  in both live frames and stored-record cleanup, preserving other fields.
- **Known session credentials are removed by value as well.** Before any
  request, response or frame is retained or published, its string values and
  keys are redacted, including native data and projected failure reasons.
  Control results, live observers and replay share those redacted records;
  inputs and configuration sent to the runtime keep their original values.
  Opening errors and later adapter errors use the same rule, including
  `message`, `stack` and structured `cause` data. Credential values are
  replaced longest first. Records without a matching string keep their original
  objects; no known credentials means no traversal or copy.

  For `SessionOptions.env`, a name's last underscore-separated segment must
  be `KEY`, `APIKEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`,
  `CREDENTIAL`, `CREDENTIALS`, `COOKIE` or `PWD`, ignoring case. The exact
  names `PGPASSWORD` and `AWS_BEARER_TOKEN_BEDROCK` are recognized, as is any
  name with the prefix `BOTTEGA_KEY_` followed by a non-empty suffix. For
  `ANTHROPIC_CUSTOM_HEADERS`, OAR protects the full value, each trimmed
  non-empty newline-separated line (`\r?\n`), the value after the first `:`,
  and (for `Authorization` or `Proxy-Authorization`, ignoring case) the token
  after the auth scheme. Values shorter than eight characters,
  null removals, and values starting with `/`, `~/` or a Windows drive plus
  `:\` are excluded. Thus `ANTHROPIC_API_KEY`, `BOTTEGA_KEY_OPENROUTER`,
  `AWS_BEARER_TOKEN_BEDROCK` and `MYSQL_PWD` are protected,
  while `SSH_AUTH_SOCK`, `GIT_AUTHOR_EMAIL`, `PASSWORD_STORE_DIR`,
  `GNUPG_PASSPHRASE_FILE`, `KEYTIMEOUT`, `AWS_ACCESS_KEY_ID`, `HOME` and `PATH`
  stay readable.

  MCP `env` follows the same name and value rules. MCP `headers` recognizes
  `Authorization` and `Proxy-Authorization`, or a final hyphen-separated
  segment in that same credential word list, ignoring case. This includes
  `Cookie`, `X-Api-Key` and `Api-Key`; ordinary `Content-Type` stays readable.
  Authorization values also contribute the part after their scheme (such
  as `Bearer`, `Basic` or `Token`), subject to the same value rules, so a
  bare echoed token is protected too. Error text uses the same selection.

  Independently of names, session and MCP environment values that parse as
  URLs with a nonempty password are protected in full, including PostgreSQL,
  MongoDB and Redis connection URLs. Their encoded and decoded passwords are
  also protected when at least eight characters long. A shorter password is
  not replaced outside its complete URL; a URL without a password is not
  selected by this shape rule.

  Pi additionally resolves the selected model's API key through its SDK at
  open and on native model changes, keeping previous keys protected for the
  rest of the session. SDK keys use the same eight-character minimum and
  path exclusion as environment values, so short local-provider placeholders
  such as `ollama`, `EMPTY`, `none` or `x` do not alter ordinary text.
  OAR does not scan the host environment or credential
  files. Keys a subprocess runtime independently reads from its login or
  configuration are outside this value-based rule. Unlike the structural
  `redactRecord` rules above, this needs the session's known values and does
  not retrospectively clean old stored logs. Matching is within a string in
  one record. When a model repeats a key from raw tool output (for example,
  after `env` or `echo $KEY`), its short text deltas commonly split that key.
  The complete tool-output frame is redacted, but the model's fragments are
  not: `SessionView` body text and `events({ coalesceText: true })` can
  reconstruct the original key. Split text, tool-input or tool-output deltas are outside
  this guarantee. This rule neither buffers the live stream nor rewrites
  previously delivered fragments.
- **Starts establish turns; content alone does not.** A prompt request opens
  a provisional turn. A verified native `turn_active` can open a turn without
  inventing a request or input id. The adapter also adopts that operation in
  its controller, so status, prompt admission and abort refer to the same
  turn. A native start preserves an already-running turn's phase.
  Root text, reasoning, tools, retries and automatic-compaction content
  outside a tracked turn remain recorded and delivered, but leave status
  idle. Idle status exposes `activity: { since, lastEventAt }`, both epoch
  milliseconds from the content records' `receivedAt`. The first such
  record sets `since`; later root content updates `lastEventAt`. Metadata
  and child content do not set this marker. It records observed activity,
  not proof that native work is still running, and clears on the next
  admitted turn start or process exit. A late tool update can still amend
  its original entry without reopening the ended turn.
  The session view uses `kind: "activity"` for content with no tracked turn;
  it has no turn outcome and does not occupy `openTurn`. A later prompt or
  native start opens a new turn without moving preceding activity into it.
  A sliced log without its start also produces activity: retain the start
  or restore the complete reducer checkpoint to recover its live turn.
  Only a native completion report supplies `turn_ended`; silence is never
  completion. Outside-turn activity produces no running-turn stall.
  `abort()` returning `no_active_turn` means no controllable turn was
  adopted, not that the native process has no background work.
- **Control never prunes facts.** There is no settled-gate anywhere:
  whatever the runtime said must enter the stream, even if it lands after a
  span has ended.
- **Reachability is read off the stream.** Once the stream holds an
  `exited` response (the runtime is gone), `released` response (OAR has
  relinquished control) or a `dispose` request (the
  session is being released), every later prompt / steer / queue / withdraw /
  abort, stop_task, compact, configure or goal-control request is rejected (`runtime_exited` / `session_released` / `disposed`) by the shared kernel
  before any adapter code runs: no adapter keeps a private "is it alive"
  flag. `dispose` is the one control that still goes through after a
  release or observed exit. After exit it is recorded and answered `accepted` at once (nothing is
  left to release), so a session whose runtime died on its own still ends
  with an answered dispose rather than a dangling one.
- **Control responses answer only "accepted or not".** Final states and
  landing points are always events. A rejection carries one typed `code`
  (`busy`, `no_active_turn`, `not_queued`, `unsupported`, `runtime_exited`, `session_released`,
  `disposed`, `aborted`, `runtime_refused`, `session_not_found`, `error`) next to the prose `reason`, so an application
  branches on a word, not on vendor text. A classified rejection may also carry
  `failure` (a `FailureClass`) where the runtime's error code says one, as
  `input_dropped` does; `session_not_found` means the runtime no longer has
  the session, so no later control on it can succeed and a host reopens it
  with `resume` ([codex refusals](../runtimes/codex.md#refusals)). `unsupported` means the runtime
  cannot do this control with these inputs (images where it takes none,
  images on a cursor steer, or no input at all); a control a runtime cannot do at all is a
  member the session lacks, never a request that is always rejected: a
  session that cannot steer has no `steer`, so its stream holds no steer
  request.
- **An interrupted process can still exit before replying.** Claude and
  Codex answer pending aborts `rejected: runtime_exited` if the process dies
  before OAR takes over. If the interrupted turn has not ended within ten
  seconds, OAR accepts its still-pending abort requests, then terminates the
  process. Acceptance records that OAR took over the stop; it does not say the
  process has exited yet. A late native reply remains a frame, never a second
  response. On POSIX this sends SIGTERM to its process group, then SIGKILL
  after the normal kill grace period (another ten seconds by default,
  `OAR_KILL_GRACE_MS`), which also reaches its descendants that left the group
  (claude's Bash tool commands); on Windows it force-terminates the process
  tree with `taskkill /T /F`, including any launcher and the runtime behind it.
  An interrupt acknowledgement does not cancel this fallback; a turn end
  does. A native refusal cancels only that abort attempt; it must not kill
  work the runtime refused to interrupt. Hosts resume the native session to
  continue after this fallback.
- **An isolated cancel observes ownership before dispatch.** User abort in
  isolated ACP and stream-json takes one fresh asynchronous process-table
  observation before sending the native cancel or interrupt. It waits at most
  one second, including any wait for a fresh shared query batch, which can
  delay abort dispatch by up to one second on Windows or another slow host. There
  is no retry. At the deadline OAR sends the cancellation and records an incomplete
  `before_cancel` observation; a late query result is never used as evidence
  predating this cancellation. An underlying query shared with other callers
  may continue within its own budget, without extending the abort's wait.
  The existing ten-second fallback starts when cancel is sent.
  On a cold Windows host, starting PowerShell and reading the process table
  can exceed this budget. Cancellation still proceeds at the one-second limit.
  The observation belongs to the current turn, including a resumed turn.
  OAR holds its queued input only during this observation window. New prompt
  and steer calls wait for this window, then use the existing post-cancel
  acceptance rules instead of adding an observation-specific busy refusal. If
  the turn ends in that window, the abort is rejected `no_active_turn`, no cancellation
  is sent, and queued input can proceed. Repeated aborts share that turn's
  observation; the next turn takes a new one. Identities are committed only
  immediately before sending native cancellation. Completed turns do not kill
  tools. Captured identities remain available to a later fallback or disposal,
  alongside freshly observed descendants, and require fresh identity checks
  before any signal. A failed or timed-out cancellation observation leaves
  cleanup explicitly unverified even if a later disposal snapshot succeeds:
  the first cancellation may already have detached an unobserved tool.
  This unverified observation is retained for the later dispose or host-exit
  cleanup report.
  An exit after cancellation was sent but before that turn's cancellation
  completes is attributed to that cancellation for cleanup and diagnostics.
  A refusal or turn end clears the active cancellation marker. A later,
  unrelated natural exit does not become a host stop because of an old abort.
  Shared ACP never claims the pooled process's descendants on a session abort;
  it uses the native session cancel/close and explicitly owned host terminals.
  Without native PID-to-session association, tool ownership is not inferred
  from the common parent process.
- **`endTurnProcessesOnAbort` ends what the aborted turn started.** On Grok
  ([mechanism](../runtimes/grok.md#ending-a-turns-processes-on-abort)) and
  Devin ([mechanism](../runtimes/devin.md#ending-a-turns-processes-on-abort))
  OAR stops the terminals it hosted for that turn when the turn closes and
  records the same `cleanup` response below, with `signalled` counting the
  commands it stopped. On a Codex session that opted in (isolated only;
  [support](runtime-matrix.md#ending-a-turns-processes-on-abort)), each
  `prompt` starts a process-table read (the baseline) before its native turn
  start, without delaying it. An abort takes
  the observation above, with the same one-second limit and cancellation sent
  at the deadline. After the native turn end reports that turn interrupted,
  OAR reads the table once more and sends the kill to every process below the
  runtime that is absent from the baseline as the same process (pid and start
  time), and to what those started since. The runtime itself and members of
  its own process group are left alone, as is everything below a baseline
  process outside that group, however recently it started: an MCP server's
  worker is the server's. A process group is signalled only when every member
  the fresh table shows is a target. Nothing is sent to the runtime for this
  and no frame records it: `native` stays what the runtime said.

  The outcome is one `cleanup` response on the abort request, recorded after
  the turn's end frame, in the same shape as a fallback or dispose cleanup and
  likewise read from `records()` or `rawEvents`, not `events()`. `completed`
  carries `signalled`: how many processes passed the identity check and were
  actually sent the kill (not that each has exited; zero is valid, as when
  each had already gone). A process the system refuses to let OAR signal
  (`EPERM`: another user's, as under a `sudo -u` wrapper) is not OAR's to
  stop and not a failure: it is counted in `foreign` (present when nonzero,
  on `completed` and `failed`), and it may still be running. One in a group
  whose group signal reached another member counts as signalled instead, as
  any member of that group does. `failed` says why not every
  target could be signalled. If a signal failed with another native code,
  `reason` gives how many and the code, and `signalled` is present when
  others were sent. Otherwise
  nothing was signalled, because the baseline or snapshot read failed or had
  not finished; the turn had no baseline because `prompt` did not start it (a
  drained queue, a goal continuation, a compaction); the fresh read failed;
  the turn ended some other way than this interrupt; the runtime exited first
  (its exit cleanup then applies); or the host is Windows, which has no process
  groups to tell these processes apart. An unreadable table never reads as no
  descendants, and an unknown baseline never kills. An abort refused or
  rejected, including one whose turn ended before the interrupt was sent, has
  that response as its whole record: it ends nothing and no `cleanup` follows.
  Without the option none of this runs.
- **A failed process-table read is not an empty tree.** Cleanup records the
  source, duration and bounded failure fields internally, without process
  names, command lines or environment values. Before EOF it retries a failed
  read at most once while the root remains alive, preserving both observations,
  within the budgets in the next rule.
  Successful observations count skipped permission-denied procfs entries and
  Windows entries without creation times; these identities are never signalled.
  Malformed rows or a missing host identity still fail the observation.
  A successful retry uses the normal snapshot path. If OAR takes a stop action
  but capture remains unverified, or a later identity check fails, `exited.reason` explicitly says descendant
  cleanup could not be verified; startup errors retain their native class
  and cause with the same explanation. EOF and native shutdown hooks still
  run, and normal bounded escalation still stops the owned root. Remembered
  PIDs are signalled only after their start identities match a fresh table.
  Force and post-exit cleanup also follow new descendants of those matched
  entries. Windows parent links are usable only when each child's creation
  time is no earlier than its parent's: a stale ParentProcessId from an older
  owner of that PID cannot authorize cleanup.
  OAR never issues a PID tree kill for a root already reported exited. The
  synchronous host-exit hook reports an unavailable table to stderr and
  continues stopping other owned roots. These observations do not change
  installation deadlines or Windows `resources()` (which remains `null`).
- **Normal cleanup does not block the host's event loop.** Disposal and
  startup-failure cleanup read process tables asynchronously. `kill()` marks
  the transport as stopping immediately; subsequent `write()` calls are
  silently ignored, including before EOF while capture is pending. Capture,
  force revalidation and final descendant cleanup are ordered for each root.
  ACP cancellation stops protocol delivery immediately but drains the raw
  stdout bytes during shutdown, without parsing or recording them. It must
  not close that pipe during capture and cause the agent to exit on EPIPE
  before EOF or its shutdown hook. After final cleanup it closes that input,
  even if a surviving, unobserved descendant still holds the writer.
  Protocol or stream errors that close the SDK also start process shutdown,
  so an isolated session records an exit without waiting for host disposal.
  Normal stdout EOF is identified at the transport boundary and does not
  start cleanup: the agent can finish native shutdown after closing stdout.
  If it stays alive, host disposal still performs the normal cleanup.
  The final `exited` notification is still emitted exactly once after cleanup;
  it may follow the native exit by an asynchronous cleanup phase.
- **Unexpected session-process exit.** The `exited` response carries the
  observed exit code. On a signal exit its code is null and its reason names
  the signal. An isolated process can include its bounded, redacted stderr
  tail. This covers the isolated ACP (including Devin) and stream-json runtimes, Codex,
  Muse, Bottega, Factory, DSH, Pi RPC and the Cursor SDK subprocess. Pi and Cursor also
  have in-process SDK placements, and Pi Durable runs in process. Those
  placements have no session child stderr. For the experimental shared ACP
  placement, only the process diagnostic receives the redacted stderr.
  Each attached session receives the common exit code or signal. Current
  process-sharing admissions are described under [placement and release](#placement-and-release).
  A native error concerning an internal worker can arrive on a connection
  that is still live. OAR reports the worker details the runtime supplies.
- **A process left holding the output pipes never holds up the exit.** After
  the root's native exit and its cleanup, OAR waits at most 2 s for the root's
  stdout, stderr and private pipe to close (POSIX). A process the root left
  can hold them as long as it lives: a background job, or, under a `sudo -u`
  wrapper, the worker's tree that a signal to sudo orphaned and OAR may not
  signal. Past that limit OAR closes its end of each pipe it is still reading:
  read to its end, such a pipe is open only because some process holds it,
  whether or not one can be named. A pipe holding data its reader has not
  taken yet (paused, or a `for await` reader still busy) is left to that
  reader; once it has taken the data, the pipe is closed like the others if
  still open, and joins `cleanup.heldPipes`. Such a pipe is closed after
  `exited`, which has already been emitted: its `reason` never names it, and
  only `cleanup.heldPipes` read later does. A reader that has not taken the
  data within 60 s keeps the pipe open: OAR stops looking at it, and keeps
  the processes then in the root's group by identity, as below, in place of
  the root. `exited.reason` and
  `cleanup.heldPipes` name the pipes closed and the processes then still in
  the root's process group, which may hold them; a holder outside the group
  (another user's tree that left it, a tool in a session of its own) is not
  seen, and the holders are then empty. Whatever is written to a closed pipe
  afterwards is lost (the writer gets `EPIPE` or `SIGPIPE`, and may exit for
  it), so the output read may be incomplete. OAR does not signal the holders
  for this. For the host-exit hook it keeps each of those group members by
  identity (pid and start time) and signals only those the process table
  then shows as the same process; it no longer signals the root's group by
  number, which a later process may have reused. When the table could not be
  read, cleanup is `unverified`, keeps that read, and nothing is kept for
  the hook. One-shot commands (probes) bound the same wait: without a
  deadline, 2 s after the exit; once stopped (a deadline or a cancellation),
  2 s after the SIGKILL escalation has been sent. That only bounds the wait:
  a command whose pipes close (it and its tools exited on the SIGTERM)
  returns at once, not after the kill grace. When OAR closed a
  command's pipes its result is not `ok`: it fails with `OUTPUT_INCOMPLETE`
  and carries `heldPipes`. On Windows sessions resolve `exited` without
  waiting for the pipes, as before, and one-shot commands wait for them. When OAR stops a tree, the final five-second cleanup budget covers both
  revalidation before signalling and confirmation of exit on every platform.
  Before `exited` settles, each identified descendant OAR owns must disappear, have
  a different start time at the same PID, or be a POSIX zombie. A surviving
  identity, an unreadable identity or an expired observation leaves cleanup
  `unverified`. A direct `EPERM` puts that identity in the separate `foreign`
  count. Its exit remains unknown, and its open pipes still appear in
  `heldPipes`. Descendants never observed by OAR are outside this guarantee.
  Failed asynchronous observations settle as cleanup diagnostics, not unhandled
  promise rejections. A root observed exiting during capture cannot claim a
  reused PID or initiate another capture attempt.
  Concurrent callers may share a query only when all requested it before
  that query started. Requests arriving during a query wait for a later
  query; completed results are never cached for subsequent cleanup phases.
  Caller deadlines use a monotonic clock and include queueing. Before a
  pending query starts, expired callers are removed; if none remain, no OS
  query starts. A new caller can join an unstarted batch, but must still get
  a snapshot taken after its own request. Once started, a query completes
  under its own budget even if every caller expires. Each expired caller
  retains its timeout and cannot use the late result as identity evidence.
  Query subprocesses belong to the host's ownership registry, and their
  timeout includes pipe drain without recursively observing their own trees.
  A failed spawn without stdout settles as a read failure without leaving a
  deadline callback that can throw. The host-exit hook combines duplicate
  table-read warnings into one stderr report.
  Windows captures descendant start identities asynchronously before EOF or
  `taskkill`, then revalidates remembered descendants after native exit. An
  intermediate parent's exit cannot hide those observed tools from cleanup.
  Isolated ACP disposal captures before sending native cancel/close too:
  those operations can end a tool's shell before the runtime exits. Shared
  session release does not capture or terminate the whole pooled process.
  Whole-process disposal capture completes before its first native
  cancellation, EOF or signal; the per-turn user abort budget is separate
  as described above.
  Each `ps` or Windows process query has a five-second limit. Before-EOF
  capture has one five-second total waiting budget including queueing behind
  another caller's query and any retry. A timeout is not retried; another
  failure can retry once using only the remaining time while the root is
  alive. Timer delivery depends on the host event loop; this is not a
  five-second bound on complete disposal. Post-exit revalidation and force
  revalidation each also have a five-second total budget including queueing.
  Expiry reports unverified cleanup and discards late identity evidence; force
  still stops the owned root. The ordinary sequence is capture (at most five
  seconds), native stop and exit, then revalidation (at most five seconds if
  needed). Force escalation adds the existing grace and at most five seconds
  of force revalidation. Neither taskkill nor native exit has a hard deadline,
  so there is no promised worst-case duration for complete disposal.
  After the first actual Windows `spawnLineProcess` spawn with `killTree`, OAR starts
  one background preparation using the same serial [Windows process reader](../../packages/oar/src/shared/executable/windows-process-table.ts). It has a
  five-second total caller budget, never delays `spawned`, and is not retried.
  Preparation alone does not keep the host event loop alive: its timer and
  query handles are unreferenced. A foreground caller joining the same batch
  before it starts keeps that query referenced only if still live at query
  start; expired foreground callers do not keep preparation alive. Later callers get a fresh
  batch as usual. Query ownership still covers synchronous host exit.
  Only bounded success/failure metadata is retained as
  `diagnostics().cleanup.preparation` after that process's cleanup finishes;
  the metadata is sampled once then, never mixed into an unrelated running
  process or spawn-error diagnostic. No process table is cached or used as
  cleanup evidence. Preparation failure does not fail opening or claim
  cleanup failure. This includes short tree-owning line-process probes for
  models, inventory or account usage, and a Windows command shell that starts
  but later reports a missing target. `runExecutable` help/version queries
  do not trigger preparation.
  The synchronous host-exit hook neither waits for it nor uses its result.
  EOF-driven runtimes retain their native shutdown-hook grace unchanged.
  This deliberately trades a longer successful retry for bounded observation
  waiting: the baseline's slowest cold capture (PID 8704), whose retry
  succeeded after 11.4 seconds, would expire near five seconds as unverified
  and proceed with native shutdown; that does not imply the entire stop would
  finish at five seconds.
  A root that exits before OAR sends any stop action (EOF, a native cancel or
  close, or a signal/taskkill) is a natural exit, even if preparation or its
  observation is already pending. It keeps the native exit/error without an
  unverified-cleanup suffix; pending observation still settles before the exit
  notification. This corrects the 0.80.1 release note about more `missing_root`
  reports around disposal. After an actual stop action, failure to capture the
  root still reports unverified cleanup. A table read failure never authorizes
  signalling a remembered PID.
  Natural exits can leave orphan descendants that were not owned by an OAR
  stop sequence. A tool already outside the root's tree before the first
  successful observation remains unknown, as does a new tool that loses its
  parent before any later observation can link it. Per-turn cancellation
  capture closes the observed-parent gap, not these unobserved cases.
- **An exit after a host stop ends the running turn as aborted.** `status()`,
  `turnEndAfter` / `awaitTurnEnd`, and the record-based session view read an
  exit after that turn's accepted abort (by the runtime or OAR), or its
  `dispose` request, as `{ kind: "aborted" }`. An unanswered or rejected
  abort, or no stop request, leaves the exit `failed: runtime_exited`.
  Stop evidence is scoped to the root session and current turn and cleared
  at its boundary. A native turn end that arrives first keeps its outcome.
  `promptAndWait` reports `interrupted` with outcome `aborted` when its own
  timeout or signal caused the accepted abort and the turn ended by exit.
  The aborted outcome has no extra fields; the exit code remains on `exited`.
  OAR synthesizes neither a `turn_ended` frame nor a `timeout` rejection.
  The incremental `reduceStatus` keeps optional `stop` evidence in a running
  status (pending abort ids and `abortedOnExit`) so checkpoints preserve the
  same result as replay. Persist its whole `StatusState` checkpoint (which
  also holds native compaction correlation, provisional input admission and
  adapter queue ownership) with the consumed cursor and continue the fold
  from it unchanged. `Session.status().value` and
  `SessionView.status` give only the display `AgentStatus`, which cannot replace it
  ([checkpoint rules](manual-compaction.md#ownership-records-and-state)).
  `SessionView.statusState`, shared by all runtimes, appears when the fold
  needs this correlation, including sessions without input disposition events.
  Flat events alone omit accepted controls; feed records to the session view
  for this classification.
- **Spawned processes belong to the host's lifetime.** One synchronous Node
  `exit` hook kills OAR's still-running sessions, probes (inventory and
  account usage), updaters, logins and ACP terminals. POSIX sends SIGKILL to
  their process groups, and to the descendants of each child still running
  (read from the process table then, so not one already re-parented away
  from it) and their groups; Windows synchronously runs `taskkill /T /F` for each
  live child to include its descendants (bounded to ten seconds per call,
  falling back to the direct child on failure). Windows cannot reclaim a
  tree through a launcher that already exited: its pid may be reused.
  Pending asynchronous cleanup remains registered even after root and pipe
  closure. This hook revalidates its already captured descendant identities
  against a fresh synchronous table shared by all pending cleanups; an
  unreadable table or a signal whose target cannot be checked again before
  host exit is reported as unverified.
  This is a final
  fallback, not a substitute for disposal: no graceful hooks run. Node
  does not emit `exit` for an unhandled terminating signal, including
  SIGKILL, so hosts must handle ordinary termination signals themselves.
  On POSIX a host killed outright is still covered for every runtime OAR
  starts with a pipe on stdin: each has a `/bin/sh` guardian in a session of
  its own, holding a pipe from the host and a duplicate of the runtime's
  stdin. When the host's pipe closes without a release, the runtime is still
  alive (its stdin stays open), so the guardian checks it against the start
  time read at launch, records its descendants, sends SIGTERM to its group and,
  after the grace period, SIGKILL to the group and to each recorded process
  whose start time still matches. Graceful shutdown is unchanged: the host's
  own end of stdin still reaches the runtime at once
  ([host-exit-guard.ts](../../packages/oar/src/shared/executable/host-exit-guard.ts),
  [test](../../tests/process-host-death.test.ts)). On Windows, Node's job
  normally ends an attached direct runtime when the host dies. A detached
  tool can survive. Even an ordinary child launched through a shell can
  survive, as observed with cmd and Pi's Bash tool in both SDK and RPC
  sessions. A separate outer job contained those trees in a dedicated
  test host. OAR does not install such a job in the application
  ([Windows measurements](../../experiments/host-death-cleanup/windows.md)).
  A shared application's job has no per-session boundary. In the
  [embedded SDK and enclosing job tests](../../experiments/host-death-cleanup/enclosing.md),
  a detached background task survived disposal of the session that
  started it. The enclosing process limit could also allow a worker to
  start while preventing its next tool from starting.
  The `opencode serve` an OpenCode provider-auth facade owns also runs under a
  watchdog that stops it when its stdin pipe from the host closes
  ([OpenCode page](../runtimes/opencode.md#provider-authentication)).
  Processes spawned internally by an embedded SDK are outside this registry.
- **Locating a native session file.** `await session.nativeSessionFile?.()`
  returns the absolute path reported by the runtime once a regular file exists
  there. Compare files by filesystem identity because the runtime's path spelling
  can change between opens of the same session (Codex on Windows can add the
  `\\?\` prefix on resume). A fresh session can return `null` until its first turn
  is saved. The locator still works after disposal for a file the runtime kept. OAR only
  checks the path and leaves the file format to its owner.
- **A runtime's memory is read, never recorded.** `Session.resources()`
  answers `{ rss, processes }`: the resident bytes of the runtime process,
  the process group it leads and its descendants (those that left the group
  too), counted from one reading of the process table (Linux:
  `/proc/<pid>/stat`, its resident pages times the page size; other POSIX
  systems: `ps -A -o pid=,ppid=,pgid=,rss=`), and how many processes that
  was. Shared placement adds `scope: "shared_process"`: this is the whole
  shared process and its children, never a per-session allocation. A released
  session can still read that process while peers retain it.
  It is `null` once the process has exited, on Windows, which has no
  reader yet, and when the table cannot be read whole (a process gone between
  the listing and its read is skipped; any other failure gives no reading,
  never a short count). Concurrent calls share the read in flight. It is the host machine's state, not a runtime fact, so it
  enters no record; nothing is signalled, and the pid stays inside OAR
  (`dispose()` is the only way to stop the process). Sessions whose runtime
  has no process of its own (pi's and cursor's SDKs, whose memory is the
  host's) have no `resources` member
  ([process-resources.ts](../../packages/oar/src/shared/executable/process-resources.ts),
  [test](../../tests/session-resources.test.ts)).
- **A context breakdown is read, never recorded.**
  `Session.contextBreakdown()` asks the runtime now what fills its context
  window, by its own categories (`ContextBreakdown`), the way an inventory
  query asks what is installed: the session does nothing different for it, so
  it enters no record, and its answer is consumed before the projection. It is
  `null` once the process has exited. Only claude itemizes its context
  ([claude.md](../runtimes/claude.md)); every other session has no
  `contextBreakdown` member, and `contextUsage()` stays the fold of what each
  runtime reported on its own.
- **`turn_ended` is the last event of its turn.** Every event belonging to a
  closing turn, including its closing `usage` (tokens and context) and any
  `service_tier`, `model`, `tools`, `effort` or `input_dropped` reported on that frame,
  precedes `turn_ended`, also within one frame. Within one frame, nothing
  follows `turn_ended` unless a `turn_active` event opens a subsequent turn
  first (for example Pi Durable's view handover or Grok's deferred native turn).
  Consumers that finalize per-turn summaries at `turn_ended` therefore observe
  the turn's complete closing-frame events and usage before closing it. Across
  frames, a runtime can still send a late report after `turn_ended` (such as a
  Kimi ACP fallback or Antigravity `usage_update`, or a Qwen or Factory context
  reply that arrives after its bounded wait; Kimi KAP emits cumulative `usage`
  before `turn_ended` plus WebSocket `context` frames); OAR records that frame
  where it arrives, folds it into
  `usage()` and `contextUsage()`, and does not attach it to the already-closed
  turn.
- **A turn's completion frame may be boundedly deferred to read current context.**
  An adapter may hold a turn's native completion frame for a bounded window so
  it can query the runtime's current context usage before `turn_ended` is
  published. The deferred frame's content stays unchanged; its `seq` follows
  the context-query reply frame rather than raw wire arrival order, so
  `contextUsage()` is current when `turn_ended` becomes visible. On timeout,
  error or exit, the turn ends without blocking indefinitely and any late reply
  remains a raw frame without overwriting a later turn's reading. Current
  instances: Qwen (`get_context_usage`, 1 s bound before `result`) and Factory
  (`droid.get_context_stats`, 1 s bound before `agent_turn_completed`).
- **A turn is a span on the stream, not a control object.** The envelope's
  optional `spanId` holds only runtime-native ids (red line in
  [runtime-matrix.md](runtime-matrix.md)); records without a native turn
  id, such as pi's session-scoped frames, have none.
- **Query is a projection over the stream.** `model()`, `effort()`, `serviceTier()`, `tools()`,
  `usage()`, `contextUsage()` and `status()` (along with `graph()` and `placement`)
  fold incrementally over the emitted record stream, preserving their folded state
  across [`retainedRecords`](#bounding-retained-records) front eviction, and the
  query methods return `{ value, seq }`; `seq` is the last record consumed,
  or `-1` before any record. `status()` is the one the control decisions
  must agree with: a prompt recorded while it says `running` is rejected
  `busy`, and one recorded while it says `idle` is not refused as `busy`,
  with two known gaps
  ([state exceptions](manual-compaction.md#ownership-records-and-state)):
  Pi
  SDK/RPC release their run gate after publishing ordinary `turn_ended`, so a
  synchronous observer can see `idle` while `prompt` returns `busy`, even with
  no queue (submit after that observer returns); and OpenCode 2.3's own root
  reply to a background child's report has no native start or end, so status
  says `running` from that reply until a later native end while `prompt` is
  admitted. No gap permits inferring a turn end. Outside them, terminal status and prompt admission
  change on the same record.
- **Folds scope to the root session.** A derived child session's records
  (own `sessionId`, a node in `graph()`) never satisfy the folds or
  `awaitTurnEnd`. On codex the child's `turn/completed` was observed
  arriving before the root's ([env] 0.149.0), and the child's usage total
  would otherwise overwrite the root's under `agentPath []`. Scope a
  fold to a child by passing its `sessionId` (`usageOf(records, sessionId)`).
  `usage()` reads a derived child's records for one thing only: its
  `withChildren` adds each child session's total, once
  ([attribution](attribution.md#usage-one-constraint)), so its `seq` covers
  those records too. `session_linked` carries native lineage on its source
  frame; `graphOf(records)` gives the live and replay graph, and `usageOf`
  derives it by default. SessionView uses the same child totals. Old logs
  without lineage do not guess children
  ([graph and checkpoints](session-graph-and-cursor.md#the-graph-is-in-the-records)).
- **Tool input distinguishes fragments from complete arguments.**
  `tool_call_started.input` is what the opening frame said, and stays so;
  it may be absent while the runtime is still writing the arguments.
  `tool_call_input_delta.delta` appends the native fragment verbatim. OAR
  never parses partial JSON. `tool_call_input.input` replaces the whole
  input, even when it differs from the accumulated fragments. The session
  view applies both within the call's session/agent lane: a delta sets
  `inputPartial: true`, and a complete input removes that flag. An interrupted
  tool can retain partial input; late input updates it without reopening it.
  Hosts can render the raw preview and wait for complete input before
  parsing it or passing it to `classifyTool`.

  Claude starts at the native `tool_use` block opening, appends
  `input_json_delta.partial_json`, then replaces with the completed block's
  input. Without a partial opening it keeps one `tool_call_started` carrying
  the complete input. ACP still emits only whole `tool_call_input` snapshots
  when `rawInput` changes for a call that has not ended. An unchanged repeat
  adds none; on the frame that ends an ACP call the input comes before
  `tool_call_ended`. ACP input strings are preserved verbatim; objects and
  arrays are serialized as complete JSON, including a field named `text`.
  Inputs are not shortened to the output preview's 10,000-character limit,
  though `retainedBytes` can still elide old frame payloads
  ([bounding retained records](#bounding-retained-records)).

  `classifyTool(runtimeId, tool, input)` from `@botiverse/oar/observe` reads
  this input for friendly activity, using recorded native names and fields;
  unknown names stay `other`. The
  [tool audit](../../experiments/tool-activity-audit/README.md#follow-up-decisions-and-input-fix)
  covers Qwen, Qoder, CodeBuddy, Antigravity, DSH, Grok's `search_replace` /
  `use_tool`, Kimi's `Edit` and Codex's `collabAgentToolCall`;
  [read and search mappings](../../experiments/tool-activity-audit/files.md)
  cover the recorded Grok, Kimi, Qwen, Qoder, CodeBuddy, Antigravity and DSH
  file tools. A Qwen `tool_call` is `mcp` only when its complete input names
  an `mcp__` target; the dispatcher alone proves no category. A Codex
  collaboration operation is `subagent`, and its completion does not mean the
  child task has finished; its input holds the native `tool` and `prompt`
  fields when present (null included), with no recipient arguments inferred
  from child ids. For `search`, `detail` prefers a nonempty `pattern`, then
  `query`, over the path, which is scope and the fallback when no query is
  reported. Other categories keep their detail order; a shell command that
  reads or searches is still `run_command`.
- **Tool outcomes are the runtime's.** `tool_call_ended.result` (`"ok"` |
  `"failed"`) is present only when the runtime explicitly reports the
  outcome; oar never infers it from output, exit codes, or timing.
  The session view marks a root turn's unresolved tools `ended` when that
  turn ends or its process exits, without result content or a tool end time.
  This is an unknown result in the view, not a synthesized `tool_call_ended`
  event. Later native tool results still replace it; child tools and
  background tasks retain their own lifecycles.
  `exitCode` follows the same rule for the process status of a command the
  runtime ran: present only when the runtime reported one (codex, grok,
  kimi KAP, antigravity, cursor, pi, morph), `null` when it reported an exit
  without a number (a signal), absent otherwise (claude, factory, cybion,
  pi-durable, whose 1.5 conversation views carry no exit code, and a tool that
  runs no command). pi reports a signal as 128 plus its number, never `null`.
- **Applied file changes come from the runtime.** `tool_call_ended.fileChanges`
  lists paths and their native change kinds (`added`, `modified`, `deleted`
  or `unknown`). A move can include its destination in `moveTo`. OAR leaves
  the field absent when the runtime has no applied change list. It never
  derives changes from tool input, output text or a filesystem comparison.
- **A tool result is its parts.** `tool_call_ended.content` is the result
  as the runtime reported it, in its order: `{type: "text", text}`,
  `{type: "image", mediaType, data}` (base64, normalized from Anthropic
  `source` blocks and MCP / pi / ACP `{data, mimeType}` blocks alike), and
  `{type: "other", value}` for a block or a result OAR does not recognize,
  kept whole. A plain string result is one text part; `content` is absent
  when the runtime reported no result. The frame's `native` keeps the
  original. `toolResultText(content)` (`@botiverse/oar/observe`) joins the
  text parts for a host that shows only text and returns `undefined` when there are none. Streamed output while a call
  runs stays in `tool_call_progress`: `output` replaces the preview and
  `outputDelta` appends a chunk. Records written before 0.14.0
  carry `output` instead; `eventsOf` and the session view read it as
  `content` (`observe/legacy.ts`), so a persisted log keeps replaying.
  Per-runtime sources, and the cut the ACP adapters apply to long text
  parts, are in [runtime-matrix.md](runtime-matrix.md#tool-outcomes).

### Records are shared, read-only snapshots

`rawEvents` observers and `records()` receive the retained record objects
themselves, not per-consumer copies; their nested `native`, `events`, tool
content and other payloads are shared too. Treat every delivered record as
read-only and copy any structure before changing it. Mutating a record in one
synchronous observer changes what later observers and later `records()` or
cursor replay see, and can corrupt retained evidence. OAR isolates
adapter-owned wire state from observer mutation, not consumers from each
other. A host that needs a private mutable copy clones it first.

## Record contracts

```ts
type RecordKind = "frame" | "request" | "response";
// Derivable from field shape (kimi-cli's wire tells them apart by the id),
// but a TS discriminated union needs an explicit discriminant: the one
// deliberate convenience field.

type RawEvent = Frame | RequestRecord | ResponseRecord;  // one record of the stream

interface RecordEnvelope {
  sessionId: string;            // runtime-native; a derived child session carries its own
  agentPath: readonly string[]; // attribution + sub-agent lineage; [] = root
  spanId?: string;              // runtime-native turn id, optional; oar never generates it
  seq: number;                  // total order per stream, cursor anchor; record identity rests on seq alone
  receivedAt: number;           // Unix epoch ms at adapter ingress; best-effort, outside the determinism guarantee
}

interface Frame extends RecordEnvelope {
  kind: "frame";                // runtime verbatim; oar never synthesizes
  body: FrameBody;
}

interface FrameBody {
  responseTo?: string;          // native identifier or per-invocation callback correlation; see below
  type: string;                 // runtime-native discriminator (claude type[/subtype], codex method, pi event type, ACP sessionUpdate)
  native: unknown;              // as sent, except credential-field values redacted before recording
  events: readonly RuntimeEventBody[];  // what oar read out of the frame, in frame order; [] when oar read nothing
  elided?: true;                // retainedBytes removed native (now null) and tool input/output; see Bounding retained records
}
// RuntimeEventBody:
//   mcp_server_startup {server, status: "pending" | "ready" | "failed" | "cancelled"} |
//   user_message {input, inputId?, nativeMessageId?, turnId?, evidence} (conversation.md) |
//   turn_active {inputId?} | input_queued {inputId} |
//   input_handled {requestId, inputId?} |
//   input_dropped {requestId?, inputId?, reason: "turn_interrupted"} |
//   input_dropped {requestId?, inputId?, reason: "runtime_refused", failure?: FailureClass, message?: string} (at least one ID; conversation.md) |
//   session_linked {parent, child, via: "tool_call"} |
//   text_delta {text, messageId?, phase?} | reasoning {content, messageId?} |
//   tool_call_started {callId, tool, input?, server?, toolName?} |
//   tool_call_input {callId, input} |
//   tool_call_input_delta {callId, delta} |
//   tool_call_progress {callId, output?, outputDelta?} |
//   tool_call_ended {callId, content?: ToolOutputPart[], result?: "ok" | "failed", exitCode?: number | null, fileChanges?: FileChange[]} |
//   turn_ended {outcome, inputId?, inputIds?, forkAnchor?} | usage {usage: {context?, tokens?: {input, output, reasoning?, cacheRead?, cacheWrite?}, total?: <same>, cacheWriteByTtl?: {"5m"?: number, "1h"?: number}}} | model {model} | tools {tools: readonly string[]} |
//   goal_changed {goal: GoalSnapshot | null} |
//   effort {effort: string | null} | service_tier {serviceTier} | app_request_cancelled {requestId} |
//   compaction_started {compactionId?, trigger?} |
//   compaction_ended {outcome: completed | aborted | failed, compactionId?, requestId?, trigger?, reason?, tokensBefore?, tokensAfter?} |
//   retry {attempt, maxAttempts?, delayMs?, reason?} |
//   task_started {taskId, taskType, nativeType?, subagentType?, description?, toolCallId?, childSessionId?, childAgentPath?, model?, background?, ambient?} |
//   task_updated {taskId, status?, background?, description?, error?, childAgentPath?} |   // status: pending | running | paused | completed | failed | stopped
//   task_ended {taskId, status: completed | failed | stopped, summary?, output?, outputFile?}
// TurnOutcome: {kind: completed, structuredOutput?: unknown} | {kind: aborted} | FailedTurn, tagged by `failure`:
//   {kind: failed, failure: auth, reason, status?, credential?} |
//   {kind: failed, failure: quota, reason, status?, resetsAt?, rateLimitType?} |
//   {kind: failed, failure: <any other FailureClass>, reason, status?}
// structuredOutput is the native value, present only on completed turns
// when reported natively by the runtime (currently Claude, Grok, Qoder, and
// Qwen projections), never parsed from Codex text. OAR does
// not validate it. Missing differs from null. The same outcome is returned
// by promptAndWait/awaitTurnEnd and retained by status and the session view.
// `events` is a LIST because one frame can say several things (a claude
// assistant message with thinking + text + tool_use is one frame carrying
// three events) and one frame must stay one record: splitting it would
// duplicate `native`, merging frames would lose the runtime's own framing.

interface RequestRecord extends RecordEnvelope {
  kind: "request";
  id: string;
  direction: "toRuntime" | "toApp";
  body: RequestBody;            // see the request union in contracts/records.ts
}

interface ResponseRecord extends RecordEnvelope {
  kind: "response";
  requestId: string;            // empty for a spontaneous exit
  body: ResponseBody;           // opened {placement} | accepted {native?, queued?: "adapter"} | rejected {code, reason, native?, failure?: FailureClass} | answered {native} | cleanup {result: completed {signalled?, foreign?} | failed {reason, signalled?, foreign?}} | released {reason, nativeTurnMayContinue:true, workStartedAfterCleanupMayContinue:true} | exited {code, reason?}
}
// accepted/rejected: control answers only "taken over or not" (rejected may include failure?: FailureClass).
// answered: reply to a toApp request (OAR's automatic grant or "decline"/inherit denial,
// or the host's Session.answerApproval / Session.answerQuestion reply): an outcome the runtime did not say.
// opened: actual placement, answering the host's open request.
// cleanup: completed {signalled?, foreign?} | failed {reason, signalled?, foreign?}, answering an abort fallback or dispose,
// or an abort of a session with endTurnProcessesOnAbort (signalled / foreign: see above; internal process cleanup diagnostics carry heldPipes and surface in exited.reason).
// released: OAR stopped controlling this session; native work may continue.
// exited: the process exit, an outcome the runtime can never say
// itself; answers the dispose request when oar caused it, stands alone
// (requestId "") when the runtime died on its own.
```

If a process exits before it can complete the open handshake, the error can
include a bounded stderr tail. Stream-json sessions can open before their
first native frame. In that case the early `exited.reason` carries the tail.
Session credentials and recognizable token shapes are redacted. If the retained
8 KiB starts inside a line, that fragment is omitted from the report.
[Native child regression](../../tests/claude/claude-startup-stderr.test.ts).


The control surface that produces these records (`Session.prompt / steer /
queue / withdraw / abort / stopTask / compact / configure / dispose`, `rawEvents(observer, cursor?)`, `records()`,
`graph()`, and the folds) is documented on the contract itself. A `prompt`
while a turn runs is rejected `busy`, never queued: a session has one
control plane and at most one active turn
([decision](../design/decisions.md#concurrent-control-planes-and-prompts-2026-09-03)).
`steer` and `withdraw` are optional: their presence is the capability
([which sessions have them](runtime-matrix.md#session-controls)), and
`steerOrQueue` and ordinary `deliver` queue where `steer` is absent.
Explicit `deliver(..., { when: "interrupt", maxWaitMs })` can instead
withdraw, abort and merge those inputs ([contract](conversation.md#interrupting-and-merging-held-inputs)). `queue` is on
every session; `capabilities.queue.durable` says whether held input
survives a restart. See [withdrawing held input](#withdrawing-held-input).
An adapter's `prompt / steer / queue / withdraw / stopTask / configure / abort` and optional
[goal controls](goals.md) return
both records they appended (`ControlResult`); the `Session` a consumer holds
returns them read (`ControlOutcome`): `kind` is `accepted` or `rejected`
(the two answers a toRuntime control can get), a rejection has its `code`
and `reason` at hand, `seq` is the request's position in the stream (what `awaitTurnEnd`
takes), and `request` / `response` are still the records themselves.
The optional [manual compaction](manual-compaction.md) control returns
`CompactionOutcome`: its response only admits or refuses, while its promise
observes native terminal evidence.

`FrameBody.responseTo` links native evidence to an OAR request through an
identifier OAR supplied to the runtime (RPC id, command UUID, etc.) or the
native callback supplied for that exact invocation, such as Pi SDK's
`preflightResult`. Correlation never comes from timing or order. It is neither
a second control response nor proof of successful execution. Grok/OpenCode
compact RPC answers and Qoder compact command terminals carry it; their
compact requests have `settledBy: "native_response"`, so status and the input
gate stay occupied until that correlated frame
([manual state](manual-compaction.md#ownership-records-and-state)).

`dispose()` returns void: its request and response are read from the stream.
Isolated process adapters stop owned work and record `exited`. Shared adapters
attempt native cleanup for only this session, then record `released`; the last
owner instead stops the process and records `exited`. A Session borrowing
a host-owned durable Harness detaches its watch and answers `accepted`; it
does not abort work, delete history, close the Harness or fabricate an exit.
Call `abort()` first when stopping that durable work is intended. The turn helpers build on this:
`promptAndWait(session, input, { timeoutMs?, signal? })` prompts and waits
for the runtime's own turn end (aborting when a limit fires, and reporting
that as `interrupted` with the runtime's outcome), or returns the distinct
`handled` branch when native input handling is observed. Handling is not a
successful turn and never borrows an independent extension run's result.
`awaitIdle(session)` waits for remaining work; handling resolves it with null
only when no native run or accepted input remains.

A prompt's optional `carries: string[]` names earlier logical input ids sent
in that same prompt, scoped to its session and agent lineage. When an input
has no `inputId`, its queue request id identifies it within that same record
stream; this fallback never links across resumed streams. It is a host
control fact, not a native echo. An invalid claim produces a rejected prompt
without calling the runtime: validation precedes the request record
([which ids are valid](conversation.md#interrupting-and-merging-held-inputs)),
and the rejected claim is retained for audit but does not transfer input
ownership. Original queue and withdrawal records remain unchanged. The prompt's response settles every carried attempt, while the
original content and origin remain available to views. Queue acceptance and
dispatch render one input even when no `inputId` was supplied. Adapters copy
this field to the prompt request only; it is never added to model text or vendor
protocol fields. Older readers may ignore the additive field.

### Adapter-held queue records

Kimi (ACP fallback), Grok, OpenCode, Antigravity, CodeBuddy and Devin use the shared ACP driver; Kimi (KAP) uses its own adapter-held queue.
Pi SDK/RPC, Bottega, Claude, Qoder, Qwen, Cursor, Factory and `ephemeral: true` Codex (`>= 0.169.0`) use the same ownership records.
A queue accepted with
`queued: "adapter"` is still held by OAR. At
actual dispatch the adapter records a new prompt carrying the original
`inputId` (or the queue request id when absent), then that prompt's single
accepted/rejected response. The queue request never receives a second
response. Until dispatch or accepted withdrawal, status remains running with
`waiting_model`, including a gap with no active native turn; a new prompt
cannot overtake it. This is adapter ownership, not native `input_queued`
evidence. Persist the entire `StatusState` checkpoint to retain that ownership.

Hosts counting or grouping requests by kind must not count the queue and
this dispatch prompt as two user inputs: the prompt's `carries` points to the
already accepted logical input. Claude, Qoder and Qwen keep the original
native input UUID when writing this dispatch; the new request id is only an
OAR control identity.

A Cursor SDK send refusal records `input_dropped` on `cursor/send_rejected`,
associated with the dispatch request, before the rejection response and the
next dispatch. An unresolved send is not a refusal: its internal dispatch
request stays unanswered, and its accepted queue input retains occupancy
until the run arrives or the session is released. Late runs proceed normally;
only an explicit host abort or disposal requests cancellation. See the
[Cursor mapping](../runtimes/cursor.md#prompt-steering-queueing-and-abort).
A thrown stream-json write leaves the input held and withdrawable, without an
automatic retry or a fabricated native refusal.

Controls issued synchronously by a record observer can act before an adapter
resumes draining its held queue. Reentrant records are retained immediately;
the kernel finishes publishing the current record to every observer before
publishing those new records, so all observers still receive monotonically
ordered sequences.

## Bounding retained records

`SessionOptions.retainedBytes` and `SessionOptions.retainedRecords` bound what
the process keeps in `records()` and for cursor replay. Omitted, each keeps
everything; any value that is not a positive safe integer is refused at open
with `UnsupportedOptionError` naming `retainedBytes` or `retainedRecords`. Both
limits run only after every live `rawEvents` and `events` observer has received
the new records complete, so live delivery stays lossless and a host wanting
durable full history persists records as they arrive (`openVoyage` or its own
log). Pi Durable's raw view needs its initial `snapshot` frame and every later
delta, so a host rebuilding that view persists live records from seq 0
([Pi Durable](../runtimes/pi-durable.md#records-snapshots-and-limits)).

- **`retainedBytes` (payload elision)**: counts the UTF-8 bytes of each retained
  frame's `native` and tool payloads. Past the limit, the oldest retained frames
  lose `native` (now `null`) and their events' tool input and output, and carry
  `elided: true`. Events read from them, and the session view's tool parts built
  from them, carry `elided: true` too. Requests, responses, and a single newest
  frame above the byte limit are never elided. Without `retainedRecords`, every
  record shell and text delta stay in `records()`.
- **`retainedRecords` (front eviction)**: caps how many records remain in
  `records()`. Past the cap, the oldest records are dropped from the front in
  amortized O(1). If post-terminal records (such as `cleanup`, a post-exit
  `dispose`, or late frames after `released`) would push the latest root
  `exited` or `released` response past the window, that terminal response is
  retained at `records()[0]` (within the cap when `retainedRecords >= 2`, or
  beside the newest record when `retainedRecords === 1`). When combined with
  `retainedBytes`, evicted frames release their payload byte accounting first so
  frames remaining inside the window stay whole whenever their own payloads fit
  `retainedBytes`.
- **Projections and controls survive eviction**: `SessionKernel` folds
  `placement`, `status()`, `model()`, `effort()`, `serviceTier()`, `tools()`, `usage()`
  (including child session totals that arrived before `session_linked`),
  `contextUsage()`, `graph()`, and unsettled or withdrawn `carries` ownership
  incrementally on every record before retention runs. Their answers and `seq`
  match an unbounded stream over any number of turns, and `awaitIdle` and
  `deliver(..., { when: "interrupt" })` continue from that live state.
  `createStatusFold` likewise preserves its checkpoint across front-trimmed
  `records()` views rather than restarting from `initialStatus`.
- **Waiting for a queued input**. On reconnect, `awaitTurnEnd(session, afterSeq,
  inputId)` uses the root agent's queue state at the start of the retained
  window. If `input_queued` was evicted, an intervening turn's end still
  belongs to that other turn, even when the matching `turn_active` is already
  in the window. Child sessions and nested agents may reuse the same input ID.
  The kernel keeps up to 256 recent root request identities and 256 queued
  input identities separately, without storing their input text in this
  checkpoint. An unscoped wait still takes the next root end. For older
  evidence or an evicted outcome, use `turnEndAfter` on the host's full log.
- **Cursor replay across trimmed logs**: a cursor replay across elided frames
  receives them marked `elided: true`. When `retainedRecords` has dropped
  records after `cursor.afterSeq`, `rawEvents(observer, cursor)` replays the
  retained records with `seq > cursor.afterSeq` and continues live. Check
  **each raw record** against the next expected sequence number, starting
  at `cursor.afterSeq + 1`. A pinned terminal response can precede a gap.
  `events(observer, { cursor })` projects the same records into zero or more
  events per record, so event sequence numbers alone cannot establish a gap.

[Why payload elision and bounded record counts](../design/decisions.md#bounded-record-count-and-incremental-projections-2026-12-21).

## Withdrawing held input

`Session.withdraw(inputId)` takes back an input a `queue` request left in
OAR's own held queue, before it is sent. It is its own operation targeting
earlier input ([input cancellation](../runtimes/input-cancellation.md#consequences-for-oar-and-rao)):
a `toRuntime` request `withdraw {inputId}` recorded through the kernel's
control path, so a disposed or exited session refuses it like any control.
Its answer is one of two:

- `accepted`: the held entry was removed before it was sent, and the caller
  owns the input again. `events()` reads it as `input_withdrawn {requestId,
  inputId}`.
- `rejected` `not_queued`: no held input with this `inputId` is waiting. It
  was already sent to the runtime, never queued in this session, or already
  withdrawn; the stream before the withdraw says which.

The adapter decides and removes in one synchronous step, and its drain takes
an entry off the same queue in one step before sending it, so a withdraw
racing the drain either removes the entry first or finds it gone: an input
is never both sent and withdrawn. The queue request and its `accepted`
response stay in the stream as they were; the withdrawal is a fact of its
own. A withdrawn input can be queued again under the same `inputId` (edit)
or sent with `deliver` (send now): a new attempt, read by the ordinary
rules ([conversation](conversation.md#withdrawing-held-input)).

`withdraw` exists where OAR holds the queue: claude, qoder, qwen, pi, bottega,
cursor, factory, `ephemeral: true` codex (`>= 0.169.0`), kimi (KAP and ACP
fallback), grok, antigravity, codebuddy, devin, opencode, and community adapters
cybion, morph, dim, bub, minimax-code, fx, vibe and oi. pi-durable's queue is native, and its `withdraw`
aborts the input's native submission before it runs (`submission.abort()`).
dsh's queue is native too, and its `withdraw` is the native `inbox.remove`, answered
from native state. muse's queue is native (`turn/start` with `ifBusy: "queue"`),
and its `withdraw` sends `turn/unqueue` for queued turn IDs tracked by this open
session. Persistent codex threads hold their queue natively (`thread/queue/add`),
and `thread/queue/delete` is experimental and not live-verified, so only
persistent codex threads omit `withdraw` (`ephemeral: true` codex sessions hold
their queue in the adapter and expose `withdraw`).

```
seq=30  ◆ request   root  id=rq-14  queue "and then this" inputId=in-7
seq=31  ◇ response  root  →rq-14    accepted
        ↳ held by the adapter: a turn is still running
seq=32  ◆ request   root  id=rq-15  withdraw inputId=in-7
seq=33  ◇ response  root  →rq-15    accepted
        ↳ removed before the drain reached it; rq-14 and its answer stand
seq=34  ✓ frame     root            result      → turn_ended completed
        ↳ nothing is drained: no turn follows for in-7
```

## The Event layer: the consumer face, a projection over the stream

Most consumers want the facts, not records. `Session.events()` delivers
them as flat `Event`s and is the surface to start with; `rawEvents()` and
`records()` are the stream itself, for when the native frame matters.

```ts
type Event = EventBody & RecordEnvelope & { elided?: true };  // one attributed fact; elided: its frame was trimmed
type EventBody = RuntimeEventBody | ControlEventBody;
// ControlEventBody, read off request/response records so the consumer
// never handles record kinds:
//   turn_started {requestId, input}                    ← a prompt request
//   input_withdrawn {requestId, inputId}               ← an accepted withdraw response
//   control_rejected {requestId, action, code, reason} ← a rejected response
//   app_request {requestId, type}                      ← a toApp request
//   app_answered {requestId}                           ← an answered response
//   released {reason, nativeTurnMayContinue:true, workStartedAfterCleanupMayContinue:true} ← a released response
//   exited {code, reason?}                             ← an exited response
```

Which runtimes say which kinds (runtime pages hold the evidence):

- `mcp_server_startup { server, status }`: a named MCP server's startup status
  in this session (`pending`, `ready`, `failed` or `cancelled`), emitted by
  Codex (`>= 0.169.0`) from `mcpServer/startupStatus/updated` (`starting` maps
  to `pending`), folded by `mcpStartupOf(records, sessionId)`
  ([MCP startup](runtime-matrix.md#mcp-startup-before-the-first-input)).

- `session_linked`: Codex collaboration items, ACP native lineage,
  OpenCode v2 child attribution, DSH's `subagent/catalog` and Muse's `subagent`
  items / `subagentOrigin.childSessionId`. The source frame carries both endpoints;
  `graphOf` deduplicates repeated edges without changing the records.

- `turn_active`: codex `turn/started`, dsh's native inbox claim or empty
  `turn/start`, Pi `agent_start` and per-input
  `started` admission receipts (SDK `preflightResult`, RPC prompt response), Pi Durable's
  adopted conversation activity, bottega `turn_started` (naming `inputId`),
  muse at open when `session.activeTurnId` is non-empty and on MSP
  `turn/started` (carrying `inputId` on root turns when correlated via
  `commandId` or `turnId`), qwen's root `system/init` for its sole
  submitted input, claude `system/init` when the root starts a turn on
  its own, grok's `_x.ai/queue/changed` `runningPromptId` (with the
  input id for a prompt OAR named, without it for Grok's own turn), and
  factory's turn of its own for a steer that missed the turn (with that
  input id) or non-idle working state while OAR prompted nothing
  ([per runtime](runtime-matrix.md#native-active-turns)). An optional
  `inputId` means the runtime started its turn for that input; absent means
  unknown. Claude and Qoder map `command_lifecycle started` for prompt-like
  writes (including queue drains) to `turn_active { inputId: command_uuid }`.
  Kimi KAP emits `turn_active` from WebSocket `turn.started`.
  A prompted turn can have both `turn_started` (the request) and
  `turn_active` (the native start).
- `input_queued { inputId }`: the runtime holds this input and has not started
  its turn. Claude and Qoder report it, from `command_lifecycle queued` for an
  input OAR wrote as a prompt or queue, never a steer; Grok from an OAR
  prompt listed in `_x.ai/queue/changed` entries; Muse when `queue()` receives
  `turn/start` `disposition: "queued"`; and DSH when a `prompt` lands behind
  existing `next-turn` inbox entries on `agent/inbox/spliced`. This fact gates
  attribution: until the matching `turn_active { inputId }`, other root
  activity and its end belong to separate spontaneous turns. No queued fact
  means existing request-based behavior. `completed` never ends a turn.
  Claude and Qoder map it (or a replayed user message) to a refused input only
  when neither `queued` nor `started` has arrived since that registered write.
  `promptAndWait` sends the caller's inputId or a generated UUID and waits for
  that span; `awaitTurnEnd` and `turnEndAfter` opt in with an inputId and still
  return the first root end without one. Native exits always settle waits.
- `input_handled { requestId, inputId? }`: native handling of one delivery
  attempt outside the normal prompt path. It is separate from delivery
  acceptance, model consumption and turn completion. Pi SDK/RPC report it
  from native prompt and steer dispositions; [details](#native-input-disposition).
- `input_dropped`: native evidence that the input was interrupted before
  delivery, or refused. `inputId` is optional when `requestId` identifies the
  attempt; at least one identifier is required. Only `reason: "runtime_refused"` permits optional
  `failure` and `message`. Input-scoped waits use them for the failed outcome;
  absent fields yield `unknown` / `runtime refused the input`. An interruption
  yields `aborted`. See [dropped input](conversation.md#dropped-input).
  `never_sent` is instead a derived drop reason assigned by the shared
  observation fold at `exited`, `released`, or an accepted dispose response; it adds no runtime event.
- `text_delta`, `reasoning`, `tool_call_started`, `tool_call_ended`,
  `turn_ended`, `usage`, `model`: every shipped adapter, except that
  antigravity sent no reasoning and no usage in any probe ([env]
  agy_acp_server 1.2.1), and its CLI 1.5.0 local controls showed no usage
  either ([antigravity](../runtimes/antigravity.md#observation-children-and-history)).
- `tool_call_progress`: partial output of a running tool. `output` is the
  whole current preview, replacing earlier output; `outputDelta` appends a
  chunk. An empty `output` clears the preview; an absent field changes
  nothing. If both fields are present, replace first, then append. Pi
  `tool_execution_update` uses `output` (the whole partial result as JSON),
  as do non-terminal ACP updates for known calls carrying `rawOutput` and
  Pi Durable's reconstructed, bounded output window. Kimi KAP projects
  `item.delta` (`field: "output"`) into `outputDelta` and `item.updated`
  (`set.output`) into `output`. ACP `content` is not
  progress output: Kimi ACP fallback streams arguments there while `in_progress`. Codex `item/commandExecution/outputDelta` and Muse `item/delta` (`field: "output"` on an open `toolCall` item) use
  `outputDelta`, with `callId` equal to the item or call id. Records retain each
  native chunk, never an ever-growing cumulative string. `SessionView`
  applies these operations within the call's session/agent lane, accepts
  late progress without reopening an ended call, and removes the preview
  when `tool_call_ended` supplies the result. Claude streams none. Cursor's
  independent `shell-output-delta` has no tool call id, so stays native
  ([boundary and probe](../runtimes/cursor.md)).
- `tool_call_input`: arguments reported after the call started. ACP (grok,
  kimi ACP fallback, opencode, antigravity) a `tool_call_update` for a call that has not
  ended, carrying a `rawInput` that differs from the input last read for
  it: opencode's arguments (the opening frame has `{cwd}` or `{}`), kimi ACP's
  full `rawInput` after its streamed `content` chunks, grok's update adding
  `is_background` and `variant` to `{command, description}`. Kimi KAP emits it
  on `item.updated` `set.input`, Factory emits it on `tool_call` updates for
  already-started `callId`s, and Claude's
  completed `assistant.tool_use` emits it if the partial stream already
  started that call. In every case it holds a complete replacement.
- `tool_call_input_delta`: append-only argument text: Claude's
  `input_json_delta.partial_json`, attributed by block index to its tool-use
  id within the agent's current message, Kimi KAP's `item.delta`
  (`field: "input_text"`), and DSH's `tool-call-delta`
  `argumentsDelta` chunks. Each record keeps only its fragment,
  not an ever-growing input. It may be incomplete JSON; it is separate from
  both complete `tool_call_input` and tool output `tool_call_progress`.
  Codex 0.162.0 exposes no corresponding native argument notification.
- `turn_ended.forkAnchor?`: on a root turn of a runtime that takes
  `SessionOptions.fork` with `fork.through`, the opaque native anchor
  `fork.through` takes to copy the conversation through this turn: claude, the
  `uuid` of the turn's last root assistant message (absent when it had none,
  when that message holds a `tool_use` or a root `tool_result` follows it, as on
  an `outputSchema` turn ending on its `StructuredOutput` call or an
  `error_max_turns` stop, and on an aborted turn); codex, the turn id (on
  completed, failed and aborted root turns); muse, the completed root turn's
  `turnId` (passed as `cutPoint.lastTurnId`; absent on failed or aborted turns).
  OpenCode v2 supports whole-session `fork` without `through` and emits no
  `forkAnchor`. Absent on other runtimes, child turns and older records
  ([forking a session](runtime-matrix.md#forking-a-session)).
- `turn_ended.inputId?` and `inputIds?`: the shared stream-json fold copies native
  `result.user_message_uuid` and `user_message_uuids` respectively, each only
  when reported. OAR neither derives one from the other nor adds identities
  to native spontaneous turns. `inputIds` lists, in native order, every input
  the turn covered; hosts marking inputs complete use it when present, not
  just `inputId`. Claude 2.1.316 combined two queued messages into one reply
  with the latter UUID in `inputId` and both in `inputIds`; an earlier
  prompt-plus-steer recording names the original prompt in the singular
  field, so there is no universal first/last rule to infer. Qwen 0.26.5 and
  Qoder 1.1.81 report neither field in the
  [native control](../../experiments/manual-compaction/stream-json-result-fields.json);
  their result `uuid` is not an input identity and is not substituted. These
  native identities are separate from OAR's interrupt merging, which creates
  a new prompt with a new input id whose `carries` and the delivery result's
  `mergedInputIds` retain the originals (Claude normally steers an interrupt
  instead). See
  [the native controls](../../experiments/manual-compaction-2026-11-02.md#input-identities).
- `compaction_started`: pi `compaction_start` (`trigger` is pi's reason:
  manual | threshold | overflow); codex `item/started` for a
  `contextCompaction` item (no trigger); cursor SDK 1.2.0 `run.stream()`
  summary status `running` (no trigger); Claude and Qoder `system/status compacting`
  (no trigger); OpenCode v2 `opencode/compaction.status: started`, with native
  reason and `messageId` as `compactionId`; DSH `compaction/start`, with its
  native `compactionId` (no trigger); Kimi KAP `agent.compacting: true` with a new
  `compacting_started_at` (no `compactionId`: Kimi has none before the end; the
  trigger is `manual` during OAR's own compact control, else `auto`), or,
  when that state was never sent, the compaction item (`item_id` as
  `compactionId`) or `compaction.cancelled` notice that ends it; Muse
  `item/started` (`kind: "compaction"`, keeping `itemId` as `compactionId` and
  optional `trigger`); Devin `_cognition.ai/compaction` (`status: "started"`);
  and community Morph `context_compaction_start`. Claude can repeat the status during a slow
  summary. Those updates are one start for that agent.
- `compaction_ended`: pi `compaction_end` (`aborted` → aborted, an
  `errorMessage` → failed with that reason, else completed; `trigger` as
  above); claude `system/compact_boundary` → completed with `trigger` from
  `compact_metadata.trigger` (manual | auto), or Claude's explicit
  `system/status.compact_result: "failed"` with its native reason when
  present ([2.1.326 controls](../../experiments/claude-compaction-start/README.md)); codex
  `item/completed` for the `contextCompaction` item → completed, while the
  deprecated `thread/compacted` notification closes an open compaction only
  when the item did not already (the projection dedupes, so codex never ends
  a compaction twice) [env 0.154.0 schema]; cursor SDK 1.2.0 summary status
  `completed` or `error` gives completed or failed, without trigger/reason.
  Cursor's fallback flag stays native; an aborted run without a terminal
  summary creates no compaction end. Qoder's manual `compact_boundary`
  supplies completed. OpenCode v2 metadata supplies completed/failed and an
  explicit `error.type` of `aborted` or `compaction.interrupted` supplies
  aborted, retaining `messageId` as
  `compactionId` and the native reason as trigger. Grok's dedicated compact
  RPC object response supplies completed; only structured `compact_failed` /
  `compact_cancelled` errors supply failed/aborted. Other RPC errors are
  refusals and null answers remain unconfirmed, without a compaction end.
  Proven Grok ends carry the OAR `requestId` they explicitly answer and no
  trigger; its `auto_compact_completed` notification alone supplies neither
  ownership nor a trigger. DSH `compaction/end` supplies failed with its
  native `error` as reason, else completed, keeping its `compactionId`.
  Factory's `session_compacted` supplies completed without a request id
  or trigger. Its correlated RPC answer settles manual compaction. Factory has
  no projected start. Kimi KAP `item.ended` (`type: "system"`,
  `kind: "compaction"`) supplies completed/aborted/failed with `compactionId`,
  `trigger` (`manual` or `auto`), and `item.error.message` as `reason` when
  present, while `compaction.cancelled` without a preceding failed compaction
  item supplies aborted with `trigger` and no `compactionId`. Muse `item/completed`
  (`kind: "compaction"`) maps `status: "completed"` to completed, `"cancelled"`
  to aborted, else failed, keeping `itemId` as `compactionId` and optional
  `trigger` and `reason`. Devin `_cognition.ai/compaction` maps
  `status: "completed"` to completed and `"failed"` to failed. Community Morph maps
  `context_compaction_done` to completed and `context_compaction_failed` to
  failed. `tokensBefore` and `tokensAfter` are the size of the whole context
  around the compaction, by the runtime's own measure or estimate. OAR never
  computes them, and they are not comparable across runtimes. Kimi KAP
  (`tokens_before`, `tokens_after`) and Muse (`tokensBefore`, `tokensAfter`)
  report both; Claude and Qoder (`compact_metadata.pre_tokens`) and pi
  (`result.tokensBefore`) only the first. Their second native number counts the
  kept messages alone, without the system prompt and tools, so it stays in
  `native`: `Session.contextUsage()` has the new size after the next model call.
  Grok puts its sizes on a separate notification, not on the RPC answer that
  ends the compaction. An
  ended compaction starts no work: `statusOf` keeps an idle agent idle, and
  only moves an already-running ordinary agent to `waiting_model`. Which
  `compactionId`, `responseTo` or `requestId` can settle a manual operation
  is in [manual state](manual-compaction.md#ownership-records-and-state).
  Qwen 0.26.5 stream-json emits neither compaction event: manual compression
  status arrives in the same assistant text frames as model output (so as
  `text_delta`, which OAR cannot tell apart and keeps without inference), and
  automatic compression has no structured frame. A user `compress.toml` can
  override `/compress`, so even a command sent by OAR would not prove
  compression occurred
  ([native controls](../../experiments/qwen-compaction-attribution/README.md)).
- A `retry` event reports a native decision to try again. OpenCode 2.0.15
  and later supply the attempt number and scheduled time in
  `opencode/retry` metadata. See the
  [native control](../../experiments/opencode-retry-status/README.md).
  Pi and Pi Durable report `auto_retry_start`, and Pi also reports
  `summarization_retry_scheduled`. Codex reports an error with
  `willRetry: true`, which OAR counts within the turn. Factory reports
  `llm_retry` with its native attempt and reason, Kimi KAP projects
  `turn.updated` `retry` frames, and Muse projects `turn/retryScheduled` and
  `turn/modelRetryScheduled` (`attempt`, optional `maxAttempts`,
  `retryDelayMs`/`delayMs` as `delayMs`, and `reason`). The community Morph
  adapter reads its own retry notice.
- `task_started.model?: string` is the resolved child model on the native
  start frame (Codex or Grok). This is a creation-time observation. Later
  child-scoped `model` events update the host's selection. Both replay and
  live delivery preserve the parent's envelope on the task start and the
  child's envelope on its model reports. See [child model attribution](attribution.md#associating-a-task-with-its-child-model).

- `task_started` / `task_updated` / `task_ended`: work the runtime tracks
  beside the turn that started it. claude `system/task_started`,
  `task_updated` (its `patch`) and `task_notification` [env 2.1.284]:
  commands (`local_bash` → shell), subagents and teammates (`local_agent`,
  `remote_agent`, `in_process_teammate` → agent), workflow runs
  (`local_workflow` → workflow), and MCP calls moved to the background
  (`mcp_task` → tool), with
  `tool_use_id` as `toolCallId`, `subagent_type` as `subagentType` (keeping
  `nativeType` as `task_type`), `is_backgrounded` as `background` and
  `killed` read as `stopped`; `background_tasks_changed` repeats the live
  set and maps to nothing (a change of `ambient` alone shows only there).
  For a Claude agent task spawned by an `Agent` or `Task` call, `task_started`
  populates `childAgentPath` (`[...agentPath, toolCallId]`) and caches it per
  `taskId` so in-session `SendMessage` wakes carry the original
  `childAgentPath` while keeping `toolCallId` as the wake call. After a
  `--resume`, a `SendMessage` `task_started` omits `childAgentPath` until the
  first attributed child `assistant` or `user` frame carrying `agent_id`,
  which prepends `task_updated` (`childAgentPath`) before its own events.
  Same-session hosts join child frames to a task via `task.childAgentPath`
  (falling back to `[...task.agentPath, task.toolCallId ?? task.taskId]` when
  absent) without inspecting `native.agent_id`.
  For any Claude task type, `task_progress` emits a `task_updated` only when
  its description changes. Nested `workflow_progress` remains native; its
  agent/phase summaries are not child events, and task `total_tokens` is not
  spend. `TaskType` is shell | agent | tool | workflow | other.
  codex `subAgentActivity` items on the parent thread [env 0.158.0]:
  started → `task_started` (the child thread is `taskId` and
  `childSessionId`, its `/root/name` path the description), completed →
  `task_ended` completed, interrupted → `task_ended` stopped. `interacted`
  emits no task event because MultiAgentV2 `send_message` (`QueueOnly`) and
  `followup_task` (`TriggerTurn`) share the exact same wire item; a previously
  ended child task reopens with `task_updated` (`status: "running"`) on the
  child thread's `turn/started` frame (retaining the parent `sessionId` in
  `tasksOf` / `reduceTaskState`). A codex command the model detached itself
  (`nohup … &`) leaves no task. Child `turn/completed`, including an
  interrupted turn, is not a parent task completion: that child can take
  another native follow-up. `stop_task` acceptance is not a task event
  ([control semantics](subagents.md#native-single-task-stop)).
  Qoder 1.1.83 maps `system/task_started` (`local_agent` → agent, with
  `subagent_type` as `subagentType` when present), changed
  progress descriptions, `task_updated.patch` (`killed` → stopped), and
  `task_notification`. Native duplicate endings stay distinct records;
  absent background and child-session fields stay absent.
  Grok 1.0.77 maps parent `_x.ai/session_notification` updates
  `subagent_spawned` and `subagent_finished`, with `subagent_id` as task ID,
  `subagent_type` as both `nativeType` and `subagentType`,
  and the explicitly reported `child_session_id` on starts. These events
  keep the parent's envelope; child usage is not counted again.
  Qwen 0.26.8 maps `system/task_started` and `task_notification` from
  their nested `data`; a reported `subagent_type` marks an agent and sets
  both `nativeType` and `subagentType`, otherwise
  the type is other. Child identity, background flags, and spend are not
  inferred from task notifications. Unknown native status values remain
  raw.
  OpenCode 2.3.0 maps `opencode/session/child_update` status reports on the
  parent's envelope, with the child session as task ID and `childSessionId`:
  created starts an agent task, running updates it, completed, failed and
  interrupted end it as completed, failed and stopped
  ([mapping](../runtimes/opencode.md#v2-session-behavior)).
  DSH maps `subagent/start` / `subagent/end` by native `runId`, and durable
  `job/registered` / `job/settled` by native `jobId` on the owning session.
  `bash` and `pwsh` jobs are shell tasks, including foreground commands;
  other producers retain their `nativeType`. No background flag is inferred.
  Native job `completed` / `failed` map directly and `killed` maps to stopped;
  unknown outcomes and copied history owned by another session stay raw.
  DSH exposes `stopTask(taskId)` for explicitly backgrounded shell jobs
  ([mapping and completion boundaries](../runtimes/dsh.md#root-completion-and-background-work)).
  Kimi KAP (`>= 2.7.2-botiverse.1`) projects `task` WebSocket frames to
  `task_started` (`subagent` → agent, `shell` → shell, else other, with
  `toolCallId`, `childAgentPath` when `child_agent_id` is present, and
  `background: detached`), `task_updated`, and `task_ended`
  (`summary: result_summary`, `killed` → stopped), and exposes `stopTask(taskId)`
  via WebSocket `task.stop`.
  Muse Code projects MSP `subagent` `item/started` (`taskType: "agent"`,
  `taskId` from `subagentId ?? childSessionId ?? itemId`, `description` from
  `role ?? agentPath`) and `item/completed` (`completed` -> completed,
  `cancelled` -> stopped, else failed), and exposes `stopTask(taskId)` over
  `subagent/stop`.
  Pi, bottega, cursor, factory and the ACP fallback/other ACP adapters report no task events. `tasksOf`
  folds them into one row per task, including endings inferred from runtime
  exit as described below.
- `effort`: the reasoning-effort level the runtime reports in effect, in its
  own spelling, or `null` when an authoritative runtime report explicitly
  clears or omits effort. codex: the `thread/start` / `thread/resume` reply's
  `reasoningEffort` and `thread/settings/updated` (explicit `null` in
  `thread/settings/updated` clears); factory: `reasoningEffort` in droid's open
  settings and `settings_updated` (explicit `null` in `settings_updated`
  clears); muse: `session/reasoningEffortChanged` (explicit `null` clears); Kimi KAP: `agent` frame `thinking` (explicit `null` clears a
  prior level); ACP (grok, kimi ACP fallback, devin; opencode and antigravity
  CLI 1.5.0 where the model has the option): the current value of the config
  option in ACP's `thought_level` category in a handshake answer or a
  `config_option_update`, or `null` when a non-empty `configOptions` snapshot
  contains no `thought_level` option (frames without `configOptions` emit no
  effort event); pi: `thinkingLevel` on `pi/session_opened` and pi's
  `thinking_level_changed`; pi-durable: `thinkingLevel` changes (dropping to
  absent clears); cursor: the reasoning parameter in the SDK's model selection
  at open and in each run's answer, which the SDK passes through unchecked
  (codex's case: OAR checks the level against the model's menu first); DSH:
  `reasoningEffort` in its request header and model configuration (explicit
  `null` clears a prior level); Bottega: `thinking` on `bottega/opened`;
  Cybion: `thread.effort` on `thread/opened`. claude emits `effort` when its
  open-time `get_settings` read-back runs (`effort` or `modelRequests` set) and
  reports a string `applied.effort`, and after `Session.configure` from redacted
  `get_settings.applied.effort` (a string, or `null` when the model takes none).
  A requested `SessionOptions.effort`
  is never an event of its own: what the runtime says back is, and silence
  never clears an earlier report.
- `service_tier`: the tier reported by the runtime, never the requested option
  echoed. Codex reads `serviceTier` from open replies and settings updates;
  native null means `default` (no special tier), a missing field means no
  event. Claude reads `fast_mode_state` from system/init or result frames:
  on maps to `fast`, off or cooldown to `default`. Its initialization
  readback confirms an open option privately, produces no event and is not
  recorded because it carries account details. The native turn frame
  retains the reason for a downgrade. Cursor emits no `service_tier` events
  because `@cursor/sdk` only echoes caller-supplied `ModelSelection.params`
  and exposes no independent server-side applied-tier report (`cursor/agent_opened`
  and `cursor/run_result` retain verbatim `model` + `params` in `native`).
  `Session.serviceTier()` and `SessionView.serviceTier` read
  the latest root report, with null before any. Child reports do not change
  the root's selection. The voyage header's optional `serviceTier` is the
  requested choice, kept separate from these reported facts.
- `tools`: the effective tool names the runtime reports for the agent that
  produced the frame, in its own spelling and order, never derived from
  `SessionOptions.disallowedTools` or any other requested option. The shared
  stream-json init fold reads `system/init.tools` for Claude, Qwen and Qoder
  (built-in and `mcp__<server>__<tool>` names) and emits a `tools` event when
  every entry is a non-empty string; a missing or malformed list emits none
  and leaves the previous report. DSH emits the names from a well-formed
  `request/header.header.tools[].name` list when it changes, and Pi SDK emits
  its active tools at open and when an extension changes them. `Session.tools()`
  and `SessionView.tools` fold only the root session's root agent
  (`agentPath: []`), with null before any report and null where a runtime
  reports none; an empty array means the runtime reported no tools, so null is
  unknown, not an empty tool set. Child-agent and derived-child-session reports
  do not change the root's list. The folded lists and `toolsOf` are copies;
  mutating a returned or source list does not change folded state.
- `app_request` / `app_answered`: any adapter that records `toApp` requests
  (claude, qwen and qoder `control_request`, codex server requests, Factory
  reverse RPCs such as `droid.request_permission`, muse
  `approval/request` and `userInput/request` / `userInput/requested`, Kimi KAP
  `interaction/*`, Morph task approvals, ACP permission and terminal requests, pi RPC
  `extension_ui_request`) and, for
  `app_answered`, any `answered` response recording OAR's automatic reply
  (permission grants, `"decline"` or `nativePermissions: "inherit"` denials,
  ACP terminal replies) or the host's `Session.answerApproval` /
  `Session.answerQuestion` reply; `type` is the runtime's method or subtype.
  `appRequestText(type, body)` reads the words of the ask off the recorded
  body (what a question asks, the tool or command an approval is for), and is
  undefined where OAR does not know where they are.
- A synchronous `app_request` observer can call `dispose()` before an
  automatic approval is sent. Stream JSON, Codex, Factory, Muse, Kimi KAP and Morph
  skip the decision once the session is disposing, released or exited.
  ACP settles the SDK request with a cancelled outcome if the owning session
  or shared route becomes unavailable during publication. Neither path
  records an `app_answered` for the skipped decision. Disposal cannot retract
  a command already sent to the runtime. A late HTTP result from Kimi KAP or
  Morph does not add an `app_answered` after disposal.
- An approval answered or declined through `SessionOptions.approvals: "host" | "decline"`
  ([host approvals](runtime-matrix.md#host-approvals)) uses the same pair: with
  `"decline"`, OAR records the `toApp` request and its immediate refusal as
  `answered` (or launches the runtime's non-interactive deny mode) and exposes
  no host control; with `"host"`, `Session.answerApproval(requestId, decision)`
  is present on the session, holds the open `toApp` approval without a deadline,
  and records the chosen native reply as `answered` (a rejected `answerApproval`
  call writes no record). `approvalOf(type, body)` (`@botiverse/oar/observe` and
  root) reads ACP `session/request_permission`, Factory `droid.request_permission`,
  Muse `approval/request`, Kimi KAP `interaction/approval`, Codex
  `item/*/requestApproval` and non-question Claude/Qwen/Qoder `can_use_tool`
  bodies into one `ApprovalPrompt` shape while
  keeping the runtime's native option IDs and kinds.
- A question answered by the host (`Session.answerQuestion`, present only with
  `SessionOptions.userQuestions: "host"`) is the same pair: the runtime's
  `toApp` request, then an `answered` response holding the native reply, with
  the answers to `secret` questions replaced by `[redacted]`. A refused answer
  writes no record. `userQuestionOf(type, body)` reads the native request into
  one shape. `appRequestKind(type, body)` needs the body to tell Claude's
  `AskUserQuestion` from its other `can_use_tool` requests. The tool name
  identifies a question even if the input is malformed. A prompt with an
  unreadable question or duplicate question ID yields `null`.
- For Codex `mcpServer/elicitation/request`, `appRequestKind(type, body)`
  identifies a [tool confirmation](../runtimes/codex.md#approvals) as an
  approval. Without the body or for other elicitations it returns `question`.
- [Codex](../runtimes/codex.md#mcp-elicitation) and
  [Claude](../runtimes/claude.md#mcp-elicitation) native sessions can hold
  MCP forms and URL requests for a registered handler. The `answered` record
  retains the action and omits submitted fields. The request and later tool
  output remain subject to the usual credential redaction rules.
- Both Muse `userInput/request` and `userInput/requested` classify as
  questions. Kimi KAP `interaction/approval` and `interaction/question`
  classify separately. The latter is observable even though Kimi dismisses
  it automatically. Check the session's answer controls before offering
  actions in a host UI.
- Codex, Factory and stream JSON each share a request ID space across
  questions and approvals. A new request with the same ID supersedes the old pending
  entry, including an answer submitted before the replacement but still
  waiting for dispatch. Session views keep the earlier request's body and
  outcome when the ID appears again in the same turn. In stream JSON,
  a cancellation applies to the latest request with that ID. The end
  of the root turn withdraws any remaining held questions, approvals and elicitations.
- `app_request_cancelled`: a pending `toApp` request was withdrawn and no
  longer waits on an answer: claude, qwen and qoder `control_cancel_request` (an
  interrupt cancels a pending question or approval), codex
  `serverRequest/resolved` for an unanswered host question, approval or elicitation (after a
  host answer codex sends the same notification and it produces no event; on an
  interrupted turn codex can send a question's resolution after
  `turn/completed`, following `turn_ended`), Factory `permission_resolved` for a
  pending approval, muse `approval/resolved` (when not
  decided by OAR's own command) and `userInput/settled`, Kimi KAP cancelled
  interactions, a Morph `task/canceled` report with an outstanding approval,
  or ACP request-signal cancellation (`$/cancel_request`).
  Pending `approvals: "host"` requests are also withdrawn with
  `app_request_cancelled` when their turn closes (claude/qwen/qoder, codex,
  Factory and Kimi KAP attach the cancellation to the closing `result` /
  `turn/completed` / `agent_turn_completed` or `droid.interrupt_session` reply /
  root `turn.ended` frame, dropping still-pending state without a synthetic frame if
  the process exits or disposes before a closing frame arrives), while ACP (`$/cancel_request` on turn close,
  accepted `abort()`, exit or `dispose()`) and Muse (`oar/approval_withdrawn` on
  `turn/completed`, exit or `dispose()`) emit explicit adapter withdrawal frames
  when no native cancellation message arrived first. Agent questions (`userQuestions: "host"`), by contrast,
  are never inferred closed merely from a turn ending unless the runtime or
  adapter explicitly withdraws them: a runtime may keep a question open across
  turns. SessionView drops a cancelled request from `pendingRequests` and marks
  its part `cancelled`; process exit or OAR's release empties `pendingRequests`
  too.

The rules that make this a projection and not a second source of truth:

- **Pure derivation.** `eventsOf(record)` (observe/events.ts) reads the
  events out of one record: each entry of a Frame's `events` stamped with
  the frame's envelope, a `turn_started` for a prompt request, an
  `app_request` for a toApp request, a `control_rejected` for a rejected
  response, an `input_withdrawn` for an accepted withdraw response, an
  `app_answered` for an answered response, `released` for OAR's release, and
  `exited` for the exit. `open`, `opened` and `cleanup` stay record-only. A
  response names only its `requestId`, so the reading takes the toRuntime
  requests seen before it (the internal `controlActionsOf(records)` reference builds them from a
  log). The session kernel associates the action or withdrawn input id
  with the response before publishing it. This lets `events()` start at the
  cursor and still identify a retained rejection or withdrawal after
  `retainedRecords` evicts its request. Evicted responses stay outside
  replay. For offline replay, persist the matching requests too. A saved
  response alone cannot identify the action or input.
- **Several events, one seq.** Events read from one frame share its `seq`,
  `agentPath`, `spanId` and `receivedAt`; `seq` is how a consumer gets back
  to the frame. A record oar read nothing from yields no event.
- **Lossy by design, never lossy in the stream.** An Event carries no
  `native` and no `type`. The Frame underneath keeps both.
- **Coalescing is a consumer option.** `text_delta` arrives at the
  granularity the runtime emits (claude, pi and codex: streamed pieces). `events(observer, { coalesceText })` merges
  consecutive text (or readable reasoning) of one agent into one event
  carrying the last piece's envelope (`{ maxHoldMs }` also flushes when the
  stream goes quiet that long). Off by default, so events stay synchronous
  and one-to-one with what was read.
- **Text names its message when the runtime does.** `text_delta.messageId`
  is the runtime's id of the assistant message the text is part of (codex:
  the `agentMessage` item id; claude: the API `message.id`; muse: the
  `agentMessage` `itemId`; bottega: `said` `id` when `who === "agent"`; DSH: the native
  `attemptId`; factory: `notification.messageId`; Kimi KAP: `item_id`; Cybion and Morph: their
  message ids), so two messages of one turn stay apart in coalescing and in
  the session view. pi, cursor and the non-KAP ACP runtimes name none, and older
  records lack it. Claude, Muse (`reasoning` `itemId`), DSH, Factory, Kimi KAP and Cybion also
  name streamed `reasoning` with `messageId`; coalescing keeps readable
  reasoning from different API messages separate.
- **Text phase is native metadata.** `text_delta.phase` is an optional string
  reported by the runtime, currently Codex's `agentMessage.phase` and Muse
  Code's `agentMessage` `item.messagePhase`. A delta
  carries the last phase reported for that same native thread/session, turn and item;
  a missing or null phase stays absent. OAR does not infer it from wording,
  message order or the last message in a turn. Coalescing, `SessionView` text
  parts (`ViewPart`), and `promptAndWait` (`PromptRun.textParts`) also keep
  different phases (including absent versus present) apart and retain the
  native `phase` field verbatim. A phase first reported or refined at
  completion does not relabel already delivered deltas; instead, Codex emits a
  zero-text `text_delta` (`text: ""`, `messageId`, `phase`) on the completion
  frame so consumers, `SessionView`, and `promptAndWait` (`PromptRun.textParts`)
  can attach the phase in place without duplicating text.
- **Completed text can be the only text.** Codex's `item/completed` emits one
  `text_delta` containing its nonempty `agentMessage.text` (or joined
  `text`/`outputText` parts from `agentMessage.content` when `text` is absent
  or empty) if no nonempty delta for that item was observed. If text already
  streamed, completion adds no duplicate text and does not guess a missing
  suffix. The completion frame retains its native body and is the source of
  this event.
- **MCP names do not replace tool categories.** `tool_call_started.server` and
  `toolName` are optional native names, currently from Codex's `mcpToolCall`
  item. `tool` remains `mcpToolCall`; `callId` and `input` retain their existing
  meaning. Missing names stay absent rather than being parsed out of ids.

## Tasks at runtime exit

`tasksOf(records, rootSessionId?)` ends every pending, running or paused
task when the root runtime process records an `exited` response. This
includes tasks of child sessions and subagents in the same stream. A child
exit does not end the stream's tasks; a turn ending while the runtime stays
alive does not end background work either. Already terminal tasks stay as
reported. The inferred `endedAt` is the exit record's `receivedAt`.

Release alone does not end a task: the shared process can still run it or
start more work. Only native task facts or an actual process exit change the
task projection. Even a completed cleanup is not evidence that future work
has stopped.

In isolated placement, background work does not outlive the owned process. A task the runtime started
(a dev server, a build, a claude Bash command run in the background) is a
process in the runtime's tree, so ending the runtime ends it: `dispose()`,
the abort fallback and host exit all do, since 0.36.1 also for processes
that left the runtime's process group. A host that stops idle sessions and
wants background work to keep running must not dispose an isolated session whose
tasks are still running; `tasksOf` says which are.

The inferred status is `stopped` if the root received a `dispose` request
before exit (including while idle), or this exit ends the running root turn
as `aborted` under the accepted-abort rule. Otherwise it is `failed`, with
`error: "runtime exited"` unless the task already has a native error. An
accepted abort from a turn that already ended does not stop tasks at a later
exit. No new task status or synthetic record is introduced.

A later native `task_ended` or status-bearing `task_updated` overrides the
inference normally. Reopening a task clears its ending. Only an error
inferred from exit is cleared when a native status or error arrives; native
errors remain facts, even if their text is also `runtime exited`.
Metadata-only updates retain the inferred status and error.

For incremental consumers, use `initialTaskState(rootSessionId?)` and
`reduceTaskState(state, record)`. Its `tasks` is the existing `TaskMap`;
`status` is the complete `StatusState` from `reduceStatus`, including
current-turn stop evidence and compaction correlation; `disposed`
remembers a root dispose even while idle, and `exitErrors` identifies
inferred errors. Persist the whole state, preserving its Map and Set, so a
checkpoint can continue folding with the same result as replay. Supply the
root id when the first retained record belongs to a child; otherwise the
first record's session id becomes the root. Start fresh lifecycle state
for each runtime start or resume, even when the session id is reused.

The public `reduceTasks(TaskMap, record)` folds only native task events. It
has no lifecycle evidence and does not infer exit endings. Crew uses the
internal `applyTaskEvent` helper for its own native-event fold; that helper
is not a public export.

## Example 1 · An ordinary turn (claude): both ends of the turn are real records

```
seq=17  ◆ request   root  id=rq-9   prompt "run the tests"
        ↳ the turn's start is this request itself: no synthesized turn_started
seq=18  ◇ response  root  →rq-9     accepted
        ↳ control answers only "taken over": the message was written to claude's stdin
seq=19  ✓ frame     root            assistant   → text_delta "Running them…", tool_call_started call_1
        ↳ ONE frame, one record, two events in the frame's order; `native` is the whole message
seq=20  ✓ frame     root            user        → tool_call_ended call_1
seq=21  ✓ frame     root            result      → usage {in:12034, out:512}, turn_ended completed
        ↳ the turn's end = the runtime's own completion event. rq-9 gets no
          further response: the runtime said the outcome itself
```

## Example 2 · dispose mid-flight: every frame up to the exit is recorded

```
seq=40  ◆ request   root  id=rq-12  dispose
seq=41  ✓ frame     root            tool_result {call:"call_7", …}
        ↳ arrived after the kill was requested, before the process died;
          a settled-gate would swallow it, the stream keeps it
seq=42  ✓ frame     root            result {usage:{in:45231, out:8120}, …}
        ↳ usage is in-stream, with a seq, replayable, never a snapshot
          held beside the stream
seq=43  ◇ response  root  →rq-12    exited {code:143}
        ↳ the one justification for a response: the exit code is an outcome
          the runtime will never say itself; only oar observes it
```

## Example 3 · Dangling request: unobserved outcome stays unobserved

```
seq=57  ◆ request   root  id=rq-30  abort
        ○ absence: oar's own process was SIGKILLed; rq-30 never gets a response
        ↳ an honest record, not a bug: the action was initiated, its outcome
          was not observed. Writing a guessed response after recovery is
          forbidden
```

### ACP raw parameters and child host requests

ACP `session/update` frames retain the validated wire parameters (vendor
extra fields kept, omitted optional fields left omitted) rather than the SDK's
schema-parsed copy with defaults, and projection adds no defaults to them.
Native child permission and terminal requests, plus their answers, carry the
child's session id. A request cancelled before dispatch is still recorded and
answered without starting host work. A failed hosted-terminal cleanup after
process exit is a failed `cleanup` response with empty request id, separate
from `exited`. See
[ACP connection ownership](acp-shared-connection.md#record-changes-on-both-acp-paths).

### Native input disposition

`input_handled { requestId, inputId? }` reports that the runtime explicitly
handled this delivery attempt outside its normal prompt path. It appears on
the frame carrying that evidence. The request ID is OAR correlation, not a
native turn identifier. Handling neither proves business success nor ends a
turn: a native extension can report handled after a handler error, or start
an independent run. Preserve those native facts separately. Accepted delivery
remains accepted; the host must not automatically resend handled input.

`input_dropped` may carry a request ID as well as an input ID, or just a request
ID when the caller supplied no input ID. A native refusal of already accepted
queue input returns ownership with `reason: "runtime_refused"`; it does not
automatically replay an input hook that might already have caused effects.
Receipts affect only their delivery attempt, including when an input ID is
reused. Old records with input IDs remain readable.

Input-scoped waits bind the live attempt at their cursor, or the next attempt
when that cursor is after the prior attempt's disposition. Accepted withdrawal
of the bound input resolves as `aborted` for every runtime, including native
queues, without requiring an adapter-held marker. Rejection of a recorded dispatch
resolves as `failed`, even in older logs with no native drop frame. An invalid
carry claim cannot settle the original input's wait; a rejected carry attempt
alone also does not retire the original adapter queue ownership. These are
control outcomes for the wait, not synthetic native turn ends. `awaitIdle`
follows the session's status through all held inputs, including a final native
drop, rather than remaining bound to the turn that was active when called.
A provisional prompt rejected before any turn exists (including `busy`) and a
manual compaction ending without an accompanying turn both resolve `awaitIdle`
with null. None of these adds a synthetic native `turn_ended` record.

The `StatusState` checkpoint retains provisional admissions separately from
observed native activity: handling one input removes only that input's
provisional state, leaves another native run active and creates no turn
outcome. Pi SDK/RPC supply this evidence; Pi Durable is unchanged, and old logs
without disposition evidence keep their existing behavior.

Pi prompt records also carry `admission: "native"`, an adapter control fact
on the recorded request (not a host `InputOptions` setting): this attempt
waits for its own native admission. A correlated `turn_active` frame or
accepted control settles admission; handling or refusal releases it. An
unrelated native turn that starts and ends while an extension handler is
still pending keeps its own outcome but cannot release this reservation or
finish this input's wait; the status checkpoint keeps the underlying idle
state until the pending handler reports. Requests without the flag keep the
existing fallback interpretation, so old logs acquire no inferred wait. This
is separate from the ordinary terminal-observer submission exception.
