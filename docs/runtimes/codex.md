# Codex

Evidence baseline: native source pinned to [`4f39251a`][native-source]
(2026-08-22) unless a claim cites the newer upstream tree
[`2151d3a5`][upstream-tree] (2026-09-12); the [app-server guide][guide] is
rolling documentation. The OAR mapping was checked against source on
2026-10-19. Live observations come from **codex-cli 0.154.0**
(`gpt-5.3-codex-spark`, ChatGPT login, darwin) through
[`experiments/live-contract.ts codex`](../../experiments/live-contract.ts)
(13 scenarios, 2026-09-11), from
[`experiments/codex-child-threads.ts`](../../experiments/codex-child-threads.ts)
on **0.149.0**, and from the probes (handshake, steering/abort, model listing,
resume/model readback) in the [experiments index](../../experiments/README.md);
later observations name their own version. Versions are evidence baselines,
not a support range; a claim that holds only on a named binary is marked
[env]. See the [runtime index](README.md) for evidence and status conventions.

Newest release checked: **0.169.0** (Linux x64, 2026-11-13): all 80 native
vendor cases and 16 applicable behavior cases passed against a local scripted
provider ([November 13 report](../../experiments/runtime-version-checks/2026-11-13.md#codex-01690)).
Earlier Ubuntu CI runs of 0.167.2 failed process-count preconditions before
abort. The fixture now waits for explicit startup; the original failures'
cause remains unconfirmed ([evidence](../../experiments/codex-process-count/README.md)).
The newest run on a real login is **0.162.1** (Linux x64, 2026-10-10, `gpt-6-luna`):
conversation, tool detail and resume passed with no adapter change
([report](../../experiments/runtime-version-checks/2026-10-10.md)).

## Native concepts and calling interfaces

Codex owns the agent loop, tools, model context, persistence, and policy
enforcement. Its core execution model is **Thread → Turn → Item**. A request
acknowledgement, a streamed item, and a completed turn answer different questions.

| Concept | Native meaning |
|---|---|
| Thread | Persistent conversation identity, configuration, history, and loaded execution state. |
| Turn | An execution episode with native ID and terminal status; it may contain many model/tool steps. |
| Item | A typed message, reasoning block, tool invocation, compaction, collaboration operation, etc. Item IDs join lifecycle events and deltas. |
| Request / notification | RPC replies acknowledge operations; notifications report execution. Server-initiated requests require client replies. |
| Subagent | Collaboration refers to other threads and their states, with identities separate from the parent turn and its tool items. |

| Surface | Calling model |
|---|---|
| CLI | Interactive terminal use and noninteractive `codex exec` execution. |
| TypeScript SDK | Wraps the CLI. `startThread()` / `resumeThread(id)` return a Thread; `run()` buffers a result and `runStreamed()` exposes events. |
| Python SDK | Exposes a `Codex` client, thread operations, runs, streaming, and workspace controls. |
| App-server | Bidirectional protocol for thread/turn control, notifications, and server-initiated interactions. **This is OAR's selected interface.** |

See the pinned [thread schema][thread-schema], [item schema][item-schema],
[TypeScript SDK][ts-sdk], [Python SDK][python-sdk], and the rolling
[app-server guide][guide]. SDK behavior must not be substituted for the
app-server contract merely because operation names resemble each other.

## High-level mapping to OAR

OAR starts one `codex app-server` process per Session, speaks app-server
protocol version 2 over stdio, and exposes it as the
[record stream](../spec/README.md): every notification is one Frame record
(params verbatim in `native`, OAR's reading in `events`), every control call is
a request record answered by the RPC reply, and codex's own `turn/completed`
ends the turn. On persistent threads the adapter declares `capabilities: { queue: { durable: true
}, attribution: "nested", images: true }` with `steer` and no `withdraw`; on
`ephemeral: true` threads (`>= 0.169.0`) OAR holds queued input in memory
(`queue: { durable: false }`) and exposes `withdraw`
([queue](#prompt-steering-queueing-and-abort)).

| Native concept or boundary | Current OAR mapping |
|---|---|
| Thread identity | `Session.id` is the native thread id. The `thread/start` / `thread/resume` reply is the open Frame record (`type` = the method), carrying the `model` event (and `effort` when codex reports a level). Frames codex sends before that reply (notifications and server requests alike) are recorded ahead of it in wire order, and frames written after it (`thread/started`) follow it whatever the chunking. |
| Native turn | No OAR turn object. A prompt request produces `turn_started`; native `turn/started` produces `turn_active`, also for a queued turn with no new OAR prompt, plus `task_updated` (`status: "running"`) when a previously ended child thread starts a new turn. An already open turn is not opened twice. The turn ends at codex's `turn/completed` (`turn_ended`: `completed`; `interrupted` → aborted; any other status → failed, with the preceding `error` notification's detail appended). The native turn id rides every turn-scoped notification as `spanId` and is the precondition for steer and interrupt. |
| Items and notifications | One frame per notification, nothing dropped: `item/agentMessage/delta` → `text_delta` (`messageId` = `itemId`, native `phase` when reported); a completed-only `agentMessage` also supplies text ([message projection](#message-text-and-mcp-names)); `rawResponseItem/completed` reasoning → `reasoning`; `userMessage` items → `user_message`; `commandExecution` / `fileChange` / `mcpToolCall` / `webSearch` / `sleep` / `collabAgentToolCall` items → `tool_call_started` / `tool_call_ended` with the item type as `tool` and the item id as `callId` ([outcomes](#tool-call-outcome-reporting); a `sleep` is the model waiting, its input `{durationMs}` the wait it asked for, which a steer can end early, and `classifyTool` reads it as a `wait`; a `fileChange`'s input is its `changes` array, see [file changes](#tools-permissions-and-client-callbacks)); `item/commandExecution/outputDelta` → `tool_call_progress` (`callId` = `itemId`, `outputDelta` = the chunk, appended to the current preview) [env 0.154.0 schema]; `contextCompaction` items → `compaction_started` / `compaction_ended`; `item/completed` for `subAgentActivity` (`started`, `completed`, `interrupted`) items → task events; `thread/tokenUsage/updated` → `usage`; `thread/settings/updated` → `model` / `effort` / `service_tier`; everything else is a frame with no events. |
| Reconnects | `error` with `willRetry: true` → `retry`, with the native message and details as `reason`. `attempt` is OAR's count within that thread's turn: native states it only in display text (`Reconnecting... 1/5`), so `maxAttempts` is absent. These appear in the notification stream and not on stderr on 0.163.0 and 0.167.0; a 503 that codex retried below this level announced nothing ([probe](../../experiments/codex-native-signals/README.md)). An `error` without `willRetry` carries detail into the failed `turn_ended` only. |
| Control replies | The `turn/start`, `turn/steer`, `turn/interrupt` and `thread/queue/add` replies are the `accepted` / `rejected` responses to prompt / steer / abort / queue, with the reply as `native` (so the queue submission id is retained). A `thread/goal/*` reply is its own frame; the [goal control](#native-goals) response only accepts or rejects. Each response is recorded as the reply line is read, before notifications codex wrote after it. |
| Effective configuration | `model()`, `effort()` and `serviceTier()` fold the `model` / `effort` / `service_tier` events of the open reply and of `thread/settings/updated` ([models](#models-instructions-and-context)). `Session.configure` changes model and/or effort between turns through `thread/settings/update` ([live configuration](#live-configuration)). |
| Server requests | Recorded as `toApp` request records (method and params verbatim, the server's own id), then answered at once: an open request would hang the turn. An optional [MCP elicitation handler](#mcp-elicitation) can hold ordinary forms and URL requests. The other exceptions are `item/tool/requestUserInput` under `SessionOptions.userQuestions: "host"` ([user questions](#user-questions)) and `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval` and MCP tool confirmations under `SessionOptions.approvals: "host"` ([approvals](#approvals)), which wait for `Session.answerQuestion` / `Session.answerApproval`. Decisions get their native refusal (`decline`, `denied`, an empty grant or answer set, `success: false`; [table](../../packages/oar/src/runtimes/codex/runtime-requests.ts)); any other method gets JSON-RPC `-32601`. The reply is the `answered` response record, so `events()` reads `app_request` then `app_answered`; the `serverRequest/resolved {threadId, requestId}` that follows has no event; for a question, approval or elicitation awaiting a host answer it is `app_request_cancelled`. Through OAR (`approvalPolicy: never`) requests are rare: codex declines MCP elicitations itself and `request_user_input` is unavailable in Default mode. Driving 0.160.1 app-server directly, a `requestUserInput` (plan mode) and an MCP tool approval (`mcpServer/elicitation/request` under `on-request`) cut by `turn/interrupt` were each followed by `serverRequest/resolved` right after the interrupted `turn/completed`. |
| Native children | Notifications of another thread are child-session records (`sessionId` = that thread id, a `graph()` node); a collaboration item naming `receiverThreadIds` / `agentThreadId` emits `session_linked` on that frame for the `tool_call` edge from the sender thread; without such an item no edge is fabricated ([children](#observation-children-and-history)). |
| Process and observation lifetime | The Session owns its process; `dispose` is a request answered by the observed `exited` response (also recorded, pointing at no request, when the app-server dies on its own). The retained log backs the cursor for this process's lifetime. See the [record-stream spec](../spec/record-stream.md#placement-and-release) for resume. |

Implementation: [session adapter][oar-session], [open request and
read-back][oar-open], [projection][oar-projection], [kernel][oar-kernel], and
[transport][oar-transport].

A native `collabAgentToolCall` has the same tool lifecycle as other tool
items (that item type as `tool`, the native id as `callId`), and its
`completed`/`failed` status sets the tool result. That ends the collaboration operation, not the child task:
`subAgentActivity` still supplies task events. Its input serializes only the
native `tool` and `prompt` fields that are present (null and empty values
kept, missing ones absent); no arguments are inferred from child ids. Codex
0.167.0's `wait_agent` reports `{"tool":"wait","prompt":null}`; older peer
recordings omit `prompt` ([audit](../../experiments/tool-activity-audit/files.md)).

## Message text and MCP names

On Codex 0.167.0, `agentMessage` items carry `phase` (`commentary`,
`partial_answer`, `final_answer`, or null); text-delta notifications carry
none. OAR sets `text_delta.phase` only from the native phase reported for that
same thread, turn and item, preserves unknown string values, never derives a
phase from text or position, and does not rewrite earlier events on a late
report. When `item/completed` first reports or refines a `phase` after deltas
already streamed, OAR emits a zero-text `text_delta` (`text: ""`, `messageId`,
`phase`) on that completion frame so consumers and `SessionView` receive the
phase without duplicating streamed text.

A message that finishes without any text delta emits its full, nonempty
`agentMessage.text` (or joined `text`/`outputText` entries from
`agentMessage.content` when `text` is empty or absent) once on
`item/completed`, with the native message id and phase if present. Any nonempty
delta suppresses this text fallback, even when the final text differs from the
streamed text: OAR neither emits the body twice nor guesses a missing suffix.
The older subagent fixture (no deltas, trimmed to selected fields) shows this
text; that does not establish that real Codex omits deltas for those messages.

For an `mcpToolCall`, `tool_call_started` also carries the native `server` and
`toolName` (the item's `tool`) when they are strings; `tool: "mcpToolCall"`,
`callId` and input are unchanged. Names and phases are added to frame events
and the flat event subscription; the native frame is unchanged.

Exactly `codexErrorInfo: "unauthorized"` is classified `auth`, with no
invented HTTP status or credential diagnosis. The shape is checked against
0.167.0's generated protocol, not a reproduced account failure: a scripted
provider's SSE `unauthorized` produced native `other`, which stays `unknown`.
HTTP 401 transport failures keep their native status
([probe and evidence limits](../../experiments/codex-projection/README.md)).

## Capability details

### Connection, session creation, and resume

The native open reply gives `thread.path` for a fresh, resumed or forked thread. A fresh thread may report its future path before the file exists.
`Session.nativeSessionFile()` returns that path once the file exists.

OAR launches `codex app-server -c sandbox_mode="…" --listen stdio://` (see
[tools and permissions](#tools-permissions-and-client-callbacks)), sends
`initialize` (`clientInfo: { name: "oar", version: "0.0.0" }`,
`capabilities: { experimentalApi: true }`), then the `initialized` notification; request ids correlate replies.
New sessions call `thread/start { cwd, runtimeWorkspaceRoots?, model?,
serviceTier?, approvalPolicy?: "never", experimentalRawEvents: true,
baseInstructions?, developerInstructions?, config?: { model_reasoning_effort?,
mcp_servers? } }` (`approvalPolicy` is omitted when `SessionOptions.nativePermissions` is `"inherit"`). OAR requires a thread id in the reply,
refuses a reported model that differs from an explicit model request, and
requires an effort readback matching an explicit effort request, before
constructing its Session. Any failure before the Session is returned kills
the app-server and awaits its exit before rejecting: initialization, tool
filter preflight, thread start/resume, missing thread id, settings readback
and naming. This also applies after the same home has initialized successfully;
the cold-home coordination is not the session's cleanup boundary. Native
errors retain their existing types and redacted details (a start RPC failure
reads `codex thread/start failed: <message>`).
[Process cleanup regressions](../../tests/codex/codex-startup-cleanup.test.ts)
use a real child that refuses requests without exiting; on POSIX a shutdown
barrier proves rejection waits for exit, and Windows checks the process is
gone when open rejects.

The app-server talks before the thread exists ([env] 0.154.0):
`remoteControl/status/changed { status: "disabled", serverName,
installationId, environmentId: null }` followed the `initialize` reply in every run. The
`thread/start` reply arrived next, followed by `thread/started` (root
`parentThreadId: null`)
([pre-open tests](../../tests/codex/codex-pre-open.test.ts)). An unknown model
slug opens and fails only at the first turn
([models](#models-instructions-and-context)).
[Adapter][oar-session], [transport][oar-transport],
[handshake probe](../../experiments/codex-handshake.ts).

**Resume.** The native call:

```text
thread/resume { threadId: savedThreadId, cwd, model? }
  → { thread: { id, turns, ... }, model, cwd, ...effectiveConfiguration }
```

It loads persisted conversation state or attaches to a thread already loaded
in that server; it does not submit a prompt (that is `turn/start`). The result
includes effective configuration and history, with native options to exclude
or page turns. Resume success is not turn completion, and returned history is
not replayed as live notifications. The pinned schema's experimental
history/path inputs are not exposed. [Resume schema][resume-schema].

**Mapped:** `codexRuntime.session(installation, { cwd, resume: savedSessionId,
model? })` sends `thread/resume { threadId, excludeTurns: true, cwd,
runtimeWorkspaceRoots?, model?, serviceTier?, approvalPolicy?: "never",
sandbox?, …instructions, config?: { mcp_servers } }` (omitting
`approvalPolicy` and `sandbox` when `nativePermissions: "inherit"`), requires a thread id, checks an
explicit `model` against the readback, and sets a differing effort afterwards
([effort](#models-instructions-and-context)). The token is a native thread id
resolved against the selected executable's runtime storage and configuration
(`CODEX_HOME`), not a portable transcript; a resume naming another `cwd` kept
the conversation and ran its shell there (0.160.0,
[resume in another directory](resume-cwd.md)). The resumed session keeps the ID. On 0.154.0 the app-server sent
`remoteControl/status/changed`, `warning`, four `mcpServer/startupStatus/updated`
notifications and `thread/status/changed idle` before the `thread/resume` reply.
The model recalled the earlier transcript (live-contract `resume`). With `excludeTurns` no history
is replayed into the stream; no cursor from the previous process is valid,
and nothing restores observer positions or a controller lease. Resume sends
no `experimentalRawEvents`, which would be inert there
([reasoning](#observation-children-and-history)).

A `thread/resume` error with code `-32600` and message starting exactly
`no rollout found for thread id` rejects with `SessionNotFoundError`, the
requested `sessionId`, and the original method/native error in `cause`.
The same code with `session <id> is archived. …` (the user archived the
thread in their app) or `thread <id> already has an active writer` (another
app-server, such as the user's app, holds it) rejects with
`SessionUnavailableError`, `reason` `archived` or `in_use`. OAR never
unarchives a thread: that is the user's own action, and the host decides
([unavailable targets](../spec/runtime-matrix.md#unavailable-resume-targets)).
An unloaded sub-agent's refusal keeps its own error. These prose fallbacks
are pinned against codex 0.162.0 ([missing targets](../spec/runtime-matrix.md#missing-resume-targets),
[`experiments/codex-session-name.ts`](../../experiments/codex-session-name.ts),
[vendor test](../../sea-trial/vendor/codex-session-name.vendor.test.ts)).

**Process directory (mapped).** The app-server starts in `SessionOptions.cwd`,
so stdio MCP servers and a relative `CODEX_HOME` resolve in the session's
directory, not the host's
([vendor test](../../sea-trial/vendor/codex-session-name.vendor.test.ts)). A
directory that does not exist fails the open (`Codex session directory does
not exist`); OAR releases before
[#627](https://github.com/botiverse/oar/pull/627) opened it on Codex 0.163.0.

**Session name (mapped, [#368](https://github.com/botiverse/oar/issues/368)).**
`SessionOptions.name` is set with `thread/name/set` once the thread is open
and the open's checks pass. On a resume it is set only when the
`thread/resume` reply's `thread.name` is empty, so a name the user gave in
their app stays. A blank name, or one with a NUL character, is refused
(`UnsupportedOptionError`) before codex starts. The name is display only, so
if codex refuses it (an older app-server has no such method), the session still
opens and the native error is recorded as a `thread/name/set/error` frame with
no events. A lost connection still fails the open. The name shows in the
user's Codex app when the host shares `CODEX_HOME` with it; keeping a
host's persistent threads out of that app takes a separate `CODEX_HOME`, at
the cost of the shared login and configuration, while one-shot threads can use
`SessionOptions.ephemeral: true` instead.

**Ephemeral sessions (mapped, opt-in).** `SessionOptions.ephemeral: true`
requires Codex `>= 0.169.0` (`CODEX_EPHEMERAL_SINCE`: both `thread/start` and
`thread/fork` carry `ephemeral` in the 0.169.0 schema, live-verified on
0.172.0; older or unknown versions declare `refusedSessionOptions.ephemeral`
in `sessionCapabilities` and are refused unsent before `thread/start` /
`thread/fork` so an older binary cannot silently ignore the unknown field and
persist a rollout file on disk). On supported releases it passes
`ephemeral: true` on `thread/start` and `thread/fork` and confirms
`thread.ephemeral === true` on the open reply before returning the session
([env] codex-cli 0.172.0: `thread/start {ephemeral: true}` returns
`{ephemeral: true, path: null}` without materializing a rollout file under
`CODEX_HOME`, so `Session.nativeSessionFile` is absent and `resume` fails with
`SessionNotFoundError` after dispose). Combining `ephemeral: true` with
`resume` without `fork`, with `name` (`thread/name/set` rejects metadata
updates on ephemeral threads with `-32600`), or with `goals: true`
(`thread/goal/*` rejects ephemeral threads) is refused before open
(`UnsupportedOptionError`). Because `thread/queue/add` also rejects ephemeral
threads (`-32600`), ephemeral Codex sessions hold queued inputs in the adapter
with `capabilities.queue.durable: false`, expose `Session.withdraw`, and drain
held entries through `turn/start` on turn completion or compaction release
([unit](../../tests/codex/codex-ephemeral.test.ts),
[vendor](../../sea-trial/vendor/codex-ephemeral.vendor.test.ts)).

**Token totals after a resume (mapped,
[#169](https://github.com/botiverse/oar/issues/169)).** codex's
`tokenUsage.total` spans the thread's life, across processes. Right after
the `thread/resume` reply codex re-reports it: one
`thread/tokenUsage/updated { threadId, turnId: <the previous turn's id>,
tokenUsage: { total, last, modelContextWindow } }`, then
`thread/goal/cleared` ([env] 0.154.0). It races the first prompt request
but comes ahead of that prompt's reply and of the turn's `turn/started`.
The adapter takes the first root report before the first root
`turn/started` of a resumed Session as its baseline and subtracts it from
every later root total, `cacheRead` and `cacheWrite` included, so `tokens`
and `usage()` count from when this Session opened
([spec](../spec/attribution.md#usage-one-constraint)). The re-report itself
reads `tokens` 0 and keeps its `context` reading, which is what the resumed
context holds. If the first root turn starts with no report yet, the
baseline is unknown: don't know, don't report, so the Session's root
`usage` events carry `context` only and `usage().total` stays null. On a
real 0.155.1 login (Ferry's recording, botiverse/ferry
`packages/core/test/fixtures/codex-resume.jsonl`) the first run ended at
18,185 in / 5 out; the resumed run re-reported 18,185 / 5, then
38,557 / 10, which the resumed Session reports as 20,372 / 5. Which codex
sends the re-report
([resume usage probe](../../experiments/codex-resume-usage.ts),
codex-aimock, Linux, one run per release, 2026-10-07):

| codex releases run | Re-report of the earlier total | Resumed Session's token totals |
|---|---|---|
| 0.151.0, 0.153.0, 0.154.0, 0.155.1, 0.160.1 | one frame before the first `turn/started`, under the previous turn's id | this Session's own: `usage()` counts from when it opened |
| 0.131.0 to 0.137.0, 0.141.0, 0.144.6, 0.149.0, 0.149.1, 0.150.0, 0.150.1 | none | none: no `tokens`, `usage().total` null |
| 0.118.0, 0.130.0 | inside the first turn, after its `userMessage` item and under that turn's own id | none: no `tokens`, `usage().total` null |

So from 0.151.0 a resumed Session reports this Session's numbers; earlier
releases, down to the [login](#login) floor 0.118.0, report no token
totals after a resume. A new (not resumed) Session
counts from zero on every release. Only the root thread is baselined:
whether codex re-reports a child thread's total when a child started before
the resume runs again is unobserved. [Baseline][oar-token-usage],
[tests](../../tests/codex/codex-token-usage.test.ts),
[recorded resume](../../tests/replay/codex-resume.test.ts).

**Fork (mapped).** `SessionOptions.fork` with `resume: <source>` sends
`thread/fork { threadId: <source>, lastTurnId?, excludeTurns: true, cwd,
runtimeWorkspaceRoots?, model?, serviceTier?, approvalPolicy?: "never",
sandbox?, …instructions, config?: { mcp_servers } }` (omitting `approvalPolicy`
and `sandbox` when `nativePermissions: "inherit"`) instead of `thread/resume`; the
reply's `thread.id` is the new thread and becomes `Session.id` (a reply
naming the source is refused). `lastTurnId` is `fork.through`, the turn id
carried as the root `turn_ended.forkAnchor` (and as the records' `spanId`):
turns after it are not in the copy, and the source is untouched ([env] 0.169.0
and 0.169.1, scripted provider). It arrived in 0.143.0 (the 0.142.5 schema
has no such field); an older release is expected to ignore it and copy the
whole thread (reasoned from serde's handling of unknown fields, not run), so
`through` on an older or unreported version is `runtime_outdated` before
anything is sent. A fork without `through` is sent the same way on every
release from the login floor (`thread/fork` is in the 0.118.0 schema), but
forks were run on 0.169.0 and 0.169.1 only. A missing source reads
`no rollout found for thread id …` and is `SessionNotFoundError`; an unknown
turn is `turn not found: <id>` (-32600), kept as codex's words. Unlike a cold
resume, a fork does not keep the source's model and effort: without `model`
and `effort` it runs the configured default, with a `config` override
(`mcpServers`) and without one (0.169.0 and 0.169.1: a `gpt-5.2`/`high`
source forked onto `gpt-5.1` with no effort). A given effort is set afterwards with `thread/settings/update`; no
`experimentalRawEvents`; `name` is set as on a new thread; the timing of `baseInstructions` on a fork is untested. The append timing is
covered under [models, instructions, and context](#models-instructions-and-context). Failed and aborted turns, manual compaction turns and goal
continuation turns (codex's own, with no client prompt) carry anchors, and a
fork through one carries what the source's next prompt carried (compaction
and goal turns: 0.169.1); copied turns keep their ids, so a source anchor
also forks the fork. Forking a source still open in another live Session
copies its saved turns and leaves the source running (0.169.1; a source
mid-turn is untested). `deferGoalContinuation` is not sent, so with
`goals: true` an active source goal may start its continuation turn as the
fork opens (untested). The fork's `tokenUsage.total` includes the source's
turns and is never re-reported (a fork of 1,000 + 1,100 input tokens
reported 3,400 after its own 1,300), so its baseline stays unknown and its
`tokens` are unreported for the whole Session, not only before its first
turn (two fork turns, 0.169.1). `ephemeral: true` is forwarded when requested
(`>= 0.169.0`); `beforeTurnId`, `attachToSource` and
`path` are not sent
([forking a session](../spec/runtime-matrix.md#forking-a-session),
[unit](../../tests/codex/codex-session-fork.test.ts),
[vendor](../../sea-trial/vendor/session-fork.vendor.test.ts),
[vendor cases](../../sea-trial/vendor/session-fork-cases.vendor.test.ts)).

A thread whose rollout was never written (no turn yet) cannot be resumed
([session identity](#matrix-columns), [floors](#resumability-floors)).
A refused resume, typed or not, reads `codex thread/resume failed:
<message>` (an untyped one with a requested `serviceTier` first says that
tier could not be confirmed); its `cause` keeps `{ method, native }`, where `native` is
the JSON-RPC error, including `code`, `message` and any `data`. The same
context is kept for `initialize` and other pre-session RPC failures, when
no Session exists for the host to inspect records. MCP credential values
are redacted throughout the native object before it is attached. Spawn
failures keep only the safe process diagnostics, never Node's original
error with its arguments.
A `thread/resume` on a
connection already subscribed to the loaded thread drops the `model` override
and reports the old model, so the adapter refuses a readback mismatch
(killing the app-server it started) rather than run silently on another
model; the override applies on a cold load, the normal case since every
Session owns its process. OAR does not arbitrate independent controllers
resuming the same persisted identity.
[Resume/model probe](../../experiments/session-resume-model.ts),
[resume probe](../../experiments/session-resume.ts),
[resume tests](../../tests/codex/codex-session-resume-model.test.ts),
[error handling][oar-transport].

### Refusals

Codex's refusals are read by their JSON-RPC code, `data` and words into
OAR's types ([classifier](../../packages/oar/src/runtimes/codex/refusal.ts),
[tests](../../tests/codex/codex-refusals.test.ts),
[probe](../../experiments/codex-old-releases/README.md)).

**An older Codex at open.** OAR reads the running version from
`initialize`'s `userAgent` (`oar/0.132.0 (...)`). These fail the open with a
`RuntimeFailureError` with `failure: "invalid_request"` and `code:
"runtime_outdated"`, whose message names the version and the first release
that has what OAR needs:

| What OAR sends | Codex before | Codex's refusal (-32600) |
| --- | --- | --- |
| `serviceTier: "default"` or `"priority"` on `thread/start` / `thread/resume` | 0.129.0 | `Invalid request: unknown variant \`default\`, expected \`fast\` or \`flex\`` |
| `thread/settings/update {effort}` after a resume on another level | 0.133.0 | `Invalid request: unknown variant \`thread/settings/update\`, expected one of ...` |

Probed on 0.118.0, 0.125.0, 0.128.0, 0.129.0, 0.130.0, 0.132.0, 0.133.0,
0.134.0 and 0.135.0. Every one of them reports `serviceTier` in the open
reply (`null` without a tier), so an absent field fails the readback
([service tiers](#service-tiers)). An unknown tier such as
`turbo` is not called outdated. 0.128.0 refused it natively (a plain error);
0.132.0 accepted and echoed it, so the open succeeded; 0.167.1 with a custom
provider read it, and `priority`, back as `default`, which the readback
refuses ([2026-11-11 inspection](../../experiments/codex-inspection-2026-11-11/README.md)). Codex 0.133.0 and later report `flex` as
`null` on this machine's default provider, which the readback refuses as a
tier mismatch, not as an old release.

**An unreadable `config.toml`.** Codex starts on its defaults (stderr:
`Invalid configuration; using defaults`) and refuses `thread/start` and
`thread/resume` with -32600 `failed to load configuration:
<path>:<line>:<column>: <detail>` (0.118.0 and 0.154.0). The open fails with
a `RuntimeFailureError` with `failure: "invalid_request"` and `code:
"runtime_config_invalid"`; the message is `codex <method> failed:` and
codex's words, so the file, line and column reach the user. A file written
by a newer Codex (or its Desktop app) and read by an older CLI fails this way.

**A refused control.** `turn/start`, `turn/steer` and `thread/queue/add`
refusals keep codex's message as `reason` and its JSON-RPC error as
`native`, and read its code (from the 0.167.0 source):

| Codex's error | Rejection |
| --- | --- |
| -32600 `thread not found: <id>` | `code: "session_not_found"`: this process no longer has the thread; open a new Session with `resume` |
| -32602 with `data.input_error_code: "input_too_large"` | `runtime_refused`, `failure: "input_too_large"` |
| -32001 (its request queue is full) | `runtime_refused`, `failure: "overloaded"` |
| -32600 `failed to load configuration: ...`, or `data.type` `modelProvider...` | `runtime_refused`, `failure: "invalid_request"` |
| anything else (-32603 `failed to submit turn input`, a draining server) | `runtime_refused`, no `failure` |

In the 0.167.0 source, `turn/start` reloads the configuration and checks
the thread's model provider against it, so a `config.toml` broken while a
Session runs, or one that now selects another `model_provider`
(`modelProviderMismatch`), refuses every later prompt the same way until the
file is fixed. Observed on 0.167.1 (both cases `runtime_refused`,
`invalid_request`). On 0.128.0 the next prompt after the open session's
config was damaged was accepted ([2026-11-11 inspection](../../experiments/codex-inspection-2026-11-11/README.md)). A steer's `reason` keeps its `not_steerable:` prefix.

### Interrupted input

When a root `turn/completed` reports `interrupted`, OAR emits
`input_dropped {inputId, reason: "turn_interrupted"}` for each accepted
steer to that `expectedTurnId` without an `item/started` user-message echo.
The events precede `turn_ended` on that same native frame. Queue submissions,
already echoed steers, other turns and children are excluded; a completed
or failed turn does not establish discard.

This follows Codex's own restoration rule in
[`input_restore.rs` at ea27864](https://github.com/openai/codex/blob/ea27864f99f0b086cec2f9f0251b7190fb9844f1/codex-rs/tui/src/chatwidget/input_restore.rs#L340),
backed by `abort_all_tasks` removing the active turn and clearing pending
input in [`tasks/mod.rs`](https://github.com/openai/codex/blob/ea27864f99f0b086cec2f9f0251b7190fb9844f1/codex-rs/core/src/tasks/mod.rs#L549).
The [native 0.161.0 probe](../../experiments/input-interruption-2026-10-08.md)
confirmed acceptance without an echo, interrupted completion, and absence
from the next provider request. The
[vendor regression](../../sea-trial/vendor/input-dropped.vendor.test.ts)
runs that case with a local scripted provider.

### Manual compaction

`manualCompaction` declares support with `activeTurn: "reject"`; opened
sessions expose [`compact()`](../spec/manual-compaction.md). OAR sends
`thread/compact/start` only while idle, with no unconsumed queued input and no
observed active goal, because native compaction can otherwise abort the active
task. The RPC response accepts the operation. The native compaction item
identifies its turn (the first root turn after dispatch does not, since a goal
can start one): completion requires that turn's started and completed
`contextCompaction` item, then its completed turn. Other threads, turns and
item ids cannot finish the wait; interrupted and failed turns are
aborted/failed outcomes.

Caller deadlines do not interrupt native compaction. Until native settlement,
prompts, steering, queue input and a second compaction are rejected `busy`;
`abort()` interrupts the turn the compaction item identified, or refuses
`busy` while that identity is unknown; disposal still terminates the process.
A provider request can precede receipt of that item, even while status is
`compacting` ([Windows timing evidence](../../experiments/codex-compaction-abort/README.md)).
The [native regression](../../sea-trial/vendor/manual-compaction.vendor.test.ts)
proves changed resume prompts govern the first request after completion, with
local compaction on 0.166.0. ChatGPT-login remote compaction has only source
evidence (on 0.163 local and remote both use
`build_compaction_replacement_history`) and has not been exercised live.

### Prompt, steering, queueing, and abort

**Prompt (mapped):** native `turn/start { threadId, input }` returns
`{ turn: { id } }`; later notifications establish completion. `prompt(string)`
records a `prompt` request, sends the text input, and records the RPC reply
as the `accepted` response. It is `rejected` with the RPC error message
([classified](#refusals)), with
`codex turn/start returned no turn id` when the reply names none, or `busy`
while a root turn is active (a queued turn codex started on its own
included). Completion is codex's
`turn/completed`, exactly one `turn_ended` per prompt (live-contract
`multi-turn`). A basic one-word turn was 33 records with event kinds `model,
reasoning, text_delta, usage, turn_ended`, one `spanId`, dense seqs, every
frame carrying `native`, and `dispose` answered `exited { code: null }`
(live-contract `basic`). No skill input or per-turn configuration override
is exposed. A session-level `outputSchema` is sent on each OAR prompt; see
[structured output](#structured-output). [Adapter][oar-session].

**Images (mapped):** `InputOptions.images` follow the text as `{ type:
"localImage", path }` items on `turn/start`, `turn/steer` and
`thread/queue/add`, the order codex's own composer sends; codex reads the file
and sends it upstream as an `input_image` data URL
([vendor test](../../sea-trial/vendor/images.vendor.test.ts); live with
codex-cli 0.155.1, 2026-09-29: a plain green PNG named `probe.png` was
answered `green`). OAR checks the file's type and readability first, so a bad
image refuses the input before any RPC.

With empty text and images, OAR sends only `localImage` items. Codex
0.161.0 wraps the provider's `input_image` in its own nonempty `input_text`
image delimiters. OAR neither adds a placeholder nor removes those native
labels. Verified with the [image-only provider test](../../sea-trial/vendor/image-only.vendor.test.ts), without a login.

**Input identity:** every prompt, steer and queue sends its `inputId` (a UUID,
assigned when the host gives none) as `clientUserMessageId`; codex echoes it as
the `userMessage` item's `clientId`, read on `item/started` as a
`user_message` event with that `inputId`. Acceptance and native observation
remain separate from model consumption. The
[conversation contract](../spec/conversation.md) specifies the echo mapping,
the steer → queue fallback, and the limits of acknowledgement evidence; the
[steer delivery probes](steer-delivery.md) hold the native observations.

**Steer (mapped, landing observed):** native `turn/steer { threadId,
expectedTurnId, input, clientUserMessageId }` binds input to the expected
active turn, so codex adjudicates the race; OAR supplies the native turn id
it retained from the `turn/start` reply or the latest root `turn/started`.
The `{ turnId }` reply is the `accepted` response (delivery ownership, not
model attention); every RPC error is `rejected runtime_refused` with a reason
prefixed `not_steerable:` (operational failures included), and with no
active turn the gate answers `no_active_turn` (`not_steerable: no active
turn`). A steer accepted while the turn's first tool ran appeared as a
`userMessage` item inside the same turn and shaped its final text (`ALPHA
BRAVO MANGO`), with one `turn_ended` (live-contract `steer`;
[adapter probe](../../experiments/codex-session-adapter.ts)).

**Instant interrupt (observed as an opt-in on 0.159.0):** native `[features]
instant_interrupt = true` makes `turn/steer` preempt an unfinished model
response or yield a running code-mode cell early. It was off by default on
0.159.0 and is still marked under development upstream; 0.163.0 turns it and
code-mode interruption on by default per its release notes
([rust-v0.163.0](https://github.com/openai/codex/releases/tag/rust-v0.163.0),
openai/codex#51812 and #51835; vendor: the probe below was not rerun, while
the steer and abort vendor tests passed on
[0.163.0](../../experiments/runtime-version-checks/2026-10-16.md)). OAR
inherits the configuration and keeps its mapping. On 0.159.0 the same native
turn continued, the cell was not stopped, direct tool calls still finished
before new input was sampled, queue stayed a next-turn operation and abort
still ended the turn. Partial deltas of the interrupted assistant item could
remain without an `item/completed`; Codex excluded them from the replacement
model context, and OAR keeps such deltas as observations, not committed
transcript evidence
([seven-case probe, opt-in instructions and limits](../../experiments/codex-instant-interrupt.md)).

**Queue (mapped, `durable: true`):** native queue operations have submission
identities and inspection/editing methods. `queue()` calls `thread/queue/add
{ threadId, input, clientUserMessageId }` and keeps the reply
(`queuedSubmission { id, input, clientUserMessageId }`) as the accepted
response's `native`; inspection and editing are not exposed. Codex emits
`thread/queue/changed` at add and at drain, and the drained turn is
spontaneous: `turn/started` … `turn/completed` with no prompt request of its
own, its `userMessage` item carrying `clientId` = the submitted
`clientUserMessageId` (live-contract `queue`,
[queue probe](../../experiments/session-queue.ts)). The adapter adopts such a
turn as busy. A queued submission survived a SIGKILL of the whole process
tree and ran by itself as a new turn on resume, before any prompt (codex
0.158.0, one run, [crash and resume](crash-resume.md)), so a prompt sent
right after such a resume is rejected `busy` until that turn ends; a steer
accepted but not yet read when the process died was lost in the same run.
[Thread schema][thread-schema].

**Idle queue admission ([env] Codex 0.169.0):** after a normally completed
root turn, native `thread/queue/add` starts another turn without a later
prompt. After native `turn/completed` reports `interrupted`, Codex accepts
queue submissions but leaves them parked: the next explicit prompt runs
first, then the old queue drains. OAR therefore rejects `queue()` with
`no_active_turn` after an observed root interruption until a new root turn
starts; the reason tells the host to use `prompt`. Child-thread completion
does not pause the root queue. This follows native lifecycle notifications,
not OAR's derived `status()`. Existing accepted queue entries remain native
owned. If `deliver()` tries steer then queue while a stale status still says
running, the queue refusal remains a rejected delivery.
[Native probe and evidence](../../experiments/codex-idle-queue/README.md);
scripted-provider regressions cover normal completion and interruption.

**Withdraw (ephemeral threads only):** persistent threads have no `withdraw`:
the queue is codex's own, and its `thread/queue/delete` is experimental and
not live-verified (its `deleted: false` cannot tell "already dispatched" from
"never there"), so OAR does not claim it ([input cancellation](input-cancellation.md)).
When opened with `SessionOptions.ephemeral: true` (`>= 0.169.0`), OAR holds
queued input in an adapter queue (`queue.durable: false`) and exposes `withdraw`.

**Abort (mapped):** native `turn/interrupt { threadId, turnId }` targets an
execution; `turn/completed` reports whether the interrupt won the race.
`abort()` records an `abort` request; the interrupt reply (`{}`) is its
`accepted` response, and an RPC error (the turn already finished) is a
`rejected` response with the runtime's message: a recorded race, not a
swallowed error. The outcome is `turn/completed`'s status, `interrupted` →
`aborted`. The reply is recorded after the frames codex wrote meanwhile (the
raw `function_call_output` `"Wall time: 2.2 seconds\naborted by user"`, a
usage update, rate limits), then `turn/completed { status: "interrupted",
items: [] }`; the interrupted `commandExecution` item gets no
`item/completed`, so its `tool_call_started` has no `tool_call_ended`
(live-contract `abort`). A second prompt during a turn is `rejected: busy`;
with nothing active, including after the turn, an abort is `rejected: no
active turn` and a steer `rejected: not_steerable: no active turn`
(live-contract `busy-and-late-control`;
[stream tests](../../tests/codex/codex-session-stream.test.ts)).

If the app-server exits before OAR's fallback with RPCs still pending, their
responses are `rejected: runtime_exited`, with the process diagnostics; a
native RPC refusal remains `runtime_refused`. If the interrupted turn has
not ended ten seconds after the first abort, OAR accepts its still-pending
abort requests before terminating the runtime using the cleanup below.
A late RPC reply remains a frame with its result or error payload, never a
second response. An acknowledgement alone does not clear the deadline;
`turn/completed` does. A native refusal cancels only that attempt.
The folds read exit after an accepted abort as `aborted`; an unrequested exit
remains `failed: runtime_exited`. A native turn end arriving first keeps its
outcome. The host must resume after forced termination to continue.
[Real-binary transport-fault test](../../sea-trial/vendor/abort-fallback.vendor.test.ts).

**Dispose and unreachable runtime:** `dispose()` records a `dispose` request
and awaits the app-server's exit, recorded as the `exited` response. When the
session is idle, OAR closes stdin through `closeLineProcess` so the app-server
exits cleanly on EOF (falling back to signal termination after the grace period
if it hangs); when a turn or manual compaction is active, OAR kills the
app-server immediately (signal death: `code: null`). OAR does not fabricate a
native turn end: a dispose mid-tool ends with `tool_call_started`, `dispose`,
`exited { code: null }` and no `turn_ended`, so the exit is the turn end for
observers and `turnEndAfter` reads `aborted` from the dispose request; the
native exit code is unchanged (live-contract `dispose-mid-turn`). Short-lived
queries (`accountUsage`, `redeemLimitReset`, `listModels`, inventory, login)
also close stdin (`shutdown: "stdin"`) with the same grace-period fallback.

Upstream note on background OAuth refresh during exit: Codex `0.171.0` does not
wait for an in-flight background `/oauth/token` refresh when `app-server` exits
on either stdin EOF or `SIGTERM`, so a rotated refresh token can be dropped on
exit ([openai/codex#62688](https://github.com/openai/codex/issues/62688)); this
is upstream Codex behavior and clean EOF shutdown from OAR cannot prevent it.
Dispose
releases the process; it establishes no exclusive control over persisted
history. When the app-server dies on its own (SIGKILL mid-tool) the stream
gets `exited { code: null }` with `requestId: ""`; every later
prompt/steer/queue/abort is `rejected: runtime exited`, and a later
`dispose()` is answered `accepted`, nothing being left to release
(live-contract `kill-runtime`). Both reachability answers (`runtime exited`,
`session disposed`) are the shared kernel's, read off the stream before the
adapter's own gates; the adapter keeps no liveness flag. [Kernel][oar-kernel].

### Ending a turn's processes on abort

**What native leaves:** on 0.163.0 and 0.166.0 (Linux x64, scripted provider),
`turn/interrupt` ended an `exec_command` still in the foreground but left a child
it had detached with `setsid`, and left a command that had already yielded in that
same turn, with its child. The [native terminal probe on 0.166.0](../../experiments/codex-background-terminals/README.md)
also saw the running command survive, and found that native
`thread/backgroundTerminals/terminate` and `clean` do not end a detached child
and miss a command in its launch window, that `clean` also ends earlier
background commands, and that a success reply and an empty list prove nothing.
OAR does not call them for this.

**Mapped for isolated placement (opt-in):** `SessionOptions.endTurnProcessesOnAbort: true`.
Shared placement refuses this option at open because the shared app-server's
process table cannot identify which session's turn started a process. Before each
`turn/start` the session starts a read of the process table without waiting
for it. `abort()` takes a snapshot before sending `turn/interrupt`, within the
[one-second limit](../spec/record-stream.md#the-rules) of the pre-cancellation
observation; the interrupt goes out at that deadline whatever the read did.
When `turn/completed` reports `interrupted`, OAR reads the table again and
kills every process in the snapshot below the app-server and absent from the
baseline, plus what those started since, each only while its start time matches.
The app-server and session stay up for the next prompt; the fallback above and
`dispose()` are unchanged.

The baseline holds MCP servers and earlier background commands, so they
survive. A stdio MCP server was already running when `thread/start` replied on
both versions, so a first prompt straight after open also spares it.

Process groups separate the rest. On both versions the app-server's own group
holds its helpers (`git` for its plugin cache, started at any moment) and, on
0.163.0, the native binary behind the npm launcher. A stdio MCP server leads a
group of its own within the app-server's session, and each `exec_command` leads
its own session. So neither the app-server's group nor anything below a
baseline process outside it is a target: a worker an MCP server forks during
the turn survives, as does a new child of an earlier background command,
detached or not. The candidates are commands reached through the app-server's
group. Limits:

- A command started after the snapshot and before the interrupt lands is not
  in the snapshot, so a child it detached survives.
- A baseline read that finishes after a fast command started counts that command
  as earlier, and spares it. This errs towards not killing.
- A process that left the app-server's tree before the snapshot is not reached.
- A launcher that put the native binary in a group of its own would make every
  command look like an earlier process's work: nothing would be ended, and
  `signalled` would read zero. The native test fails if this appears.
- A tool process kept in the app-server's group is treated as codex's own. None
  was seen on these versions.
- Only turns OAR started with `prompt` have a baseline. A drained queue, a goal
  continuation or a compaction ends nothing.

The outcome is the `cleanup` response on the abort request
([shape](../spec/record-stream.md#the-rules)). `completed {signalled}` counts the
kills actually sent; `failed {reason}` says why not all could be, with `signalled`
when a failed signal left only some sent. A process OAR may not signal (`EPERM`:
another user's, as under a `sudo -u` wrapper) is not a failure: it is counted in
`foreign`, present when nonzero, and may still be running. It is recorded after
the turn's end frame, by a read that can take a moment, so a host that needs the
processes gone waits for that response, not for the turn end, and checks that
it has no `foreign`: OAR could not end those. A later prompt is not held for it.

**Verified:** on Linux x64 with codex 0.163.0 and 0.166.0
([native test](../../sea-trial/vendor/codex-abort-processes.vendor.test.ts)):
both kinds of command and the detached child are gone; the MCP server, the workers
it forked during the aborted turn, the earlier background command and its new
child survive; the next prompt completes. Without the option the child and the
yielded command survive.

**Windows ends nothing.** The Windows process table reader supplies no process groups, so a turn's commands
cannot be told from codex's helpers or an MCP server's workers. The option is
still accepted: no table is read for it, the interrupt goes out at once, and an
interrupted turn records `cleanup` `failed` with that reason. A
[control case](../../sea-trial/vendor/codex-abort-processes-no-groups.vendor.test.ts)
runs in the Windows CI job and writes its diagnostics to the run's
`trace.jsonl`; it has been run here only on Linux with the table source
stubbed to Windows, so no native Windows result is claimed until that job has
run. macOS uses the Linux logic
with `ps` and has not been run.

### Native goals

`SessionOptions.goals: true` enables `features.goals` for this process and
exposes `Session.goal.set/read/clear`. OAR verifies the effective config
before opening the thread; conflicting launch arguments cannot silently
disable an explicit request. Omitted or false leaves native config alone
and exposes no member; this does not disable tools enabled by the user's
config. Supply true again when resuming.

The controls map to `thread/goal/set`, `/get`, and `/clear`, with native
`origin: "user"` on mutations. Frames for native answers and `thread/goal/updated` or
`thread/goal/cleared` notifications project `goal_changed`; unknown status
words and missing counter fields stay as reported. The reply and any later
notification remain separate observations, including repeated snapshots.
Goal usage belongs to the native goal, not OAR's current-Session ledger.

[env] Codex 0.165.0 exposes `get_goal`, `create_goal` and `update_goal` to the
model whenever the feature is enabled, even without a goal. From 0.176.0
the three sit in a `goals` tool namespace, and a flat `update_goal` call is
answered `unsupported call`; OAR's controls use the app-server and are
unaffected. Disabled and
ephemeral-thread RPC calls reject, a refused budget update leaves the saved
state intact, resume reports the saved paused goal, and pausing an active
goal does not interrupt the current turn. An active goal can cause native
turns without another OAR prompt; only native evidence says it is complete.
OAR does not start a continuation loop, infer completion from `turn_ended`,
or translate these controls into text commands for other runtimes.

[Goal contract](../spec/goals.md),
[boundary probe and source](../../experiments/codex-goal-boundaries-2026-10-29.md),
[unit/replay regression](../../tests/codex/codex-goals.test.ts),
[native regression](../../sea-trial/vendor/codex-goals.vendor.test.ts).

### Native thread discovery

`experimentalCodexListThreads(installation, options?)`, exported from
`@botiverse/oar/runtimes/codex`, calls Codex's native `thread/list` on a fresh,
bounded app-server connection. It does not resume a thread or start a model
turn. The `id` in each returned native thread can be passed directly to
`codexRuntime.session(installation, { resume: id, ... })`.

```ts
import { codexRuntime, experimentalCodexListThreads } from "@botiverse/oar/runtimes/codex";

const installation = await codexRuntime.installation();
if (installation?.kind === "available") {
  const page = await experimentalCodexListThreads(installation, {
    cwd: process.cwd(), limit: 20, useStateDbOnly: true,
    env: { CODEX_HOME: process.env.CODEX_HOME ?? null },
  });
  if (page.kind === "ok") {
    for (const thread of page.data) console.log(thread.id, thread.name ?? thread.preview);
  }
}
```

Options retain the native filters, sorting, source kinds and opaque cursors;
one call returns one page and never follows `nextCursor` implicitly. `env`
selects the same `CODEX_HOME` as a session, and `timeoutMs` bounds startup,
the query and cleanup (default 15 seconds). A non-executable installation or
an app-server without the endpoint returns `kind: "unsupported"`; malformed
responses and transport failures reject. Native fields not yet known to OAR
are retained. Values matching explicit environment credentials are redacted.

The list contains persisted threads, not every empty in-memory thread. As with
the native API, `useStateDbOnly: true` reads indexed metadata without scanning
JSONL rollouts for repairs. An empty page is not proof that no rollout exists;
see [the native store caveat](#threadlist-can-return-a-well-formed-empty-page-over-a-populated-database).
The list's `turns` arrays are not history hydration.

`experimentalCodexReadThread(installation, { threadId, ... })` reads one native
thread through `thread/read`, also without resuming it. By default it returns
metadata with an empty `turns` array. `includeTurns: true` returns the native
turn and item history in the same `CodexNativeThread` shape; OAR does not
project those stored items into live events. Codex deprecates full-history
hydration for paginated threads, so hosts should use this option only when
they need the complete native history rather than a metadata read.

For bounded history, `experimentalCodexListThreadTurns(installation,
{ threadId, ... })` calls `thread/turns/list`. It accepts the native `cursor`,
`limit`, `sortDirection` and `itemsView` (`"notLoaded"`, `"summary"` or
`"full"`) options and returns one page without following `nextCursor`.
Pass the cursor to the next call to traverse a large session incrementally;
use `itemsView: "full"` when the page must include every native item.

For item-level pagination, `experimentalCodexListThreadItems(installation,
{ threadId, ... })` calls `thread/items/list`. Omit `turnId` to page across the
thread or provide it to restrict results to one turn. `cursor` accepts either
the opaque string returned by an earlier page or, when `turnId` is provided,
`{ type: "item", itemId }` to start exclusively after (or before, in descending
order) that item (passing an item-anchor cursor with `turnId` omitted or `null`
throws `Error("item anchor requires turnId")`). Each entry retains its native
`turnId`, item payload and timestamps. `limit`, `sortDirection` and native
`deferOutput` are forwarded unchanged.

These native readers retain fields added by Codex. Native transcript data stays
outside common `Session.events()` and does not create a second cross-runtime
history contract.

### Session-bound native JSON-RPC

`experimentalCodexNative(session)` returns a `CodexNativeSession` for an open
Codex session and `null` for another runtime. Its `request(method, params?)`
validates that `params` is omitted or a JSON-serializable plain object,
snapshots separate copies for the retained record and wire payload, and sends
one JSON-RPC method over that session's existing app-server connection;
it does not start another process or resume the thread. The returned
`ControlResult` contains the native result under an accepted response's
`native` field, or Codex's native error under a rejected response.

```ts
const native = experimentalCodexNative(session);
if (native !== null) {
  const result = await native.request("thread/read", { threadId: session.id });
  if (result.response.body.kind === "accepted") {
    console.log(result.response.body.native);
  }
}
```

The request and response enter `Session.records()` in wire order before any
later notification, with session credential redaction. A disposed or exited
session rejects new requests without sending them. Connection-scoped methods
such as `thread/loaded/list` retain their native meaning: an empty page is a
valid answer, not proof that the current thread does not exist.

This is deliberately a method-level native escape hatch for hosts that already bind to
Codex. A native mutation can change state OAR's projection does not know; the
host is responsible for reconciling that state and must not treat a native
accepted response as an OAR turn outcome.

### Observation, children, and history

Codex 0.171.0 reported the resolved child model on the parent's
`subAgentActivity` creation item. Its completed item produces
`task_started.model`. In the scripted spawn, the child emitted
`turn/started` with no model and no child `thread/started` arrived. When
the latter notification does arrive, its `thread.id` scopes its optional
`model` and `reasoningEffort`; subsequent `thread/settings/updated` reports
the current selection. The root open reply already supplies root selection.
The collaboration tool's input model describes a request. [Codex creation item](https://github.com/openai/codex/blob/ccf9be8cc458bd6b8336fe84d68d8893f2691a5e/codex-rs/app-server-protocol/src/protocol/v2/item.rs#L484-L494)

**Mapped:** native thread discovery is available separately as
[`experimentalCodexListThreads`](#native-thread-discovery); resume can return
history, but OAR does not hydrate the live stream from the resume or fork
result (`thread/fork` is mapped as
[`SessionOptions.fork`](#connection-session-creation-and-resume)). Every notification enters the stream verbatim
(`native` is the params object) with a session-local `seq`, ingress
`receivedAt`, and the native turn id as `spanId`; `rawEvents(observer,
{ sessionId, afterSeq })` replays the retained records of this process, then
continues live. A mid-turn subscribe's replay plus live delivery is contiguous
with the log, and a full replay equals `records()` (live-contract `cursor`).
There is no cross-process cursor, catch-up from codex's rollout, or
backpressure. The guide marks rollback deprecated; OAR does not expose it.

**Tool detail** (live-contract `tool-detail`): a `commandExecution` item
yields `tool_call_started` with the command as input (`/bin/zsh -lc 'echo …'`)
and `tool_call_ended` with the aggregated output and the item's `exitCode`,
same `callId` (the item id, `call_…`); the raw `function_call` names
`exec_command`; `item/commandExecution/outputDelta` frames carry the stdout,
read as `tool_call_progress`
([item-detail tests](../../tests/codex/codex-item-detail.test.ts)).

**Reasoning:** `thread/start` sends `experimentalRawEvents: true`, which adds
`rawResponseItem/completed` frames; `reasoning` events come only from those
(`item/started|completed` reasoning items carry no event). The generated
protocol schema (`codex app-server generate-json-schema`, [env] 0.154.0)
lists the flag on neither `ThreadStartParams` nor `ThreadResumeParams`, yet on
`thread/start` it yields raw frames: each turn opens with the raw `message`
items codex sent (developer skills/plugin instructions, the user prompt),
then reasoning, `function_call`, `function_call_output` and assistant message
items. On `thread/resume` the flag is inert, so a resumed stream has no
`reasoning` events (its reasoning items have empty summary and content). On
`gpt-5.3-codex-spark` every reasoning step is an `item/started` +
`item/completed { type: "reasoning", summary: [], content: [] }` pair plus
one raw reasoning item with empty `summary` and an `encrypted_content`, read
as `reasoning { kind: "redacted" }`; no plaintext reasoning appeared in any
live run (`reasoningEffort: "medium"`, `reasoningOutputTokens` > 0).
[Reasoning tests](../../tests/codex/codex-reasoning.test.ts),
[projection][oar-projection].

**Native children (nested):** the pinned `collabAgentToolCall` schema carries
`senderThreadId`, `receiverThreadIds`, and `agentsStates`; `subAgentActivity`
identifies a thread/path; the rolling guide documents `collabToolCall` with
different fields instead. Claude's `parent_tool_use_id` is not Codex's
linkage. OAR records notifications of other thread ids as child-session
records (`sessionId` is the child thread, a `graph()` node) and adds a
`tool_call` edge from the sender (`senderThreadId`, else the thread that
reported the item) to each `receiverThreadIds` / `agentThreadId` entry that
is not the sender. Lineage (an edge) stays distinct from observation (a
node), and no edge is fabricated. `agentPath` stays `[]` on every record:
attribution is `nested` (child session ids). The first item frame naming a
pair in this stream carries
`session_linked { parent, child, via: "tool_call" }`, so `graphOf(records)`
and replayed usage agree with the live session. Later items retain their
native lineage but do not repeat the edge event. Also, `item/completed` for a `subAgentActivity` about the reporting
thread's own child is a task event with the child thread as task id (and as
`childSessionId` on `task_started`): `started` → `task_started` (the
`agentPath` as description), `completed` → `task_ended` completed,
`interrupted` → `task_ended` stopped ([env] 0.149.0 to 0.158.0, `completed` on
0.158.0; [tasks][oar-tasks], [task views](../spec/subagents.md#tasks)).
`interacted` emits no task event: in upstream `openai/codex` (`main` at
`a2919f47`, `multi_agents_v2/message_tool.rs`), MultiAgentV2 `send_message`
(`QueueOnly`, which queues mail without starting a child turn) and
`followup_task` (`TriggerTurn`) emit the identical `interacted` item with no
wire distinction. A previously ended child task therefore reopens with
`task_updated` (`status: "running"`) only when the child thread itself emits
`turn/started` (that `task_updated` rides on the child's `turn/started` frame;
`tasksOf` / `reduceTaskState` retains the parent `sessionId` from `task_started`
or persisted `TaskState`, and a standalone post-resume fold adopts the parent
`sessionId` when `task_ended` arrives; after `thread/resume`, reopening an
unstarted child requires a parent `interacted` with a path-proven parent before
the child's `turn/started`). A subagent that messages a sibling
or the root reports `subAgentActivity` (`interacted`) on its own thread too
(0.158.0: alpha's `interacted /root/beta`, gamma's `interacted /root`); that
item stays on its frame and changes no task and no edge. Whether the item is
about the reporter's own child is decided by the recorded `started`, else by
the parent of its `agentPath`, else taken to be the reporter's
([#65](https://github.com/botiverse/oar/pull/65)).

On the wire, with `multi_agent` enabled ([env]; the item vocabulary differs
by build):

- Child notifications arrive on the parent's connection; the projection
  derives the child session and exactly one root → child edge (0.149.0: 3/3
  runs of `codex-child-threads.ts`; 0.154.0: live-contract `subagent`). No
  child `thread/started` is sent (the root's carries `parentThreadId: null`);
  the child first appears as `thread/status/changed` (idle → active → idle)
  with its own `threadId`, on 0.154.0 before the spawn item names it, so the
  graph node precedes the edge. The child then emits its own `warning`,
  `mcpServer/startupStatus/updated` ×4, `turn/started`, items,
  `rawResponseItem/completed` (raw events are on for the child),
  `thread/tokenUsage/updated` ×2, `turn/completed`.
- 0.149.0 emitted `subAgentActivity { kind: "started", agentThreadId:
  <child>, agentPath: "/root/<name>" }` (the edge source) plus
  `collabAgentToolCall { tool: "wait", status: "inProgress" → "completed",
  senderThreadId: <root>, receiverThreadIds: [] }`; the child emitted
  `subAgentActivity { kind: "interacted", agentThreadId: <root>, agentPath:
  "/root" }` once, which adds no edge and no task event because it names
  the parent.
- 0.154.0 (Spark, `multi_agent` stable/on, `multi_agent_v2` off) emitted only
  `collabAgentToolCall` (`tool: "spawnAgent"` and `"wait"`; no
  `subAgentActivity`, no `collabToolCall`) with `senderThreadId` (root),
  `receiverThreadIds` (`[]` on the spawn `item/started`, the child id on its
  `item/completed` and on both `wait` frames), `agentsStates` keyed by child
  id (`pendingInit` → `completed` with the child's final message), `prompt`,
  `model`, `reasoningEffort`. The edge derives from the spawn completion; the
  `wait` frames repeat it and `graph()` holds one edge. Spark discovers the
  collaboration tools through a `tool_search_call` (namespace
  `multi_agent_v1`) before the raw `spawn_agent` / `wait_agent`
  `function_call` items.
- `thread/tokenUsage/updated` arrives for both threads, each cumulative for
  its own thread; the child's stays in the child session's records, out of
  the root `usage()` (0.154.0: root 66290 in / 761 out after the turn, the
  child's cumulative 27317 kept apart).
- The child's `turn/completed` can precede the root's or never arrive; the
  root's own `turn/completed { status: "completed" }` came every time, its
  `wait` item completing on the child's message. `awaitTurnEnd` and the
  `model` / `usage` / `contextUsage` folds therefore scope to the root
  session ([fold tests](../../tests/observe-folds.test.ts)).
- No `toApp` request arrived during a sub-agent turn. Child-thread control
  is limited to [`stopTask`](#native-task-control).

[Item schema][item-schema], [guide][guide],
[child-thread probe](../../experiments/codex-child-threads.ts),
[replay tests](../../tests/replay/codex-projection.test.ts).

### Service tiers

`SessionOptions.serviceTier` is sent on `thread/start` or `thread/resume`,
never `turn/start`. By default, the open reply's `serviceTier` must match before
OAR returns a session. With `SessionOptions.serviceTierFallback: "default"`, an
explicit `serviceTier: null` report (projected as `default`) is accepted on
`thread/start`, `thread/resume`, and `thread/fork`, and `Session.serviceTier()`
immediately reports `default`. Without `serviceTierFallback: "default"`,
custom-provider or account-level drops to `default` stay strict and fail the
open. The native `fast` alias is **not** accepted as equivalent even with
fallback: 0.161.0 reports `priority`, so requesting `fast` fails with both
names. Use the model catalog's native ID. Named substitutions, absent reports,
and RPC errors (including unknown IDs codex rejects) still fail the open.
Provider-side restrictions can still fail a later turn.

The explicit opt-out `default` clears any special tier and is accepted even
though it is not a catalog entry. Native null is also a report of no tier,
projected as `default`; an absent field supplies no evidence. Open replies
and `thread/settings/updated` produce `service_tier` events for
`Session.serviceTier()` and `SessionView.serviceTier`.

On **0.164.0, omitting the tier on resume preserves the saved tier**. A
priority thread resumes on priority; after an explicit flex turn, even
changing config to `service_tier = "priority"` leaves an omitted resume on
flex. A new thread still takes the current configuration. Explicit
`default` clears the tier and removes the provider request field. Priority
and flex reach Responses requests as `service_tier: "priority"` and
`"flex"`. OAR follows that native choice and reports the effective tier;
omission is not a request to clear it.

This changed from 0.163.0, where omitted resumes used current config,
matching the earlier [0.161.0 observation](../../experiments/service-tier-2026-10-08.md).
The [before/after comparison](../../experiments/runtime-version-checks/2026-10-23.md#codex-01640-resume-preserves-the-saved-tier)
and [upstream change](https://github.com/openai/codex/pull/55923) establish
the boundary. The current [vendor test](../../sea-trial/vendor/service-tier.vendor.test.ts)
checks saved-tier resume, new-thread configuration, explicit overrides and
all six provider requests with a real executable and scripted provider.

### Models, instructions, and context

**Model (mapped):** `model` on open selects the model for `thread/start` /
`thread/resume`; `model()` folds the open reply's `model` event (the runtime's
readback, available at open), and a readback differing from an explicit
request fails the open with
[`ModelConfirmationError`](../spec/runtime-matrix.md#model-confirmation-failures)
(`codex <method> kept model <readback> although <requested> was requested`).
An answer that carries no model string opens when a model was requested;
`Session.model()` stays null, as the
[shared policy](../spec/runtime-matrix.md#model-confirmation-failures)
records for Codex (a missing readback is not refused).
Its `requested` and `reported` fields retain those values; no
`catalogSelectorIds` is added because this check does not enumerate models.
An unknown model opens: `thread/start` reads the
slug back (`model: "oar-no-such-model-xyz"`) with a `warning` "Model metadata
… not found"; the first `turn/start` is accepted, then
`thread/status/changed { type: "systemError" }`, an `error` notification and
`turn/completed { status: "failed" }` give `turn_ended` failed with reason
`failed: {"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The
'oar-no-such-model-xyz' model is not supported when using Codex with a
ChatGPT account."}}`, class `invalid_request` (live-contract `bad-model`;
[readback probe](../../experiments/session-model-readback.ts)).

[env] Codex 0.165.0 reports a provider `404 model_not_found` as the named
`codexErrorInfo: "modelNotFound"` in both its `error` notification and failed
`turn/completed`. OAR maps that explicit value to `model_unavailable`
([#503](https://github.com/botiverse/oar/pull/503)). The HTTP status is
absent in the native report, so OAR leaves `status` absent. The older
transport variant with `httpStatusCode: 404` still maps to the same class
and retains its reported status. The
[failure-class vendor test](../../sea-trial/vendor/failure-classes.vendor.test.ts)
saves a separate trace for every Codex error case, including incomplete runs,
distinguishing a missing native completion from an incorrect projection. One
Windows 0.165.0 unknown-model run (2026-10-28) reached the test deadline
without a retained case trace; its cause and completion behavior are
unconfirmed, and the regression passed afterwards.

**Effort (mapped):** `session.effort().value` reports the thread setting
Codex confirmed. On a new thread OAR passes `SessionOptions.effort` as
`config.model_reasoning_effort` on `thread/start`. The reply's
`reasoningEffort` supplies the open frame's `effort` event.

**The provider request can differ even for a listed level.** With Codex
0.177.4 on Linux and a local Responses provider, the native reply and OAR
both reported the selected level in all 75 new sessions. The first
request's `reasoning.effort` depended on the model.

| Model | Selected and reported | First request |
| --- | --- | --- |
| `gpt-5.5` | `high` | `high` |
| `gpt-6.3-astra` | `ultra` | `xhigh` |
| `gpt-6-sol` | `ultra` | `max` |
| `gpt-6.3-astra` | `persistent` | `disabled` |
| `gpt-5.1`, `oar-test-unknown-343` (absent from the picker) | `ultra` | `medium` |

The first four pairs appeared in `model/list`. For the value sent in a
specific request, inspect `reasoning.effort` at the provider. The client
metadata in these same requests reflected the thread setting. These
observations do not predict a fallback or establish how much reasoning
occurred. In particular, `disabled` describes one request field only.
[All 69 listed pairs and six other cases](../../experiments/codex-effort/README.md).

OAR omits the effort override on resume. On Codex 0.155.1, passing
`config` on `thread/resume` rebuilt the thread's settings from `config.toml`.
In a live run a `gpt-6-luna` thread resumed without `model` came back as
`gpt-6-astra`. A later plain resume with no turn between still answered
with the configured model ([experiment](../../experiments/effort-channels.ts),
[vendor test](../../sea-trial/vendor/effort.vendor.test.ts)).

Instead, OAR reads the resumed level from the reply. If it differs from
the requested level, OAR sends `thread/settings/update {threadId, effort}`
through the experimental API. Codex answers `{}` and pushes
`thread/settings/updated {threadSettings: {model, effort, ...}}`, read as
`model` and `effort` events. In a live run on 2026-09-29, `thread/resume`
reported `gpt-6-luna` / `low`, the pushed settings `gpt-6-luna` / `medium`,
and the rollout's `turn_context` recorded `low`, then `medium`. On
codex-aimock, `gpt-5.5` sent `low` over two turns and `high` after a
resume asking for it.

OAR refuses the open when a start reply keeps another level (`codex
thread/start kept effort medium although effort low was requested`), or when
the resume update is refused, unconfirmed within 10 s, or pushes another
level. Without an explicit effort, `thread/start` reports the configured
`model_reasoning_effort` if set. Otherwise it answers `reasoningEffort: null`
(the model default applies) and yields no `effort` event. A resume with no
effort reported the thread's last level and model in a live run (`medium`
although `config.toml` said `model_reasoning_effort = "low"`).

An open can succeed even when a provider will reject the level. In an
earlier live run Codex echoed `oar-no-such-effort` as `reasoningEffort`
and forwarded it. The provider refused the first turn (`turn_ended`
failed, `invalid_request`: "[ReasoningEffortParam] [reasoning.effort]
[invalid_enum_value] Invalid value: 'oar-no-such-effort'. Supported values
are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.").

OAR sets effort on the thread because Codex can start a queued turn
without a per-turn `turn/start {effort}` ([env] 0.155.1). Between-turn live
changes use `Session.configure` ([live configuration](#live-configuration)).
[Open request and read-back][oar-open], [unit test](../../tests/codex/codex-session-effort.test.ts).

**Instructions:** `systemPrompt` maps to `baseInstructions` (replaces codex's
base prompt) and `appendSystemPrompt` to `developerInstructions` (appended as
a developer message). For each open, cold resume and fork with an append, OAR reads
`developer_instructions` from native `config/read` for the session cwd. It sends
the configured text followed by the host text in the one developer slot. An
omitted append leaves the slot to Codex. `instructions` / `userInstructions` are silently
ignored by `thread/start`. Cwd and the process environment overlay are
forwarded. Requested and effective configuration remain distinct.
On an open thread, the append reached the model as developer text after
manual and automatic compaction and across collaboration-mode changes
([env], 0.170.0 and 0.171.0, local summarization and scripted remote-v2).
Catalog mode text takes precedence over the instruction nested inside
`collaborationMode.settings`. [Provider requests and native sources](../../experiments/codex-instruction-retention/README.md).

On resume (Codex 0.166.0), a supplied `systemPrompt` (`baseInstructions`)
applies immediately, and an omitted one keeps the saved replacement, after
compaction too. On a cold resume or fork (0.171.0), the first request still carries the saved
append. At the next compaction a supplied `appendSystemPrompt` replaces it.
Omitting it restores the new-session default. **Pass the current append on
every resume and fork** when it must stay in effect. [Reopen evidence](../../experiments/codex-instruction-retention/README.md#cold-resume-and-fork). Codex applies the composed developer text at its native compaction boundary.
`Runtime.resumedSessionOptions` declares replacement as `immediate` / `saved`
and append as `next_compaction` / `saved_until_compaction`.

The [raw-request regression](../../sea-trial/vendor/resume-system-prompt.vendor.test.ts)
checks both before and after native automatic compaction (triggered by
scripted token usage through the local Responses provider) and requires the
native compaction start/end records. Remote compaction under a ChatGPT login
has only source evidence ([manual compaction](#manual-compaction)); the
declaration keeps that evidence limit. The earlier
[pre-compaction evidence](../../experiments/runtime-version-checks/2026-10-23.md#resumed-system-prompts)
was incomplete and does not justify refusing an append on resume.
[Vendor test](../../sea-trial/vendor/codex.vendor.test.ts).

**Model listing:** `listModels` opens a bounded app-server connection and
paginates `model/list`. With no `cwd` and no relocated Codex home, it returns
before the app-server has finished stopping
([native reader deadlines](../spec/orientation.md#native-reader-deadlines)). `model` is the selectable identity, `displayName` is
presentation, hidden entries are omitted, and reasoning levels plus
`serviceTiers[].id` / `defaultServiceTier` come from that same native picker.
`effortLevels` preserves the order of `supportedReasoningEfforts[].reasoningEffort`.
When any level supplies text, `effortDetails` pairs those same IDs with native
descriptions and any display names. On 0.177.3 the app-server returned
descriptions without display names. Only GPT-6.3 Astra in the observed catalog
offered `persistent`. The adapter has no fixed list of levels.

OAR also reports `serviceTierDetails` in the same order as `serviceTiers`,
mapping each native tier's `name` to `displayName` and retaining its
`description`. Missing text stays absent. Duplicate IDs retain the first
entry, matching the existing ID menu. A
[synthetic two-tier response](../../tests/codex/codex-list-models.test.ts)
covers `priority` and `ultrafast`, including an absent description; it does
not claim either tier is available to a particular account.
It does not read deprecated `additionalSpeedTiers`. No tier is invented for
`default`: that is the separate explicit opt-out. The entry marked `default`
is the model a session with no `model` runs on: the one codex's
configuration sets for `ListModelsOptions.cwd` (`config/read`, user and
project config) when it is listed, or the catalog's `isDefault` when none is
configured; a configured model that is not listed marks nothing. Likewise,
`defaultEffort` reconciles `config.model_reasoning_effort` from that same
`config/read` for `ListModelsOptions.cwd`: when configured, it overrides each
model's catalog `defaultReasoningEffort` if present in that model's
`effortLevels` and omits `defaultEffort` when not supported by `effortLevels`;
when unset, each model keeps its catalog `defaultReasoningEffort`.
[Model listing][oar-models], [regressions](../../tests/codex/codex-service-tier.test.ts).
An explicit static catalog has different update costs for running sessions
and fresh queries ([idle model catalog refresh](#idle-model-catalog-refresh)).

An empty `CODEX_HOME` without credentials still returns the built-in fallback
catalog: with Codex 0.161.0, `account/read` reported no account and OAR returned
`ok` with eight models. This lister does not return `unauthenticated`; listing
success is not evidence that the account can run those models. Startup, RPC,
malformed-response and timeout failures remain errors rather than empty lists.

Compared with `codex debug models` on 0.161.0 (2026-10-09, both commands
under the same configuration), `model/list` returned the same seven visible IDs
under an existing login, and from an empty home the same eight IDs in a
different order. This promises no identical
catalogs across future versions or other providers
([comparison and reproduction](../../experiments/service-tier-2026-10-08.md#model-catalog-comparison-2026-10-09)).

**Context (mapped):** native usage separates `total`, `last`, and nullable
`modelContextWindow`. Each `thread/tokenUsage/updated` frame carries a
`usage` event: `context` = `last.totalTokens` (the last model call's input,
cached tokens included, plus its output: what the context holds once the
reply is in) against `modelContextWindow` with a rounded `percent`; `tokens`
= `total` input/output, with `total.cachedInputTokens` as `cacheRead` and
`total.cacheWriteInputTokens` as `cacheWrite`, and
`total.reasoningOutputTokens` as `reasoning`, less a resume's baseline so
they count from when this Session opened
([resume](#connection-session-creation-and-resume)). Reasoning is already
inside `outputTokens`; it is never added to output again. A missing native
field remains absent and a reported zero stays zero. The
[native regression](../../sea-trial/vendor/reasoning-tokens.vendor.test.ts)
feeds nonzero provider counts through a real app-server, including resume
and JSON replay. Both cache parts are already part of `inputTokens`: codex-api
`sse/responses.rs` at the pinned commit fills them from the Responses API's
`input_tokens_details.cached_tokens` / `cache_write_tokens` (its test: input
100 = read 40 + write 60). Live 0.154.0 read 32512 of 44166; codex-aimock on
0.160.0 reports both as 0, kept as 0. A codex without the write field
(before openai/codex#33454) yields `cacheRead` only
([spec](../spec/attribution.md#cache-reads-and-writes)). `last.totalTokens` is
codex's own occupancy reading (`TokenUsage::tokens_in_context_window` returns
`total_tokens`, and the TUI status card reads it off `last_token_usage`;
`protocol/src/protocol.rs` at [`4f39251a`][native-source]); codex's displayed
percent also subtracts a 12k `BASELINE_TOKENS`, which OAR does not. Without
`last` (older builds) occupancy is unknown: the cumulative input stands in as
`tokens` with window and percent null, so the cumulative total is never read
against the window; when only the window is absent, `tokens` is `last`'s and
window and percent are null. `contextUsage()` and `usage()` fold these
events, scoped to the root session.

The figures diverge live: over three one-word turns `total.inputTokens` grew
12661 → 28404 → 44166 while `last.totalTokens` stayed 12684 → 15749 → 15768
(`last.inputTokens` 12661 → 15743 → 15762) against a 121600 window;
`contextUsage()` reads about 11 % (13597 / 121600 after a basic turn) while
`usage()` climbs per turn (live-contract `multi-turn`, `basic`;
[replay test](../../tests/replay/codex-projection.test.ts)). One notification
arrives per model call, so a tool turn reports twice.
`account/rateLimits/updated` follows each model call and has no event ([env]
0.154.0: `limitId: "codex"`, `planType: "pro"`, primary 300-min and secondary
10080-min windows, reflecting the thread model's own windows: a Spark thread
reported 0-4 % / 0-2 % while the account's main Codex weekly window stood at
88 %). [Thread schema][thread-schema], [usage projection][oar-token-usage].
A named usage-limit failure (`codexErrorInfo: "usageLimitExceeded"`) remains
`quota`. Its error carries no reset field. Native 0.169.0 and 0.169.1 send
an exhausted account window before a normal HTTP-429 failure; OAR attaches
that reset only from the current observed root turn, before its terminal
error, when all exhausted windows agree. It clears this state at turn
boundaries and compaction, and disables account-update attribution once
child-thread or collaboration activity appears because the notification
has no thread ID. Earlier turns and separate account reads never supply a
failure reset.

An HTTP-400 error preserves the provider's JSON body under
`codexErrorInfo: "other"`, including a remote-compaction prefix. OAR reads
that body's `error.type` or `error.code` and numeric `error.resets_at` (Unix
seconds): a structured quota body yields `quota` with its reported reset.
A streamed `response.failed` usage-limit error loses its JSON before
reaching OAR and stays `unknown`, even with an exhausted account window.
Compaction can omit the failed response's rate-limit update; OAR does not
attach its earlier snapshot or parse the local time in the error sentence.
A host can request fresh `accountUsage()` windows separately. See the
[native controls](../../experiments/codex-quota-errors/README.md) and
[reset contract](../spec/runtime-matrix.md#when-a-limit-resets).

**Compaction:** a `contextCompaction` item yields `compaction_started` on
`item/started` and `compaction_ended` (completed, no trigger) on
`item/completed`; the deprecated `thread/compacted` notification (schema:
"Deprecated: Use ContextCompaction item type instead") ends an open compaction
only when the item did not already, which the projection's `compacting` flag
tracks [env 0.154.0 schema; not yet reached live]. Native manual compaction
(`thread/compact/start`) is [`compact()`](#manual-compaction); instruction
survival through automatic compaction is under
[instructions](#models-instructions-and-context).

### Live configuration

`Session.configure({ model?, effort? })` is present on Codex `>= 0.133.0`
sessions; older or unreported versions omit the member. It sends one
`thread/settings/update { threadId, ... }` while the session is idle without a
turn, queued input, goal, compaction or another configure, waits for the root
`thread/settings/updated` push, and answers `accepted` only when its
`threadSettings.model` / `effort` confirm the requested values. The push is
recorded as a frame with the ordinary `model` / `effort` events before the
configure response. `effort: null` is rejected `unsupported`: Codex treats
`null` as omitted and cannot clear a thread's explicit effort override. A
request whose fields already match the session's confirmed non-null root
model and effort is accepted when Codex replies without a push. An RPC error
or mismatched report answers `rejected` (`runtime_refused`); a missing push
within `CODEX_SETTINGS_REPORT_MS` answers `rejected` (`error`), unless the
app-server exited or the session was disposed, which settles as
`runtime_exited` / `disposed`. A busy session answers `rejected` (`busy`)
without sending the update; prompt, queue and compaction are refused `busy`
while a configure is in flight, and a held ephemeral queue drains once it
finishes ([contract](../spec/configure.md),
[unit](../../tests/codex/codex-configure.test.ts),
[vendor](../../sea-trial/vendor/codex-configure.vendor.test.ts)).

### Tools, permissions, and client callbacks

App-server supports native policy plus server requests for command/file/permission
decisions, user input, MCP elicitation, and experimental dynamic tools. OAR
records each server request as a `toApp` request record and refuses it at once,
except [MCP elicitations with a handler](#mcp-elicitation),
`item/tool/requestUserInput` held for `Session.answerQuestion` under
`SessionOptions.userQuestions: "host"` (`>= 0.107.0`, [below](#user-questions))
and command, file-change, permission and MCP tool approvals held for
`Session.answerApproval` under `SessionOptions.approvals: "host"`
([below](#approvals), [mapping](#high-level-mapping-to-oar)). By default it sets
`approvalPolicy: "never"` on `thread/start`, `thread/resume`, and `thread/fork`,
and launches with `-c sandbox_mode="danger-full-access"`, the only seam that
governs codex's exec tool on new threads (`thread/start.sandboxMode` does not;
pinned on a real login). On `thread/resume` and `thread/fork`, Codex restores a
rollout's persisted unnamed permission profile (such as `readOnly` or
`dangerFullAccess`) ahead of CLI `-c sandbox_mode=...`, so OAR also sends the
selected `sandbox` (`OAR_CODEX_SANDBOX ?? "danger-full-access"`) on
`thread/resume` and `thread/fork` whenever `OAR_CODEX_SANDBOX` is not
`"inherit"` and host `launchArgs` do not override sandbox. `OAR_CODEX_SANDBOX`
can be set per session via `SessionOptions.env` (with `null` clearing an
inherited value back to the default) or process-wide via `process.env`, and
`OAR_CODEX_SANDBOX=inherit` skips both the CLI and RPC sandbox overrides while
keeping `approvalPolicy: "never"`.

When OAR selects `read-only` and no host sandbox argument overrides it,
`thread/start`, `thread/resume` and `thread/fork` must confirm
`sandbox.type: "readOnly"`, `sandbox.networkAccess: false` and the requested
approval policy (`never` by default, `on-request` with the `user` reviewer for
explicit approvals).

With `OAR_CODEX_SANDBOX=workspace-write`, omitted `approvals` and no host
sandbox override or native permission inheritance, the same three replies
must confirm `approvalPolicy: "never"` and either `workspaceWrite` or
`readOnly` (a possible Windows fallback). Workspace network access remains
configurable. Missing or conflicting evidence fails the open before a session
is returned. These checks cover the native sandbox report only. MCP servers
and the tools available to the model are configured separately.

<a id="user-questions"></a>
`SessionOptions.userQuestions: "host"` launches with
`-c features.default_mode_request_user_input=true` (under development and off
by default in 0.172.0), so `request_user_input` works in Default mode and sends
`item/tool/requestUserInput`. A choice goes back as its label and free text as
`user_note: <text>`, the marker in Codex's own binary; the model receives the
answers verbatim. Declining is `{ answers: {} }`. An interrupt is followed by
`turn/completed` (`interrupted`) and then `serverRequest/resolved`. A question's
own `autoResolutionMs` also ends it that way (reasoned from the schema, not
run). `isSecret` answers are sent as given and recorded as `[redacted]`. [env]
0.105.0 ignores the feature, 0.106.0 asks but sends no `serverRequest/resolved`,
0.107.0 and later sampled versions (0.111.0, 0.118.0, 0.145.0, 0.172.0) do
both: the floor is 0.107.0 ([probe](../../experiments/user-questions-2026-11-25.md)).

<a id="approvals"></a>
`SessionOptions.approvals: "host"` holds command, file-change, permission
and MCP tool approval requests for `Session.answerApproval`. Both explicit values
(`"host"` and `"decline"`) take precedence over `nativePermissions: "inherit"`
and open a non-bypass policy: `approvalPolicy: "on-request"` and
`approvalsReviewer: "user"` on `thread/start`, `thread/resume` and
`thread/fork`, with `-c sandbox_mode="workspace-write"` (also sent as RPC
`sandbox` on resume/fork). With explicit approvals `OAR_CODEX_SANDBOX=read-only`
tightens the sandbox to `read-only`; other values cannot widen it to
`danger-full-access`. The open reply is read back: when it carries
`approvalPolicy`, `approvalsReviewer` or `sandbox`, a reply that does not
report `on-request` with the `user` reviewer, or reports `dangerFullAccess`
when `launchArgs` did not override sandbox, refuses the open. `"decline"`
answers every request at once with Codex's native refusal (`decline` for
commands, file changes and MCP confirmations, an empty permission profile) and exposes no
`answerApproval`; omitted `approvals` keeps `approvalPolicy: "never"` and the
existing full-access default.

Codex sends both tool confirmations and ordinary MCP elicitations through
`mcpServer/elicitation/request`. In host mode OAR holds an empty object form
marked `_meta.codex_approval_kind: "mcp_tool_call"` with a server and tool name.
`approvalOf` exposes the qualified `mcp__<server>__<tool>` name and
`_meta.tool_params`. A host can select `accept`, `decline` or `cancel` by ID,
or use `allow_once`, `reject` or `cancel` respectively. Acceptance sends
`{ action: "accept", content: {} }` with no persistence metadata. Ordinary
`form` and `url` requests default to `decline` and can go to the separate
[MCP elicitation handler](#mcp-elicitation). `openai/form`, `openaiForm` and
`openai/userVerification` device-attestation requests (which upstream restricts
to first-party host-owned App connectors and requires a hardware P-256 ECDSA
biometric `UserVerificationProof` over `challenge` to accept) receive an
immediate `decline` and are never routed to `Session.answerApproval`;
`appRequestText` reads `message` when present and falls back to `title` or
`description` for `openai/userVerification` records. Verified on
Codex 0.175.0 and 0.180.0 with a [local MCP tool](../../sea-trial/vendor/codex-mcp-approvals.vendor.test.ts).

With `"host"`, `Session.answerApproval(requestId, decision)` maps to Codex's
native decisions: `allow_once` selects `accept` (only when
`availableDecisions` offers it), `reject` answers `decline`, `cancel` selects
`cancel` when offered, and `option` accepts one exact string decision from
`availableDecisions` (for example `acceptForSession`). Real 0.177.4 sends
`availableDecisions: ["accept", {"acceptWithExecpolicyAmendment": …},
"cancel"]` for an escalated command but accepts `decline` (the default
refusal path OAR already sends); object decisions are not exposed as option
IDs. For `item/permissions/requestApproval`, `allow_once` grants the requested
profile with `scope: "turn"`, `reject` and `cancel` answer with an empty
profile and `scope: "turn"`, and `option` is refused. `approvalOf` reads
command, file-change and permission requests: the action's title, kind,
`itemId` as `toolCallId`, native input and the string decisions on offer,
keeping Codex's native decision string as both `optionId` and `kind` without
synthesized labels. Codex withdrawal (`serverRequest/resolved`) records
`app_request_cancelled`; `turn/completed` closes that `(threadId, turnId)`'s
pending approvals on its own frame, so a later answer reports
`already_resolved` and the trailing `serverRequest/resolved` adds no duplicate
cancellation. Child-thread approval requests and answers carry the child
`sessionId` (and the turn `spanId` on the request). A duplicate answer reports
`already_resolved`, exit `runtime_exited`, and disposal `disposed`. Verified
on Codex 0.177.4 with the scripted provider
([vendor](../../sea-trial/vendor/codex-approvals.vendor.test.ts),
[unit](../../tests/codex/codex-approvals.test.ts)).

Unless explicit `SessionOptions.approvals` takes precedence, `nativePermissions: "inherit"` overrides this per session: OAR
omits `-c sandbox_mode=...`, `approvalPolicy`, and `sandbox` on `thread/start`,
`thread/resume`, and `thread/fork` (winning over `OAR_CODEX_SANDBOX` in
`SessionOptions.env` or `process.env` for that session). On `thread/start`, Codex reads `sandbox_mode`,
`approval_policy`, and `approvals_reviewer` from `CODEX_HOME/config.toml` (or
`~/.codex/config.toml`) and CLI `launchArgs`; on `thread/resume` and
`thread/fork`, Codex follows its native precedence (persisted rollout
permissions ahead of `config.toml` and CLI `-c`). Supply
`nativePermissions: "inherit"` again on resume and fork; omission restores
OAR's default bypass (`OAR_CODEX_SANDBOX ?? "danger-full-access"`, sent via both
`-c sandbox_mode=...` and `sandbox` on `thread/resume`/`thread/fork`, plus
`approvalPolicy: "never"`). The launch choice is not recorded, and any defined
value other than `"inherit"` is refused with `UnsupportedOptionError` on
`nativePermissions` before spawning. Host `launchArgs` overriding sandbox
(`-c sandbox_mode=...`, `-s`/`--sandbox`, `--full-auto`, etc.) suppress OAR's
RPC `sandbox` field and keep CLI precedence on `thread/start`, though on
`thread/resume` Codex still restores persisted `readOnly`/`dangerFullAccess`
rollout profiles ahead of CLI `-c` overrides.

**Repository trust is persistent under write-capable bypass modes.** On Codex
0.174.0, opening a session in a Git worktree with the default
`sandbox_mode="danger-full-access"` writes `[projects."<repository root>"]`
with `trust_level = "trusted"` to `CODEX_HOME/config.toml`, even when the
caller opens and disposes without sending a prompt. The key is the main Git
root, not necessarily `cwd`: opening a nested directory or a linked worktree
writes the same root. An existing explicit `untrusted` entry stays unchanged.
Repeating the open with `-c projects."<cwd>".trust_level="trusted"` does not
suppress the write. A non-Git directory and `OAR_CODEX_SANDBOX=read-only`
produced no `config.toml` in the same isolated-home probe, but explicit
`workspace-write` also wrote the trust entry.

`nativePermissions: "inherit"` follows the native configuration rather than
suppressing that write: a fresh inherited home stayed unchanged, while
inheriting `workspace-write` or `danger-full-access` wrote it. Hosts that must
leave the user's own configuration untouched should use a separate
`CODEX_HOME`, which isolates the write even when the session needs write
access. A CLI `-c` override does not make the trust session-local.

Without explicit `approvals`, inheriting native approvals does not add an interactive approval channel: when
`config.toml` selects Codex's own reviewer (`approvals_reviewer = "guardian_subagent"`
or `"auto_review"`), Codex settles requests natively; any approval request that
still reaches the client (for example `approval_policy = "on-request"` with
`approvals_reviewer = "user"`) is recorded as `toApp` (`app_request`) and
immediately declined (`app_answered`) by `codexServerRequests` so the turn
continues without hanging
([stream tests](../../tests/codex/codex-session-stream.test.ts),
[native refusal](../../sea-trial/vendor/codex-runtime-requests.vendor.test.ts),
[native permissions](../../sea-trial/vendor/codex-native-permissions.vendor.test.ts)).

On Windows without Codex's Windows sandbox enabled, `workspace-write`
becomes `read-only` (the open reports `readOnly`) under the native
[`effective_sandbox_mode` rule](https://github.com/openai/codex/blob/rust-v0.162.1/codex-rs/config/src/config_toml.rs#L821),
on new and resumed sessions alike and whatever the
[additional directories](#additional-directories)
([evidence](../../experiments/additional-directories-2026-10-11.md)); OAR
does not override this fallback.

A `fileChange` item carries `changes: [{path, kind, diff}]`, the same on
`item/started` and `item/completed`: `path` absolute, `kind` `{type: "add"}`,
`{type: "delete"}`, or `{type: "update", move_path}`, where `move_path`
(snake case) is `null` unless the update renames the file and then the
target's absolute path. The list came sorted by path, not in the patch's
order. The model's `apply_patch` sent through `exec_command` as a heredoc
arrives as this item, not as a `commandExecution` [env 0.160.1, scripted
provider: [recording](../../tests/replay/fixtures/codex-file-change.raw.jsonl)].
`tool_call_started.input` is the `changes` array as JSON. `classifyTool`
reads it as one `edit_file` whatever kinds the changes have; its `paths` are
each change's `path`, a rename's `move_path` right after its source, each
path once, and `detail` is the first of them
([test](../../tests/replay/tool-activity.test.ts)).

On a successful completion, `tool_call_ended.fileChanges` and the session
view's tool part carry each native path and its kind (`added`, `modified`,
`deleted`, or `unknown` for an unfamiliar kind). A move is one modification
with its source path and `moveTo` destination. Failed and declined patches
supply no applied changes. Codex 0.160.1 and 0.169.0 reported all four
operations in a scripted patch. From the first verified version,
`sessionCapabilities(installation).fileChanges` advertises this detail.

OAR projects command execution, file changes, MCP calls, web search and
sleeps ([outcomes](#tool-call-outcome-reporting)), but exposes no tool registration,
dynamic-tool execution callback or MCP management. Host tools reach codex
as a [session MCP server](#session-mcp-servers).

Codex 0.162.0 has no native notification for streamed tool arguments, so OAR
emits no `tool_call_input_delta` for it. Verified 2026-10-10 with
`codex app-server generate-json-schema --experimental --out <dir>`: among
84 server notifications, `item/mcpToolCall/progress` carries only
`itemId`, `message`, `threadId`, `turnId`; its message is MCP progress, not
argument text. `mcpToolCall` and `dynamicToolCall` items carry whole
`arguments` fields, and `commandExecution` carries the whole `command`.
Output deltas describe tool output, not input being generated.

Runtime-owned tools (MCP servers, skills, plugins) come from native
configuration, plus the session's own MCP servers
([below](#session-mcp-servers)). The inventories read them on their own app-server process:
`skills/list` and paginated `mcpServerStatus/list`, with tools explicitly
MCP-only (2026-09-16; [query contract](../spec/inventory.md),
[native probe evidence](inventory.md)). [Native interaction flows][approvals],
[transport][oar-transport], [projection][oar-projection].

### MCP elicitation

A tool can ask for input after the host has allowed the call. Register a
handler on the live session before prompting. For example, a host with a form
renderer and a URL confirmation dialog can use the following pattern.

```ts
import { experimentalCodexNative } from "@botiverse/oar/runtimes/codex";

experimentalCodexNative(session)?.setMcpElicitationHandler(async (prompt, signal) => {
  if (prompt.mode === "url") {
    const accepted = await confirmAndOpenUrl(prompt, signal);
    return { action: accepted ? "accept" : "decline" };
  }
  const content = await showAndValidateForm(prompt, signal);
  if (content === null) { return { action: "cancel" }; }
  return { action: "accept", content };
});
```

The host supplies both UI functions. Each `McpElicitation` includes
`requestId`, `serverName`, `message` and either `requestedSchema` for a form
or `url` for an HTTP(S) link. An empty form can ask for confirmation.
Validate inputs against the schema, show the server and destination before
opening a link, and return a decision even when the user dismisses the UI.
OAR never opens a URL. Accepting a URL communicates consent to proceed,
without reporting that authentication succeeded.

The handler only sees requests delivered by Codex. Use `approvals: "host"`
to let Codex ask for tool approval and answer marked confirmations with
`Session.answerApproval`. Registering a handler leaves launch policy unchanged.
The default policy can suppress requests before they reach OAR.

Pass `null` to restore automatic decline for future requests. A thrown or
rejected handler also declines. Withdrawal aborts the signal and discards late
answers. OAR sends accepted form fields to the runtime and retains only the
action in the response record. The original request and any subsequent tool
output can still contain sensitive data. Register again on a resumed session.
[Real CLI test](../../sea-trial/vendor/mcp-elicitation.vendor.test.ts).

### Session MCP servers

Codex 0.169.0 and 0.170.0 report startup per server before the first input.
Both can send the first model request while a server is still starting. In
a local provider control, holding `tools/list` for 6.5 seconds left that
tool out of the first request on both versions. Waiting for the named
server's native `ready` report included its tool on turn one, even when a
second server failed.

From 0.169.0, `sessionCapabilities(installation).mcpStartup` reports
`{ kind: "per_server", firstModelRequest: "may_start_pending" }`. Read the
latest reported states with `mcpStartupOf(session.records(), session.id)`.
A configured server that never reports stays unknown. A host waiting for it
must set its own time limit. Native startup messages with a
thread ID produce `mcp_server_startup` events with the server name and
`pending`, `ready`, `failed` or `cancelled`. A ready report covers startup;
tool filters and subsequent configuration can still change the catalog.

A host that needs specific servers on turn one can subscribe with
`session.events(observer, { cursor: { sessionId: session.id, afterSeq: -1 } })`.
The subscription replays startup reports and continues live without a gap.
Filter on the session ID and required names before submitting input. Hosts
choose how to handle a failed server, cancellation or session exit. OAR
leaves ordinary input available while optional servers start.

`SessionOptions.mcpServers` is the `config` override `mcp_servers` on both
`thread/start` and `thread/resume`, one table entry per server: stdio
`{command, args, env, enabled: true}`, http `{url, http_headers, enabled:
true}` ([open](../../packages/oar/src/runtimes/codex/open.ts)). Measured on
codex 0.160.1 against a scripted provider
([vendor test](../../sea-trial/vendor/mcp-servers.vendor.test.ts),
[recording](../../tests/replay/fixtures/codex-mcp-echo.raw.jsonl)):

- Both transports start (`mcpServer/startupStatus/updated` `starting`, then
  `ready`) and the model gets each server as one Responses `namespace` tool,
  `mcp__<name>`, its tools inside; a call must name that namespace beside
  the bare tool name (a flat `mcp__echo__echo` is answered "unsupported
  call: mcp__echo__echo"). aimock scripts only flat names, so the tests'
  provider proxy namespaces them (`namespaceMcpToolCalls` in
  [raw-capture](../../sea-trial/harness/raw-capture.ts)). The call is an
  `mcpToolCall` item whose result is the server's own text, so the server
  ran with the entry's `env` (stdio) or `http_headers` (http).
- A thread remembers none: resumed without the option, no server starts.
  Resumed with it, the servers start again and the thread kept its own
  model and effort (opened on `gpt-5.5` while config.toml says `gpt-5.1`;
  compare the live rebuild under an effort override in
  [models](#models-instructions-and-context), not re-checked on a login).
- codex merges config overrides into config.toml **field by field**, tables
  included, so the user's other servers stay and a server of the same name
  is merged into the user's entry: measured, a user `enabled = false`
  survived a session entry that did not set `enabled`, and a user `url`
  under a session `command` failed the open ("failed to load
  configuration: url is not supported for stdio"). OAR therefore always
  sets `args` (an array is replaced whole) and `enabled = true`: with the
  user's `echo` disabled and started with a bad flag, the session's `echo`
  started and was called, and the user's `userecho` was still offered. The
  user's other fields of that entry (more `env` keys, `env_vars`, `cwd`,
  timeouts, tool filters) still apply.
- The servers are nested under one `mcp_servers` key, not dotted
  `mcp_servers.<name>` keys, which a `.` in a name would split (`a.b`
  failed the open: "invalid transport"). A name outside codex's
  `^[a-zA-Z0-9_:@/.-]+$` opens the thread and then fails that server's
  startup ("Invalid MCP server name"), so OAR refuses it before starting
  codex. The five reserved names are refused on every runtime, codex
  included, although codex takes them
  ([refused session options](../spec/runtime-matrix.md#refused-session-options)).
- A stdio server gets codex's allowlisted environment (`HOME`, `PATH` and a
  few more; [subagents](../spec/subagents.md)) plus the entry's `env`, not
  `SessionOptions.env`.

The credentials reach codex only in the open request, which OAR does not
record; codex's frames name servers and their status, and a failing server's
`error` names no `env` or header value (0.160.1, a missing command and an
unreachable url). Every error the app-server client reports (codex's
message, the exit's stderr tail) passes a redactor that replaces each value
with `[redacted]` ([test](../../tests/codex/codex-session-mcp-servers.test.ts)).

Codex guarantees that [host-served tools](../spec/runtime-matrix.md#host-served-tools)
have finished discovery before the first prompt. For entries returned by
`serveMcpTools`, OAR sends `required = true` and a 30-second native MCP
startup timeout on new, resumed and forked threads. Codex itself waits during
open. If discovery fails or times out, the open rejects with the native
reason before a model request. Ordinary configured servers retain their native
startup policy. Tool filters and approval settings still apply. The in-process
server normally answers immediately. The first-turn echo was missing once in
[Linux CI](https://github.com/botiverse/oar/actions/runs/44910411500) without an
added delay. The held-list control above reproduced the omission and verified
that the native required setting waits for discovery.

A
running session keeps the tool set its servers listed at open and never
lists again after `notifications/tools/list_changed`, so
`Runtime.mcpToolsListChanged` is `none` ([env] 0.162.0 and 0.162.1, still
`none` on [0.163.0](../../experiments/runtime-version-checks/2026-10-16.md)).

### Process ownership, installation, and account usage

A synchronous host `exit` also kills OAR-owned process groups, including
live sessions and probes, and the descendants of each that left its group.
See [host lifetime and signal limits](../spec/record-stream.md#the-rules).

**Mapped:** OAR owns the spawned app-server; disposal kills it and waits for
the exit because the process may hold state (codex's sqlite runtime in
`CODEX_HOME`) that the next session needs released. On POSIX the app-server
leads its own process group, and the kill (SIGTERM to the group, then SIGKILL
after a grace period: 10 s, or `OAR_KILL_GRACE_MS`) settles disposal even
when it ignores SIGTERM ([test](../../tests/session-dispose.test.ts)). The
group does not hold every command: codex 0.160.1 runs an `exec_command` in a
session of its own (observed on Linux). So OAR also reads the app-server's
descendants from the process table when the kill begins and again just
before the SIGKILL, and SIGKILLs those still running, with their process
groups, at the SIGKILL or as soon as the app-server has exited; a pid is
signalled only while its start time matches. On Linux a stopped app-server's
command ended with it under the SIGKILL alone; the
[vendor test](../../sea-trial/vendor/stuck-runtime-tools.vendor.test.ts)
checks on the Linux and macOS runners that none outlives it. The limits are
[claude's](claude.md#process-ownership-environment-installation-and-account-usage):
a process that left the tree before the kill began is not reached. This
supplies resource release, not detached execution or a lease against other
controllers of the persisted thread. The environment overlay applies to the
child process; `null` removes an inherited variable
([environment contract](../spec/runtime-matrix.md#session-environment)).

**Tool environment in shared placement (designed; applies once shared
placement is admitted).** A session's `env` is process-level and keeps
sessions with different values in different app-servers
([rule 1](../design/system.md#shared-runtime-processes)). Variables a host
marks as tool-only travel in the thread's configuration instead:
`shell_environment_policy.set` for the shell tool and `mcp_servers.<name>.env`
for each of the session's stdio MCP servers, applied on every open (a fresh
process resuming without them has neither). They never enter the
app-server's environment, because 0.169.0 copies process variables into live
shell snapshots that every thread's shell can read. Measured on Linux only.
Only an explicit shared request pools sessions whose tool-only variables
differ; automatic placement keeps them apart. Declared differences from an
isolated process: user hooks run with the app-server's environment (Codex
snapshots it for them; a `PreToolUse` hook was measured, other hook kinds
were not), so they do not see tool-only variables; MCP servers from user configuration that forward
variables with `env_vars` read the app-server's environment; tool values
appear in the recorded `thread/start` and `thread/resume` requests, where
OAR redacts every one of them regardless of its name. A tool running as the same system user can read a peer's
process environment through `/proc` in either placement, so this is not a
credential boundary. In a shared process a session's tools can also read the
other sessions' conversation history: a deliberately opened WebSocket
listener let one thread's tool read another thread's history with
`thread/read` (but none of its tool values), and a tool running as the same
user can reach OAR's stdio connection the same way through the app-server's
pipes under `/proc/<pid>/fd` (not measured). A host shares only sessions
whose users may see each other's conversations. Evidence:
[process environment](../../experiments/codex-thread-isolation-2026-11-16/README.md),
[MCP environment](../../experiments/codex-thread-isolation-2026-11-16/mcp-env/README.md).

On Windows, app-server disposal and the abort fallback force-terminate the
whole process tree with `taskkill /T /F`, including any launcher, with a
direct-child fallback if the tree walk fails. The host-exit hook runs this
synchronously; see the [lifetime limits](../spec/record-stream.md#the-rules).
The [dispose regression](../../tests/session-dispose.test.ts) checks both
the runtime behind a `.cmd` launcher and the tool it started are gone.

**First open per `CODEX_HOME` (coordinated):** native 0.160.0 can fail SQLite
initialization when several processes first open a fresh shared home: a direct
Linux probe failed 21/24 starts, while independent homes, a completed prior
initialization, and serial starts each initialized 24/24. On 0.166.0, two of
eight concurrent starts on one fresh home were ready (the rest exited 1 with
`failed to initialize sqlite state runtime`), while separate homes, an
initialized home and sequential starts were 8/8
([October 30 report](../../experiments/runtime-version-checks/2026-10-30.md#codex-01660)).
This does not establish the cause of similar Windows CI failures
([reproduction and limits](../../experiments/codex-concurrent-startup.md),
[upstream issue](https://github.com/openai/codex/issues/50290)). OAR
therefore coordinates the first app-server initialization of each home
within one loaded adapter module. Sessions, account usage, inventories,
model listing and login share this entry point: one process starts, and the others wait until its
`initialize` succeeds and `initialized` is sent; later starts on that home
can run concurrently. A failed initializer releases the next waiting client
after its exit, and its own caller still receives the original failure. Cancelling
a waiting client keeps its process from spawning, and query deadlines include
the wait. There is no added warmup process, delay or retry. The home is keyed
from the child's effective environment and working directory, with relative
paths and symlinks resolved and trailing separators ignored; readiness comes
from the observed handshake, not from a database file, and replacing the home
directory invalidates it. The coordination does not cover other host
processes, separately loaded copies of OAR, or external `codex debug models`
calls, and it is neither a native migration lock nor arbitration between controllers of
one thread
([implementation](../../packages/oar/src/runtimes/codex/home-initialization.ts),
[cancellation and concurrency tests](../../tests/codex/codex-home-initialization.test.ts)).

OAR itself never runs `codex debug models` (its listing is `model/list`).
An external one did not initialize the SQLite state database on 0.160.0/Linux (the probe's custom
provider, no login): 24 standalone readers and 21 readers alongside three
app-servers succeeded, models-only homes held just their input config, and
file-system tracing saw no SQLite paths; the native implementation uses a
separate model catalog/cache. This is evidence for that version and
environment, not a guarantee
([models control and source](../../experiments/codex-concurrent-startup.md#model-listing-alongside-startup)).
A [vendor regression](../../sea-trial/vendor/codex.vendor.test.ts) bypasses
test-home warmup and opens eight real sessions concurrently in a fresh home:
all eight opened on 0.160.0/Linux (2026-10-02), and the test runs in the
cross-platform Codex CI jobs. It does not establish the root cause of the
earlier Windows failures.

**Exit diagnostics:** the process layer drains stderr continuously and keeps
its last 8 KiB. When the app-server exits, pending and later RPC calls fail
with its exit code, signal, any native spawn error and the stderr tail seen
by then, in the exception's message and cause; the `exited` record keeps its
shape. `OAR_CHILD_STDERR=inherit` also forwards stderr to the host's (never
for a [login](#login)'s app-server). A host
can tell a missing executable from a native crash; OAR makes no automatic
retry decision
([exit diagnostics tests](../../tests/codex/codex-exit-diagnostics.test.ts),
[spawn failure test](../../tests/codex/codex-startup-diagnostics.test.ts)).

Installation uses `OAR_CODEX_BIN` alone when non-empty; otherwise it checks `codex` on PATH, then:

- macOS and Linux: on macOS the desktop bundles (`ChatGPT.app` before the
  legacy `Codex.app`, system before per-user installs, each trying
  `Resources/codex-cli/bin/codex` then `Resources/codex` within the bundle),
  then the standalone installer's launcher (`$CODEX_INSTALL_DIR/codex`,
  `~/.local/bin/codex`).
- Windows: npm's global shim in its default prefix
  (`%APPDATA%\npm\codex.cmd`, whose Node script OAR runs without cmd.exe),
  then the Codex Desktop CLI at
  `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`, then
  `%LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe`, then the same two under
  `%USERPROFILE%\AppData\Local` and the home folder's `AppData\Local` when
  they differ from `%LOCALAPPDATA%` (a daemon whose `LOCALAPPDATA` names
  another profile still finds the user's Desktop app). Each Desktop path is
  followed by its `bin\<build>\codex.exe` build folders, the three most
  recently written first (a folder starting with `.` is never a build):
  newer Desktop builds keep the CLI one folder down, under a build hash, and
  can leave older build folders behind. These locations follow Raft's own
  Codex driver and have no native Windows run of their own here, so the
  `app-server --help` probe decides.

The order compares no versions, and the Codex Desktop CLI can be older than
the `codex` on PATH (a Raft machine ran Desktop's 0.130.0-alpha.5 while PATH
had 0.165.0): set `OAR_CODEX_BIN` to choose, and see [refusals](#refusals)
for what an old release cannot do. A host that arbitrates versions itself
can list these fallbacks without probing or loading the runtime:
`@botiverse/oar/runtimes/codex/installation-candidates` exports
`codexInstalledExecutableCandidates(platform?, home?, env?, builds?)`.
It runs synchronously and reads only the Desktop `bin` folders. Tests can
supply `builds(bin)` to return the build paths for each folder without disk
access. The list leaves out `OAR_CODEX_BIN` and PATH, which
`codexRuntime.installation` tries first
([candidates](../../packages/oar/src/runtimes/codex/installation-candidates.ts)).
Every candidate requires
`codex app-server --help` to succeed; a codex without the app-server surface
is unsupported. When none is found, `install` runs OpenAI's standalone
installer (macOS and Linux),
`curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh`
([README](https://github.com/openai/codex#installing-and-running-codex-cli);
`CODEX_NON_INTERACTIVE=1` is not in the README but is the switch
`install.sh --help` declares for skipping its prompts;
[runtime install](../spec/install.md), [sandbox run](install.md)). OAR uses
that installer because `codex update` reruns it for its copy: `codex doctor`
reports the update action `standalone installer`, so `checkUpdate` and
`upgrade` work on it, where a copied binary would be `manual or unknown`.
Account usage is a
separate reader on its own app-server process (`initialize`, `account/read`,
`account/rateLimits/read`, with `reauth_required` / `unsupported` outcomes and
rate-limit buckets merged as the codex TUI does); neither it nor installation
discovery is inferred from turn token totals. A native non-null
`rateLimitReachedType` on the account bucket (`codex` or the legacy unnamed
account view) sets top-level `rateLimited` only when that bucket does not report
`credits.hasCredits: true` or `credits.unlimited: true`; single-model buckets
stay in `windows` without setting top-level `rateLimited`. Missing or
unrecognized credits leave the native refusal in place. OAR does not interpret
the balance's units or infer available credits from it.
Full windows still display 100%; a full window without the native flag
does not make the account rate limited. The default account bucket's readable
credits also appear as `credits: { available, unlimited?, balance? }` on the
snapshot. The balance string is unchanged; absent or unrecognized credit
information omits the field, and model buckets are not added to it. The same read's
`rateLimitResetCredits` becomes `limitResets`, and `redeemLimitReset` sends
`account/rateLimitResetCredit/consume` on its own app-server process the
same way ([limit resets](../spec/account-usage.md#limit-resets)).

Codex 0.169.0's CLI, configuration schema and app-server protocol expose no
method to read or change a switch for spending credits after included usage
runs out. The protocol exposes balances and reset redemption, not control
over credit spending ([native account requests](https://github.com/openai/codex/blob/d32063f96c2dff1dc96af839b3952abb6acfeda4/codex-rs/app-server-protocol/src/protocol/common.rs#L1435)).
OpenAI documents that available credits can be used automatically after
included limits are reached. Automatic reload controls purchases of new
credits, not spending the existing balance; the documentation does not
establish a separate personal-account disable-spending switch
([credit guidance](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans),
checked November 16, 2026). OAR reports the balance and limit state and does
not control whether the account spends credits.

Update checks read the
`updates.status` row of `codex doctor --json`, and upgrades run `codex update`
with a version read-back ([runtime updaters](update.md)). Login is mapped
[below](#login). An installation probe that cannot run keeps its native error
code, signal, timeout, exit code and bounded stderr tail in the thrown error,
within the probe's usual deadline; an ordinary nonzero readiness exit
classifies the installation as unsupported.
[Installation](../../packages/oar/src/runtimes/codex/installation.ts),
[account usage](../../packages/oar/src/runtimes/codex/account-usage.ts),
[update](../../packages/oar/src/runtimes/codex/update.ts),
[install](../../packages/oar/src/runtimes/codex/install.ts).

The account query deadline settles `accountUsage` and `redeemLimitReset`
without waiting for shutdown; OAR still owns the process and applies the
normal stop grace and escalation. A reset timeout keeps the ambiguous
consumption warning and requires the same idempotency key on retry
([Linux native comparison](../../experiments/account-deadlines/README.md):
Codex 0.131.0 and 0.167.0, 800 ms configured, about 803 ms to reject and
10.9 s until owned cleanup completed).

### Login

`login`, `logout` and `authStatus` accept the same `env` overlay as sessions.
The app-server login process and CLI status/logout queries, including their
confirmation reads, use it. This keeps `CODEX_HOME`, proxies and PATH lookup
consistent without changing the host environment. See
[environment capture](../spec/login.md#environment).

**Mapped** ([runtime login](../spec/login.md)): `login` uses the app-server's
ChatGPT device code flow on its own app-server process: `initialize`, then
`account/login/start { type: "chatgptDeviceCode" }`, answered
`{ loginId, verificationUrl, userCode }` [schema 0.160.0], relayed as one
`device_code` event plus an `info` event on the account setting below. The
app-server polls by itself and ends with the `account/login/completed`
notification (`success`, `error`); a completion read before the start reply
waits for its login id. After a success OAR reads `account/read` for the
account (`email`, `planType`, `type`): no account is `failed` /
`not_logged_in`, and a read that fails, or a deadline or abort after the
success, is `logged_in` without an account, since codex has already stored
the login. The device code expires after 15 minutes; OAR's deadline is 16, so
codex reports the expiry itself. Cancelling or the deadline stops the
app-server with its process group on POSIX and its process tree on Windows
(an npm install runs it as `codex.js` under Node, which starts the native
binary), which ends its polling. The
login's app-server never forwards its stderr, `OAR_CHILD_STDERR=inherit`
notwithstanding, and a failure `detail` is codex's one-line error or the exit
code, never the stderr tail. `chatgptDeviceCode` arrived in 0.118.0, so an
older codex is `unsupported` / `version_unsupported`.

The app-server writes the credential store only after the new tokens are
exchanged and the workspace check passes (`complete_device_code_login`, then
`persist_tokens_async`); a failure, a cancel or the expiry leaves the stored
login untouched. OAR never runs `codex login`: its browser and device code
flows call `clear_existing_auth_before_login`, which logs out and revokes
the current tokens before the new login completes, so a failed or abandoned
login would leave the user logged out [src `openai/codex` b741e480,
`app-server/src/request_processors/account_processor.rs`,
`login/src/device_code_auth.rs`, `cli/src/login.rs`]. Its browser flow also
listens on `127.0.0.1:1455`, which a phone cannot reach.

Device code sign-in must first be allowed in the ChatGPT account's security
settings, or by an admin for a workspace account, and is still in beta
[doc]; when it is not, codex's own error comes back as `failed` /
`rejected`. `authStatus` runs `codex login status`, which can resolve native
credentials over the network ([query costs](#orientation-query-costs)):
exit 0 logged in (`Logged in using
ChatGPT` or `... an API key`, read as the `method`; the masked key is never
read), exit 1 with `Not logged in` logged out, anything else (an unreadable
configuration) `unknown`. It names the method, not the account, so the status
(`oar account status codex`: `logged in (chatgpt)`) has no email or plan;
only a login's own result carries the account, from `account/read`. OAR does
not parse codex's credential file to fill it in. Verified against a fake
app-server that answers with the 0.160.0 shapes
([tests](../../tests/login/codex-login.test.ts)), and on a real login with
codex 0.160.0 on a fresh Linux machine (2026-10-05, all five steps of the
manual checklist of [#94](https://github.com/botiverse/oar/pull/94) passed at
commit `f7e6428`); for codex: the status read, a login with the device code,
and a cancel while the code was shown (`login cancelled`, exit 130, no process left over, the previous login
unchanged). [Login](../../packages/oar/src/runtimes/codex/login.ts).

After a rejected refresh on 0.169.1, app-server `account/read` returned `account: null` where the same session previously returned the ChatGPT email. Explicit logout also returned a null account. [Account controls](../../experiments/remembered-accounts/README.md).

### Logout

**Mapped** ([runtime logout](../spec/login.md#logout)): `logout` runs
`codex logout` over pipes with its stdin closed, and `codex login status`
decides. Native behavior [src `openai/codex` `rust-v0.160.1`:
`cli/src/login.rs` `run_logout`, `login/src/auth/manager.rs`
`logout_with_revoke`, `login/src/auth/revoke.rs`]: for a ChatGPT login codex
first revokes its refresh token (or, without one, its access token) at
`https://auth.openai.com/oauth/revoke` (10 s); a revoke that fails is only
logged and the local logout goes on. The revoke arrived in 0.122.0
([openai/codex#17825](https://github.com/openai/codex/pull/17825)); an older
codex only deletes. It then deletes the credential store,
`$CODEX_HOME/auth.json` and its keyring entry. An API key stored with
`codex login --with-api-key` is only deleted: it stays valid on the OpenAI
platform. codex prints `Successfully logged out` (exit 0), `Not logged in`
when nothing was stored (exit 0), or `Error logging out: <error>` (exit 1,
`rejected`). Observed in a temporary `CODEX_HOME` with no network [run
0.160.1]: an empty home answers `Not logged in` with exit 0 (`logged_out`); a
stored (fake) API key answers `Successfully logged out`, `auth.json` is gone,
and the status reads `Not logged in`. `OPENAI_API_KEY` and `CODEX_API_KEY`
are invisible to `codex login status` (it loads the store with the API-key
variable turned off), so a logout with either set is `logged_out` and leaves
the variable as it was, while codex goes on using it wherever it reads it
(`codex exec` reads `CODEX_API_KEY` [src `exec/src/lib.rs`]): a host must not
take `logged_out` to mean codex can no longer run. The deadline is 60 s. `codex logout` arrived in
0.15.0 ([openai/codex#1932](https://github.com/openai/codex/pull/1932)), so
an older codex is `unsupported` / `version_unsupported`. Verified against the
fake CLI ([tests](../../tests/login/codex-logout.test.ts)); the real-login
checklist of [#192](https://github.com/botiverse/oar/issues/192) is not run
yet. [Logout](../../packages/oar/src/runtimes/codex/logout.ts).

## Harness fact matrix

Answers to the harness investigation questions for the one interface OAR
calls: app-server protocol v2 over stdio, one process per Session. Evidence
labels: **source** is OAR code (the current mapping is in the sections
above); **source upstream** is the codex-rs tree at
[`2151d3a5`][upstream-tree]; **observed** is a recorded run on a named binary
(codex 0.154.0 live contract; 0.149.0 child thread probe); **observed by
@Faye** is her app-server probe of 2026-09-12, death boundary included
([investigation PR][faye-probe]), over the websocket transport against a local
Responses API mock with an isolated `CODEX_HOME`, so it speaks to server
behaviour, not to OAR's stdio path; **vendor** is native documentation no
observation here has confirmed.

**Resume** is the runtime rebuilding model context from its own persisted
material. **Replay** is OAR rebuilding an observer's event sequence from its
own appended stream, independent of runtime resume. The "runtime side resume
material" row describes the former only.

### Matrix columns

| Column | Codex on OAR's path | Evidence |
|---|---|---|
| Session identity | The native thread id ([mapping](#high-level-mapping-to-oar)). It survives the OAR process once codex has written the thread's rollout under `CODEX_HOME`. In the probe, a thread with no turn lived only in the server's in-memory loaded set: `thread/loaded/list` shows it, `thread/list` does not, the rollout `path` in the start reply does not exist on disk, and `thread/resume` fails `-32600 no rollout found` (observed by @Faye; matches the live contract observation on 0.154.0). | source [adapter][oar-session]; observed live contract resume 0.154.0; observed by @Faye; source upstream [rollout crate][upstream-rollout] |
| Connection identity | Implicit (of none, implicit, explicit id): the subscription relation is the identity. No frame carries a connection id, request ids are per client integers from 1, and over websocket neither the upgrade response nor the `initialize` reply carries one (observed by @Faye). The server keeps a `ConnectionId` per transport connection (`thread_state.rs`: `live_connections` and a per thread subscriber set that `thread/start` and `thread/resume` join and `thread/unsubscribe` leaves; a closed connection drops its pending request contexts) and a persistent `connection_id` column in `logs_2.sqlite` (0.153.4); neither reaches the wire. A client death leaves the subscriber set without any frame to the others. | source [transport][oar-transport]; source upstream [thread state][upstream-thread-state], [outgoing messages][upstream-outgoing]; observed by @Faye |
| Transport cursor | **Live stream cursor** (a position a reconnecting client hands back to get missed frames): none. No notification carries a sequence field, `turnId` is a span label and a `thread/items/list` filter, and `thread/resume` on a running thread delivers history plus a fresh full copy of every later frame, not a continuation (upstream comment "sends the thread's history to the client and atomically subscribes for new updates"; observed by @Faye: after B resumes, A and B receive frame for frame identical method sequences). **History pagination cursor:** `thread/resume` returns `itemsBackwardsCursor` and `turnsBackwardsCursor`, documented as opaque but observed as plaintext JSON `{ requestedThreadId, rolloutOrdinal, includeAnchor, scope }`; `rolloutOrdinal` is the `ordinal` every rollout line carries, monotonic from 0; a hand built cursor is accepted by `thread/items/list` and pages in both `sortDirection` values. It cannot reach a delta, because deltas are not persisted (question 2). OAR's process local `seq` is the only live cursor on this path. | source [kernel][oar-kernel]; source upstream [thread schema][upstream-thread-rs]; observed by @Faye |
| Event stream scope | One event record per notification on this stdio connection, child threads included, which arrive on the parent's connection (observed 0.149.0 and 0.154.0). As the sole subscriber OAR receives both [tiers](#broadcast-tier-and-subscription-tier) merged. | source [projection][oar-projection]; observed [child thread probe](../../experiments/codex-child-threads.ts); source upstream [outgoing messages][upstream-outgoing]; observed by @Faye |
| Runtime side resume material | `rollout-<timestamp>-<threadId>.jsonl` under `CODEX_HOME/sessions`, indexed by a sqlite state database in the same home: what `should_persist_response_item` and `should_persist_event_msg` admit (messages, reasoning, tool calls with outputs, compaction markers, turn started, completed, aborted, token counts), nothing OAR appended ([question 2](#six-questions)). `thread/resume` with `excludeTurns: true` feeds it to the model and replays nothing to OAR. Diagnostic reference only: OAR never replays observers from it. | source upstream [persistence policy][upstream-policy]; source adapter; observed [resume](#connection-session-creation-and-resume) |
| Vendor claim versus evidence | Observed on 0.154.0: resume continuity with `excludeTurns`, steer, queue, interrupt, dispose mid turn, child notifications on the parent connection, `exited` after kill; on 0.158.0, one run: a queued submission surviving process tree death; on 0.172.0: `ephemeral: true` on `thread/start` and `thread/fork` with adapter-held queue/withdraw. Probed outside OAR: websocket and unix socket transports. Vendor only: `codex app-server proxy`, the app-server daemon, Codex Cloud `history` resume, ingress overload error `-32001`. Unverified either way: arbitration between competing controllers, resumed reasoning content, compaction frames on a real login (scripted-provider runs cover them on 0.166.0, [manual compaction](#manual-compaction)). | this page, [open gaps](#verification-and-open-gaps), [crash and resume](crash-resume.md); vendor [app-server README][upstream-readme] |

### Eight dimensions

1. **Entry.** See [connection](#connection-session-creation-and-resume).
   Present upstream but not on OAR's path: `--listen ws://`,
   `--listen unix://`, `codex app-server daemon`, `codex app-server proxy`,
   `thread/resume { path }` and `{ history }`
   (vendor README).
2. **Session and state storage.** Thread identity, rollout, and the sqlite
   index are codex's, under `CODEX_HOME`. OAR owns no storage: its record
   stream is process memory behind `records()`, gone with the process
   ([kernel][oar-kernel]; source upstream rollout crate).
3. **Event model.** One record per JSON-RPC notification (`type` = method,
   `native` = params verbatim, the turn id as `spanId`); server requests (frames with
   both `id` and `method`) become `toApp` requests that OAR refuses at once unless
   held for `Session.answerQuestion` (`SessionOptions.userQuestions: "host"`,
   `>= 0.107.0`) or `Session.answerApproval` (`SessionOptions.approvals: "host"`); pre-open
   frames precede the open event; `turn/completed`'s `turn.status`
   (`completed`, `interrupted`, `failed`, `inProgress`) settles the outcome
   ([mapping](#high-level-mapping-to-oar);
   [stream tests](../../tests/codex/codex-session-stream.test.ts)).
4. **Ownership and identity.** The spawning OAR process owns the child;
   records carry `sessionId` and `agentPath`, and other threads become child
   records linked by collab `tool_call` edges. There is no lease: two OAR
   Sessions resuming one thread id are not arbitrated by codex (observed).
   The rollout's first line, `session_meta`, records an `originator` equal to
   the creating client's `clientInfo.name`, so a thread OAR created is marked
   `oar`; it is self reported and not verifiable (observed by @Faye).
5. **Capability honesty.** Declared as in the [mapping](#high-level-mapping-to-oar).
   On persistent threads, steer (`turn/steer { expectedTurnId }`) and queue
   (`thread/queue/add { clientUserMessageId }`) are held by codex, which is
   why queue is declared durable and the session has no `withdraw`
   (`ephemeral: true` uses an adapter-held queue with `queue.durable: false`
   and `withdraw`); survival of process
   tree death was observed once ([queue](#prompt-steering-queueing-and-abort)).
6. **Deployment and lifecycle.** Local subprocess only. Process exit is an
   `exited` response answering `dispose`, or with `requestId ""` when codex
   died on its own (a live SIGKILL reads `code: null`; the fake-process test
   pins `137`). Pending requests are rejected `app-server exited`, later
   controls `runtime exited`, and `awaitTurnEnd` fails `runtime_exited`. No
   runtime frame announces death. Hosted forms upstream (daemon with
   `enable-remote-control`, unix socket control plane, proxy) are vendor only
   here ([pre-open tests](../../tests/codex/codex-pre-open.test.ts); vendor
   [daemon README][upstream-daemon]).
7. **Tools and permissions.** By default `approvalPolicy: "never"` and a
   full access sandbox, so no approval request is expected; one that arrives
   is recorded and refused. Explicit `SessionOptions.approvals` opens a
   non-bypass policy (`"host"` holds requests for `answerApproval`;
   `"decline"` refuses them immediately) ([tools](#tools-permissions-and-client-callbacks),
   [approvals](#approvals), [outcomes](#tool-call-outcome-reporting)).
8. **Extension points.** MCP servers, skills, apps, collab agents, and
   dynamic tools exist natively; OAR passes the session's own MCP servers
   ([session MCP servers](#session-mcp-servers)), per-server `disabled_tools`
   filters under `disallowedTools`
   ([disallowed tools](#disallowed-tools)) and `features.goals` under
   `goals: true` ([native goals](#native-goals)). A Session's control calls
   are `turn/start`, `turn/steer`, `thread/queue/add`, `turn/interrupt`,
   `thread/settings/update` (`configure`, `>= 0.133.0`) and
   `thread/compact/start` (`compact`),
   plus `thread/goal/set`, `/get` and `/clear` with goals; inventories, account usage, model listing (`model/list`)
   and login each run their own app-server process.

### Six questions

1. **Is the native session id stable across a host restart, and can it be
   reopened?** Yes ([resume](#connection-session-creation-and-resume)): a
   new process keeps the id and the model recalls earlier turns (observed,
   live contract; in another `cwd` too, 0.160.0), given the rollout under
   the active `CODEX_HOME`; a
   completed turn is not required once the rollout is written, but a newly
   allocated id without one is not enough ([floors](#resumability-floors)).
   An already subscribed connection silently drops the model override
   (observed). Upstream also accepts a rollout `path` and a Codex Cloud
   `history` (vendor).
2. **Does the runtime log keep every frame or only turn snapshots?**
   Neither: the rollout is a filtered item log. The persistence policy
   admits selected response items and core events, one line each with an
   explicit `ordinal`; app-server notifications as sent (`item/started`,
   deltas, `thread/tokenUsage/updated`), server requests, and OAR's own
   requests and rejections are absent by construction. A turn that emitted
   five `item/agentMessage/delta` frames left a 49 line rollout whose line
   types were only `session_meta`, `turn_context`, `world_state`,
   `response_item`, `event_msg` (`task_started`, `item_completed`,
   `token_count`, `task_complete`), and `token_usage_record` (observed by
   @Faye). Source upstream [policy][upstream-policy].
3. **Is a stream rebuilt from that log isomorphic to the original?** No.
   Absent: every OAR request and response record, `seq`, the pre-open
   frames, every delta, every server request. Recoverable: message content,
   tool calls with outputs and status, turn boundaries with status, token
   counts. A rebuild is a subset with a different envelope.
4. **Can a second observer attach to the same session?** On OAR's stream,
   any number: `rawEvents` with a cursor replays retained records after
   `afterSeq`, then continues live ([kernel][oar-kernel]); one stdio process
   has no second reader. On a shared server a connection that calls
   `thread/resume` gets its own full copy of every content frame from then
   on, and one that never subscribes gets only the broadcast tier (observed
   by @Faye). Neither receives earlier frames except through the history
   pages.
5. **Is there a recognizable last frame on process death, and what does the
   log say about an in flight tool call?** On OAR's path the process is the
   server: no runtime frame marks its death, the last record is OAR's
   `exited` response with `requestId ""`, a `tool_call_started` stays
   without `tool_call_ended`, and a child `turn/completed` may never arrive
   ([dispose](#prompt-steering-queueing-and-abort)); the rollout keeps the
   call without output, and after a resume the model is shown `aborted` for
   it, filled in when codex rebuilds the history and never written
   ([persistence surfaces](#four-persistence-surfaces-and-what-each-is-worth-at-death);
   0.158.0 in [crash and resume](crash-resume.md)). On a shared server a
   client death is not a thread event: a surviving subscriber receives every
   remaining frame through `turn/completed` with nothing marking the loss,
   and a turn whose only client was killed still runs to `completed`, with
   all items persisted, for a client that connects ten seconds later
   (observed by @Faye).
6. **Do hosted forms report environment lifecycle events?** Not on OAR's
   path. Upstream, a daemon or unix socket server outlives any one client
   and unloads idle unsubscribed threads; `thread/status/changed` is
   broadcast, so thread activity is visible to observers, but a peer
   connection closing produces no frame (observed by @Faye). Whether a
   client is told about an unload is unverified; the daemon and proxy paths
   are open.

### Tool call outcome reporting

Codex reports status on tool items (source upstream [item schema][upstream-item]):
`commandExecution` carries `status` (`completed`, `failed`, `declined`,
`inProgress`) and `exitCode`; `fileChange` carries `status` (same set);
`mcpToolCall`, `dynamicToolCall`, and `collabAgentToolCall` carry `status`
(`completed`, `failed`, `inProgress`), and `mcpToolCall` adds `error
{ message }`; `webSearch` and `sleep` have no status. OAR maps explicit
`completed` to `tool_call_ended.result: "ok"` and explicit `failed` to
`"failed"`; any other status, `declined` included, or none leaves `result`
absent, the native status remaining on the frame (a `sleep` ends with neither
`result` nor `content`,
[item-detail tests](../../tests/codex/codex-item-detail.test.ts)). OAR does
not infer a result from an exit code or output. A `commandExecution` item's `exitCode` is carried as
`tool_call_ended.exitCode` (`null` when codex reports a signal exit, absent
when the item has none), and its `aggregatedOutput` is the event's text
`content` as-is (the status when the output is empty), the exit status not
folded in. An `mcpToolCall`'s MCP blocks are its ordered parts (an image is an
image part); other items' `content` comes from [`item-detail.ts`][oar-item-detail].

## Native storage and listing, probed live

Evidence baseline for this section: **codex-cli 0.153.4**, Linux x86_64,
probed 2026-09-12 through the app-server control socket (a WebSocket over
AF_UNIX) against an isolated `CODEX_HOME`, so the shared `~/.codex` socket was
never created or touched. Statements are observations unless labelled a vendor
declaration or an inference; [env] marks a claim that holds only on this
binary. Nothing here is OAR behaviour: it is what the runtime does underneath
the adapter, including two capability-honesty failures a client cannot detect
from the response it gets.

### `thread/list` can return a well-formed empty page over a populated database

With 8 `threads` rows and 7 rollout files whose threads resume and load,
`thread/list` returned `{"data": [], "nextCursor": null, "backwardsCursor":
null}` on every call. When the client omits `modelProviders`, the server adds
a `threads.model_provider IN (...)` clause that no row can satisfy. Varying only
that parameter, database and daemon untouched:

| `modelProviders` sent | Rows returned |
|---|---|
| omitted | 0 |
| `null` | 0 |
| `[]` | 7, every row with `preview <> ''` |
| `["mockr"]` | 4 |
| all four providers | 7 |

`Some(vec![])` omits the clause and `None` adds it, so **the absent parameter
is strictly more restrictive than the explicit empty one**: a client that
means "do not filter" has to send `[]`. [env] The default query evaluates four
columns only (all 38 swept): `archived`, `preview`, `source` and
`model_provider`; rows pass `source`, so it is not the excluder. What the
`None` branch binds is **not established**. The best reading is SQL `NULL`
(`x IN (NULL)` is NULL for every row, so not empty, never satisfied, never
an error, matching all three observations), but **that is an inference, not
an observation**, and value probing cannot settle it: inside a pure
conjunction NULL and false are observationally identical. Excluded by probing: 13
non-`threads` tables renamed one at a time (only `thread_sections` fired, a
different join) and 66 candidate values spanning all five SQLite storage
classes.

### Empty pages have at least four causes

Rows with an empty `preview` are invisible by design: `threads` carries three
partial indexes, `idx_threads_visible_created_at_ms`, `_updated_at_ms` and
`_recency_at_ms`, all `WHERE preview <> ''` ("visible" is the runtime's own
word). Such a row never appears even with `modelProviders: []`, yet it
resumes: listability and resumability are independent. The list path also
swallows database errors: with the whole `threads` table renamed away, the
wire still carries a well-formed `{"data": [], "nextCursor": null}`, and the
only trace is one daemon log line, `WARN codex_rollout::state_db: state db
list_threads failed: ...` (the list path is `codex_rollout::state_db`;
`codex_state` has zero hits in trace-level logs). **On the wire, "the
database is broken" and "there are no threads" are indistinguishable.** The
causes must not be collapsed into one:

| Real cause of an empty page | Character |
|---|---|
| the database genuinely holds no thread | normal |
| rows exist but `preview` is empty, so they are filtered by design | legitimate, listability is its own state face |
| `modelProviders` omitted, injecting an unsatisfiable condition | defect |
| a database error was swallowed | defect |

Codex 0.163.0 answers `-32603` when a request with `useStateDbOnly: true`
cannot query the state database; the default request keeps its file-system
fallback ([openai/codex#51602](https://github.com/openai/codex/pull/51602);
vendor, not re-probed).

### Probe method and its limits

The method works against any closed-source SQLite reader. sqlx statements
never reach the daemon log, even at trace level (`sqlx`, `codex_state` and
`threads.rs` have zero hits while `tokio_tungstenite`, `mio::poll` and
`notify::inotify` appear: the EnvFilter is global, and sqlx either logs
through `log` without a `tracing-log` bridge or has statement logging off at
`ConnectOptions`, neither reachable from outside the process). So the probe
breaks the schema and lets the failure name the identifier: `ALTER TABLE
threads RENAME TO threads_real`, then a same-named view of all 38 columns
with exactly one replaced by an expression that fails at runtime. SQLite evaluates it only
for rows that reach it, so a WARN proves the column was evaluated. Working
poisons: `abs(-9223372036854775808)` (integer overflow),
`zeroblob(2000000000)` and `randomblob(2000000000)` (string or blob too big),
`load_extension('nope')`; `9223372036854775807+1` returns a real and does not
error. `CASE id WHEN '<id1>' THEN <cand1> ... END AS model_provider` tests N
candidates in one query, the returned id naming the match, and renaming each
table in turn shows which tables a closed query touches. Limits:

1. **A poison firing and a row count cannot be read from the same run:** a
   firing poison forces the count to 0 (one combined run read the
   self-contradictory `passWHERE=YES n=4`).
2. **An empty literal `IN ()` does not evaluate its left-hand side; an empty
   subquery `IN (SELECT 1 WHERE 0)` does.** A firing poison proves the clause
   exists, **not** that the bound list is non-empty.
3. **An absent syscall does not prove a path was not taken.** `thread/list`
   reads the state database (0 `pread64` in the control run, 6 in the
   treatment run), yet SQLite's in-process page cache served a small, fully
   cached database with no syscall at all.

### Four persistence surfaces, and what each is worth at death

Log completeness can only be answered per surface.

| Surface | Behaviour at death | Usable as truth |
|---|---|---|
| rollout JSONL | no completed append was lost in the observed SIGKILL runs; power-loss durability was not tested | yes, the sole truth |
| `thread_history_1.sqlite` projection | keeps pace even under SIGKILL, rebuilt incrementally from a byte offset plus `next_rollout_ordinal` | yes, but it is a projection |
| `logs_2.sqlite` | a buffered, periodically flushed sink that does not flush at death; a short-lived process can lose all of it | no |
| `session_index.jsonl` | appends thread name changes only, 3 rows locally, all for zero-turn threads | no, it is not a session table |

- **A tool-call result may be `unknown` or `in-flight` and must not be coerced
  to `failed`.** A SIGKILL leaves a `function_call` with neither an output nor
  a failure; writing it down as failed manufactures a fact. A graceful drain
  is the opposite case: the rollout already holds `failed` and `-1` while the
  wire has carried nothing.
- **Append-before-deliver needs ordering and granularity together.** Appending
  before delivering makes replay-from-log a superset of what any connection
  received, so a reconnect only fetches the difference (delivering first loses
  "delivered but not persisted" at the death point, and no contract can repair
  that), and **the append granularity must not be coarser than the delivery
  granularity**. Codex satisfies both at event granularity and fails the
  second at delta granularity: deltas are delivered and never persisted.

The ordinal has three spellings that should not be mixed: the rollout JSONL
line key `ordinal`, the wire cursor payload field `rolloutOrdinal`, and the
SQLite projection column `next_rollout_ordinal`.

### Resumability floors

An id is minted, persisted, and becomes resumable at three different moments;
a caller needs the floor.

- Thread floor: the rollout's first append, ordinal 0 `session_meta`. A thread
  interrupted by SIGKILL still resumes.
- Item floor, strictly higher: `item_completed` reaching disk. A thread killed
  mid-item resumes reporting `itemsBackwardsCursor.rolloutOrdinal` 7 where a
  cleanly ended twin reports 17.
- Resume returns a cursor, not content: `initialTurnsPage` is `null`.
- An empty `thread/list` page is not evidence that nothing is resumable
  (the `modelProviders` defect, independent listability). Turn-less threads
  do not enter `thread/list` at all.

### Broadcast tier and subscription tier

Notifications split into two tiers, identically over stdio and over the
WebSocket on AF_UNIX (the `proxy --sock` path is a byte relay and does not
itself upgrade), matching the upstream `Broadcast` versus `ToConnection`
envelopes ([outgoing messages][upstream-outgoing]) and @Faye's websocket probe.

- Broadcast tier, reaching every initialized connection, including one that
  never named the thread: `thread/started`, `thread/name/updated`,
  `thread/status/changed`.
- Subscription tier, reaching only connections subscribed through
  `thread/start` or `thread/resume`, each with a full copy: `turn/*`,
  `item/*`, the deltas, and `thread/tokenUsage/updated`.

`thread/unsubscribe` closes the subscription tier only, so an observer
connection sees whether a thread is busy but not what it is doing; the server
unloads a thread that is idle with no subscribers. With implicit connection
identity and no live-stream cursor ([matrix](#matrix-columns)), the exact live
notification sequence, deltas especially, cannot be recovered from the
runtime; persisted items remain available through history APIs.

### Acknowledgement, persisted preference, and runtime state can disagree

Each capability has to be asked which face carries its real state; the three
faces routinely answer differently. Enabling remote control, the CLI reports
`enabled`, nothing is persisted (`persistence_preference: None`), and the
runtime reports `Connecting -> Errored`: one log line carries
`desired_state=Enabled { persistence_preference: None }` immediately followed
by `Connecting -> Errored`, all three faces at the same instant, disagreeing.
**Reading only the CLI's `enabled` yields an entirely wrong conclusion.**

## Verification and open gaps

[`experiments/live-contract.ts codex`](../../experiments/live-contract.ts)
covers every promise above on a real login, one voyage log per scenario:
basic, multi-turn, tool-detail, busy-and-late-control, steer, queue, abort,
dispose-mid-turn, cursor, resume, subagent, kill-runtime, bad-model. The
[experiments index](../../experiments/README.md) lists the further probes
(handshake; adapter steer/abort/busy; resume; resume with a model switch;
queue; model listing; model readback; child threads). Unit and replay tests
pin: the notification → record projection, child-thread attribution, collab
edges, the error-detail fold, the context/usage split and compaction
([replay](../../tests/replay/codex-projection.test.ts)); that a child
session's turn end and usage never satisfy the root folds
([folds](../../tests/observe-folds.test.ts)); resume parameters and model
mismatch ([resume](../../tests/codex/codex-session-resume-model.test.ts));
the stream shape: request/response ordering, busy, steer, queue and abort
replies, a refused interrupt, an answered server request, an unrequested
exit ([stream](../../tests/codex/codex-session-stream.test.ts)); pre-open
ordering, the open event ahead of a same-chunk `thread/started`, and control
after an unrequested death ([pre-open](../../tests/codex/codex-pre-open.test.ts));
item detail (the `sleep` item included), a recorded `fileChange`'s paths
([activity](../../tests/replay/tool-activity.test.ts)), reasoning classification, the
effort read-back, first-open coordination per home and exit diagnostics
([codex tests](../../tests/codex/)); the resume token baseline, from a
recorded codex-aimock resume, Ferry's real-login numbers and a resumed
Session's `usage()` ([replay](../../tests/replay/codex-resume.test.ts),
[usage](../../tests/codex/codex-token-usage.test.ts),
[resume](../../tests/codex/codex-session-resume-model.test.ts)). [Vendor
tests](../../sea-trial/vendor/codex.vendor.test.ts) use the real app-server
with a scripted provider for tools, errors, instructions, usage shape, a
resumed Session's `usage()` and verbatim stream order.
CI runs that backend with `@openai/codex` pinned in
[runtime-versions.json](../../.github/runtime-versions.json) (`ci.yml` on Linux,
plus Windows on main pushes, and daily `platform-matrix.yml` on macOS);
configuration does not prove a release passed.

Open gaps:

- Compaction: the per-call context reading is verified;
  [manual compaction](#manual-compaction) and instruction survival through
  automatic compaction are verified against a scripted provider only; context
  after native compaction is not, and ChatGPT-login remote compaction has only
  source evidence.
- Resumed reasoning: raw events cannot be enabled on `thread/resume`, so a
  resumed session has no `reasoning` events.
- Resumed token totals: before 0.151.0 codex sends no re-report ahead of the
  first turn, so a resumed Session reports no token totals there; child
  threads are never baselined
  ([resume](#connection-session-creation-and-resume)).
- Queue durability across process death: one whole-tree SIGKILL run on
  0.158.0 ([crash and resume](crash-resume.md)), not repeated.
- Unhandled server requests are recorded and refused; `SessionOptions.userQuestions: "host"`
  (`>= 0.107.0`, `Session.answerQuestion`) holds `item/tool/requestUserInput`
  ([probe](../../experiments/user-questions-2026-11-25.md)), and
  `SessionOptions.approvals: "host"` (`Session.answerApproval`) holds approval
  requests, verified natively for command approvals on Codex 0.177.4
  ([vendor](../../sea-trial/vendor/codex-approvals.vendor.test.ts)). File-change,
  permission and other server-request replies come from the app-server schema
  ([approvals](#approvals), [mapping](#high-level-mapping-to-oar)).
- Child threads: delivery and identity are [env] on 0.149.0 / 0.154.0 with
  differing item vocabularies; child control is only
  [`stopTask`](#native-task-control); a child `turn/completed` that never
  arrives is observed but unexplained.
- Resume refusals: the missing, archived and in-use answers are pinned
  against codex 0.162.0 ([resume](#connection-session-creation-and-resume));
  other unloadable thread ids only by the fake-process path. Concurrent
  controllers of one thread are not arbitrated.
- Session MCP servers are verified against a scripted provider only: on a
  real login, whether a `thread/resume` carrying `mcp_servers` keeps the
  thread's model (it did on 0.160.1 with aimock), and an MCP call the model
  itself namespaces.
- Storage (0.153.4): the `modelProviders` `None` branch's bound value is an
  inference (SQL `NULL`) that probing from outside cannot settle; why
  `thread_sections` joins the default `thread/list` query is unexplained;
  `thread/environment/connected` and `thread/environment/disconnected` exist
  in the protocol but were not observed live (vendor declaration only);
  `threads.sandbox_policy` reads `{"type":"disabled"}` while the same
  thread's `turn_context.sandbox_policy` reads
  `{"type":"danger-full-access"}`, recorded, not reconciled.
- Not probed on 0.153.4: `ephemeral: true` on `thread/start`, whether
  unloading a thread notifies clients, `thread/fork`,
  `thread/closed`, `thread/timeline/list`,
  `thread/read`, the write path for `thread_artifacts` /
  `thread_spawn_edges` / `thread_goals`, `codex agents`,
  `codex remote-control pair`, and `write_stdin` against a live unified-exec
  session id.

[native-source]: https://github.com/openai/codex/tree/4f39251a010a8bd7d692d25fb33832ff06f1635a
[thread-schema]: https://github.com/openai/codex/blob/4f39251a010a8bd7d692d25fb33832ff06f1635a/codex-rs/app-server-protocol/src/protocol/v2/thread.rs
[item-schema]: https://github.com/openai/codex/blob/4f39251a010a8bd7d692d25fb33832ff06f1635a/codex-rs/app-server-protocol/src/protocol/v2/item.rs
[resume-schema]: https://github.com/openai/codex/blob/4f39251a010a8bd7d692d25fb33832ff06f1635a/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L332-L438
[ts-sdk]: https://github.com/openai/codex/blob/4f39251a010a8bd7d692d25fb33832ff06f1635a/sdk/typescript/README.md
[python-sdk]: https://github.com/openai/codex/blob/4f39251a010a8bd7d692d25fb33832ff06f1635a/sdk/python/README.md
[guide]: https://learn.chatgpt.com/docs/app-server
[approvals]: https://learn.chatgpt.com/docs/app-server#approvals
[oar-session]: ../../packages/oar/src/runtimes/codex/session.ts
[oar-open]: ../../packages/oar/src/runtimes/codex/open.ts
[oar-projection]: ../../packages/oar/src/runtimes/codex/projection.ts
[oar-token-usage]: ../../packages/oar/src/runtimes/codex/token-usage.ts
[oar-tasks]: ../../packages/oar/src/runtimes/codex/tasks.ts
[oar-item-detail]: ../../packages/oar/src/runtimes/codex/item-detail.ts
[oar-kernel]: ../../packages/oar/src/shared/session-kernel.ts
[oar-transport]: ../../packages/oar/src/runtimes/codex/app-server-client.ts
[oar-models]: ../../packages/oar/src/runtimes/codex/list-models.ts
[upstream-tree]: https://github.com/openai/codex/tree/2151d3a5
[upstream-readme]: https://github.com/openai/codex/blob/2151d3a5/codex-rs/app-server/README.md
[upstream-daemon]: https://github.com/openai/codex/blob/2151d3a5/codex-rs/app-server-daemon/README.md
[upstream-thread-state]: https://github.com/openai/codex/blob/2151d3a5/codex-rs/app-server/src/thread_state.rs
[upstream-outgoing]: https://github.com/openai/codex/blob/2151d3a5/codex-rs/app-server/src/outgoing_message.rs
[upstream-rollout]: https://github.com/openai/codex/tree/2151d3a5/codex-rs/rollout/src
[upstream-policy]: https://github.com/openai/codex/blob/2151d3a5/codex-rs/rollout/src/policy.rs
[upstream-item]: https://github.com/openai/codex/blob/2151d3a5/codex-rs/app-server-protocol/src/protocol/v2/item.rs
[upstream-thread-rs]: https://github.com/openai/codex/blob/2151d3a5/codex-rs/app-server-protocol/src/protocol/v2/thread.rs
[faye-probe]: https://github.com/botiverse/oar/pull/17

## Disallowed tools

`SessionOptions.disallowedTools` supports MCP names in the qualified form
`mcp__server__tool`. Built-ins (for example `exec_command`) and unqualified
names are refused with `UnsupportedOptionError` before app-server starts.

For a non-empty MCP list, OAR reads effective native config with
`config/read {cwd, includeLayers:false}` before opening the thread. It
resolves each unmodified server namespace against configured and session
MCP servers, unions the requested names with that server's existing
`disabled_tools`, and sends only those filters in the session's
`config.mcp_servers` override on `thread/start` / `thread/resume`. Other
server fields, native allowlists and existing denies stay in place. No
configuration file is edited and no credential from `config/read` is
copied into the override or record stream. Unknown, ambiguous or normalized
server namespaces are refused before the thread opens, naming the entries,
and so is a configured server with a
[reserved name](../spec/runtime-matrix.md#refused-session-options), whose
denial the merged `mcp_servers` would drop.
Supply the list again on resume; an empty list adds no override.

Evidence and verification limits: [tool-denial audit](../../experiments/disallowed-tools-2026-10-08.md).

## Launch arguments

`SessionOptions.launchArgs` go after `app-server` and OAR's own `-c` overrides, before `--listen stdio://`; codex reads `-c key=value` there, for example `-c service_tier="fast"`. codex applies `-c` overrides in command-line order (`codex-rs/utils/cli/src/config_override.rs`), so on new threads a host `-c` for a key OAR also sets (`sandbox_mode`) is the one that applies; on `thread/resume` and `thread/fork`, OAR omits its RPC `sandbox` override when `launchArgs` supply a sandbox override so Codex follows its native CLI and persisted-rollout precedence instead of OAR's RPC value. OAR passes them unchecked and never records them; give them again on resume. See [launch arguments](../spec/runtime-matrix.md#launch-arguments).

## Additional directories

`SessionOptions.additionalDirectories` maps to the native
`runtimeWorkspaceRoots` field on `thread/start` and `thread/resume`.
OAR resolves paths against cwd, prepends cwd and removes duplicates. A given
non-empty list replaces native runtime roots, including configured roots;
it does not merge an unknown saved directory list. Omission or an empty list
sends no override and follows Codex's configuration/restore rules.

OAR reads `runtimeWorkspaceRoots` from the open reply and rejects if any
requested root is absent or unreported. Native 0.162.1 can ignore overrides
for a thread already loaded in the same app-server; OAR resumes in a new
process, where the override was verified. A new thread has no rollout to
resume before its first turn ([floors](#resumability-floors)). The `workspace-write`, `read-only`
and `danger-full-access` sandbox modes all stayed unchanged across new and
cold-resumed sessions on Linux; on Windows the native read-only fallback
applies ([tools](#tools-permissions-and-client-callbacks)). Extra roots
extend the native workspace; they do not turn a read-only sandbox into a
writable one.

[Evidence and verification limits](../../experiments/additional-directories-2026-10-11.md).

## Structured output

`SessionOptions.outputSchema` is sent unchanged as `turn/start.outputSchema`
on every OAR prompt, including after resume. Give the option again on resume;
there is no per-turn override. Native `turn/steer` stays in the active turn
and keeps its setting. `thread/queue/add` has no schema field, so OAR refuses
`queue()` with `code: "unsupported"` when this option is present. Use a new
prompt after the current turn ends.

Codex 0.162.1 forwards it as the provider's strict JSON Schema `text.format`.
Its final result is still `agentMessage.text`, exposed as ordinary text;
there is no native structured value to put on `TurnOutcome.structuredOutput`.
A scripted provider returning wrong-typed JSON or even non-JSON text still
completed successfully. OAR never parses or validates that text: hosts that
need schema-conforming data must do so themselves. A provider's schema
refusal remains a failed turn (the tested HTTP 400 `invalid_request_error`
was `failure: "invalid_request"`).

The setting covers OAR `turn/start` requests only. An unfinished native goal
can open its own continuation turn without that schema. The native probe
sent one client `turn/start`, observed two native turns, and saw the second
turn's provider requests omit the format. OAR leaves this native goal
behavior intact. Inputs already in Codex's durable queue likewise do not
gain the setting when the thread is resumed.

[Native evidence, goal-continuation probe and regressions](../../experiments/structured-output-2026-10-11.md).

## Coming from the codex SDK

`@openai/codex-sdk` starts `codex exec --experimental-json` for every turn;
OAR keeps one `codex app-server` process per session, so it can steer and
queue during a turn, keep a session after an interrupt, and starts turns
faster (about 100 to 170 ms against 270 to 410 ms in the
[0.162.1 comparison, #342](https://github.com/botiverse/oar/issues/342)).
Where an SDK option has a counterpart:

| codex SDK | OAR |
| --- | --- |
| `startThread()`, `resumeThread(id)` | `codexRuntime.session(installation, options)`, with `SessionOptions.resume` |
| `thread.run(input)`, `runStreamed(input)` | `promptAndWait(session, text)`; `session.records()` or `rawEvents()` for the stream |
| a second `run` while one runs | `session.steer(text)` or `session.queue(text)` |
| `signal` | `session.abort()` |
| `model`, `modelReasoningEffort` | `SessionOptions.model`, `SessionOptions.effort` |
| `workingDirectory`, `additionalDirectories` | `SessionOptions.cwd`, `SessionOptions.additionalDirectories` |
| `skipGitRepoCheck` | not needed: app-server runs outside a git repository |
| `sandboxMode` | `OAR_CODEX_SANDBOX` via `SessionOptions.env` or `process.env` (default `danger-full-access`), `SessionOptions.nativePermissions: "inherit"` per session, or `launchArgs: ["-c", "sandbox_mode=..."]` |
| `approvalPolicy` | default `"never"`; `SessionOptions.approvals: "host" \| "decline"` opens `on-request` with the `user` reviewer and hold/decline handling, taking precedence over `nativePermissions: "inherit"` ([approvals](#approvals)); otherwise `SessionOptions.nativePermissions: "inherit"` omits the override so `config.toml` (`approval_policy`, `approvals_reviewer`) applies (unhandled client requests are still declined) |
| `networkAccessEnabled`, `webSearchMode`, `config`, `configOverrides` | `launchArgs: ["-c", "key=value"]` |
| `outputSchema` (per turn) | `SessionOptions.outputSchema` (every OAR turn; codex returns text) |
| `codexPathOverride` | `OAR_CODEX_BIN` |
| `baseUrl`, `apiKey` | a custom provider in `config.toml` or `-c`; a session-scoped key is [#344](https://github.com/botiverse/oar/issues/344) |
| `env` (replaces the environment) | `SessionOptions.env` (merged; `null` removes a variable) |
| `Usage` | `session.usage()`; the SDK's `reasoning_output_tokens` is `reasoning` ([context](#models-instructions-and-context), [#345](https://github.com/botiverse/oar/issues/345)) |

## User configuration

`userConfiguration: "exclude"` is declared refused before app-server starts.
Codex 0.164.0 has no verified app-server setting that excludes all user
configuration while preserving login and native history. Omission and
`"include"` keep existing behavior.

The [temporary-home probe](../../experiments/codex-user-configuration/README.md)
shows why sharing only `auth.json` is insufficient: old ids no longer
resume. Linking `sessions/` and using native `CODEX_SQLITE_HOME` to share the
index allows old resumes and new sessions, and the new session appears in
the original home's `thread/list`. However, SQLite retains a rollout path
under the temporary home even when `thread/list` reports the canonical
original path. After cleanup, the history file remains but resume by id
fails with `SessionNotFoundError`. OAR neither rewrites that index nor opens
a session whose later continuation is broken.

Not implemented: a host-supplied, persistent clean home could keep those
indexed paths valid (OAR would not create a hidden permanent directory in the
user's home). Revisit it when a host needs Codex exclusion; accepting it
would first need cross-mode resume, original history visibility and
credential refresh tested with that lifecycle.

## Orientation query costs

`listModels()` starts an app-server, initializes it, reads paginated
`model/list` and `config/read` for the current workspace, then closes the server.
Catalog/account initialization can contact native services; no model turn is
submitted. `authStatus()` uses `login status` and requires `account` depth.
Although Codex 0.164.0 reads stored API-key and ChatGPT status locally, its
personal access token path (`CODEX_ACCESS_TOKEN` or a stored token) calls
`PersonalAccessTokenAuth::load` and then `hydrate_personal_access_token`, which
requests metadata from `auth.openai.com`. Agent and workload identities also
resolve over the network. The `localOnly` declaration must hold for every
credential source, so OAR skips this reader at local depth without parsing
native auth files to choose a path. Sources: [personal access token
hydration](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/login/src/auth/personal_access_token.rs)
and [native auth loading](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/login/src/auth/manager.rs).
Revisit the declaration only if Codex exposes offline status or reports the
method without hydrating credentials. A configured API key is not remotely
validated by the status command.

Codex 0.164.0's [app-server initialization](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/app-server/src/lib.rs)
passes `enable_codex_api_key_env: false`, as `login status` does. OAR uses this
app-server, so `CODEX_API_KEY` alone does not override its stored account.
This statement concerns the native account resolver, not a custom provider's
separately configured `env_key`.

**A session-scoped API key through a custom provider.** A host that cannot use
the native account store can select its own Responses provider and name the
environment variable that holds its key. This does not require writing the key
to `auth.json`:

```ts
const session = await codexRuntime.session(installation, {
  cwd,
  model: "gpt-5",
  env: { CODEX_HOME, CODEX_API_KEY: key },
  launchArgs: [
    "-c", 'model_provider="host"',
    "-c", 'model_providers.host.name="Host"',
    "-c", 'model_providers.host.base_url="https://api.openai.com/v1"',
    "-c", 'model_providers.host.wire_api="responses"',
    "-c", 'model_providers.host.env_key="CODEX_API_KEY"',
  ],
});
```

Change `base_url` to the intended OpenAI-compatible Responses endpoint and
choose a model that endpoint offers. The variable **name** belongs in
`launchArgs`; the secret belongs only in `SessionOptions.env`, never in a
`-c` value, command line or `config.toml`. Use an isolated `CODEX_HOME` when
the host also wants to keep native account and thread state separate. The
session environment is inherited by tools too, so OAR's error redaction does
not stop a model or tool from printing a secret it was given.

On Codex 0.174.0, this configuration was verified against a loopback Responses
endpoint with a synthetic key: the request carried `Authorization: Bearer
<key>` and no `auth.json` was created. Native configuration may still write
other state, so this is a credential-scoping recipe, not a claim that the whole
session is read-only.

## Idle model catalog refresh

Codex 0.169.0's app-server refreshes its model catalog in the background,
with a hard-coded 270-second delay after each refresh. There is no public
interval or stop setting for that worker; its `Online` requests bypass the
ordinary 300-second cache freshness check. OAR preserves this native default.
[Pinned source, native loopback observations and reproduction](../../experiments/codex-model-catalog-refresh/README.md).

A host can opt into Codex's native `model_catalog_json` without changing OAR.
Put this top-level setting in the host's chosen `CODEX_HOME/config.toml`:

```toml
model_catalog_json = "/absolute/path/model-catalog.json"
```

The file must be a valid native `ModelsResponse` catalog (`models` with
native model metadata), not a `model/list` picker response. Pass the same
absolute `CODEX_HOME` in `SessionOptions.env` and `ListModelsOptions.env` so
both processes use it. Alternatively, a session can set
`launchArgs: ["-c", 'model_catalog_json="/absolute/path/model-catalog.json"']`.
These are startup arguments, not per-thread overrides. Model listing has no
`launchArgs` option, so session-only arguments do not configure that query.

Both session entry points and the shared-home listing were checked on native
0.169.0 without a model call. The static manager makes no catalog HTTP
requests, but the host now owns catalog freshness, including model defaults,
reasoning/tool metadata, context limits and instructions. Editing the file
did not update an already running app-server, even after the next 270-second
cycle; a fresh OAR `listModels` process and newly opened session read the new
file. The host must choose when to update and reopen its sessions. Explicit
native catalog invalidation can reload configuration too, so this is not a
promise that every account/configuration change preserves the old catalog.
Listing success does not establish account entitlement.

`features.api_key_model_discovery = false` is a narrower API-key discovery
gate, not a general ChatGPT refresh control; a custom-provider probe returned
an empty picker with it. `model_providers.<id>.auth.refresh_interval_ms`
controls command-based credential refresh, not the catalog worker. OAR does
not silently set either switch or fix a catalog for the host.

## Reader environment

Installation, model listing, usage and inventories accept an explicit `env`
overlay. Discovery, native status and app-server queries use that environment
without changing the host. See [reader environments](../spec/orientation.md#environment).

## Native task control

`stopTask(taskId)` interrupts the observed active turn of an observed
descendant thread with `turn/interrupt {threadId, turnId}`. It refuses the
root, unrelated ids (`unsupported`) and children with no active turn
(`no_active_turn`); a late completion of an older turn cannot clear the
current turn id. On 0.167.0 the interrupted child later accepted a native
`followup_task` and completed it while its peer and parent continued, so a
child `turn/completed` never becomes a parent task ending; only native
`subAgentActivity` has that authority.

[Native evidence and reproducible probes](../../experiments/task-controls/README.md).

### Independent skill provenance

Independent skills preserve native `scope` in `source` and normalize it as
system → builtin, user → user, repo → project, admin → managed. `pluginId`
is returned as `plugin` independently of scope; missing fields stay absent.
See [skill provenance](../spec/inventory.md#skill-provenance).

## Failures

Measured on Codex **0.160.1** and **0.165.0** against a scripted provider
([failure evidence](../spec/runtime-matrix.md#failure-evidence),
[classifier](../../packages/oar/src/runtimes/codex/failure.ts)). The turn ends
with `turn/completed` (`status: failed`) whose `turn.error` is
`{message, codexErrorInfo, additionalDetails, misalignment}`, after an `error`
notification with `willRetry: false`. Each retry is an `error` notification
with `willRetry: true`,
`codexErrorInfo: {responseStreamDisconnected: {httpStatusCode}}` and the
message "Reconnecting... n/5".

| cause | `codexErrorInfo` | retried | oar |
|---|---|---|---|
| missing login (no key, default provider: codex sent the request to api.openai.com, which answered 401) | `{httpConnectionFailed: {httpStatusCode: 401}}` | over WebSocket, then (a `warning` "Falling back from WebSockets to HTTPS transport") 5 over HTTPS: 9 notifications | `auth` (the status) |
| invalid key | `{httpConnectionFailed: {httpStatusCode: 401}}` | 5 | `auth` (the status) |
| unknown model | `modelNotFound` (0.165.0); 0.160.1 sent `{httpConnectionFailed: {httpStatusCode: 404}}` | 1 on 0.165.0 | `model_unavailable`; status only when native reports it |
| rate limited | `{responseTooManyFailedAttempts: {httpStatusCode: 429}}` | no notification | `rate_limited` (the status) |
| usage limit, plan usage limit | `usageLimitExceeded` ("Quota exceeded. Check your plan and billing details."; "You've hit your usage limit.") | no | `quota` |
| API / gateway spend cap (`api_key_spend_limit_exceeded`, `project_spend_limit_exceeded`, `organization_spend_limit_exceeded`, `spend_limit_reached`) | `apiKeySpendLimitExceeded`, `projectSpendLimitExceeded`, `organizationSpendLimitExceeded`, `gatewaySpendLimitExceeded` (0.179.0+ source and 0.180.0 schema) | no | `quota` (no `resetsAt`) |
| billing (both codes) | `usageLimitExceeded` ("Quota exceeded...") | no | `quota` |
| server error | `internalServerError` | 5 (`httpStatusCode: null`) | `provider` |
| overloaded | `serverOverloaded` | no | `overloaded` |
| oversized context (an HTTP 400) | `other` (the message is the provider's JSON) | no | `input_too_large` (the body's `code`) |
| in the stream: `context_length_exceeded` | `contextWindowExceeded` | no | `input_too_large` |
| in the stream: `server_is_overloaded` | `serverOverloaded` | no | `overloaded` |
| in the stream: `insufficient_quota`, `usage_not_included` | `usageLimitExceeded` | no | `quota` |
| in the stream: `rate_limit_exceeded` | `rateLimitExceeded` | 5 | `rate_limited` |

The observed 401 is `httpConnectionFailed`. `unauthorized` maps to `auth` from
the 0.167.0 generated schema without fabricating a status or credential detail
([evidence](../../experiments/codex-projection/README.md)); a provider SSE
error named `unauthorized` produced native `other` in the local probe and
remains `unknown`. Safety-policy variants from upstream `openai/codex` `main`
(`2c3aa99b28a4`) map to `model_refused`: `cyberPolicy`, `bioPolicy`, and
`misalignmentPolicyViolation` (`turn.error.misalignment` is never surfaced;
hosts needing the exact variant can read `Frame.body.native`). Other schema
variants (`sessionBudgetExceeded`, `badRequest`, `tooManyDenials`,
`inferenceHookDenied`, ...) stay `unknown` (`[schema]` `codex app-server
generate-json-schema`; upstream maps `CoreCodexErrorInfo::InvalidPrompt` to
`"other"`). After a tool call the values are the same. On
0.169.0/0.169.1, HTTP-400 `other` preserves a quota JSON body's numeric
`error.resets_at` (including after the remote-compaction prefix), and a 429
`usageLimitExceeded` can take a unique reset from an exhausted current-turn
`codex` window ([controls](../../experiments/codex-quota-errors/README.md),
[when a limit resets](../spec/runtime-matrix.md#when-a-limit-resets)).

## Experimental realtime voice

Codex's app-server exposes experimental thread-scoped realtime voice methods
(`thread/realtime/*` and `account/voiceSettings/*`, checked against upstream
`openai/codex` `57a86aa4a619` and live on **codex-cli 0.174.0** with a ChatGPT
Pro login and no `OPENAI_API_KEY`). Because this surface is Codex-only and
marked experimental upstream, OAR keeps it off the cross-runtime `Session` and
`Runtime` contracts and exports Codex-specific helpers from
`@botiverse/oar/runtimes/codex`:

- `experimentalCodexRealtime(session)` returns a `CodexRealtimeSession` for an
  open Codex `Session` (or `null` for any other runtime), reusing the session's
  `codex app-server` process and `threadId`:
  - `startWebrtc(options)` sends `thread/realtime/start` with
    `transport: { type: "webrtc", sdp }` and defaults `version` to `"v3"`
    (omitted WebRTC `version` defaults to `"v1"` in Codex, which live ChatGPT
    backends rejected with `invalid_quicksilver_alpha_header`). It awaits
    `thread/realtime/started` and `thread/realtime/sdp` and returns the remote
    SDP answer so a browser peer can connect directly while Codex keeps the
    sideband channel on the thread.
  - `stop()`, `appendText(text, role?)`, `appendSpeech(text)`, and `onEvent()`
    forward `thread/realtime/*` controls and sideband notifications while
    leaving every notification recorded losslessly in `session.records()`.
- `experimentalCodexReadVoiceSettings(installation, options?)`,
  `experimentalCodexWriteVoiceSettings(installation, options)`, and
  `experimentalCodexListRealtimeVoices(installation, options?)` expose
  `account/voiceSettings/read|write` (ChatGPT auth required) and
  `thread/realtime/listVoices` (works without ChatGPT auth), redacting explicit
  `options.env` credentials from both results and errors.

Live verification on **0.174.0** (Linux x64, ChatGPT Pro login, no API key)
confirmed `account/voiceSettings/read`, `thread/realtime/listVoices`,
`thread/realtime/start` (`version: "v3"`, WebRTC returning a 1,515-byte remote
SDP answer), and `thread/realtime/stop`. `account/voiceSettings/write`,
`appendText`, and `appendSpeech` are checked against upstream source and fake
app-server tests only, and full browser `RTCPeerConnection` audio plus
delegated handoff turns remain to be verified with a live browser host.
Codex's WebSocket audio transport (`thread/realtime/appendAudio`) currently
requires an OpenAI API key in upstream source and is not wrapped here.
