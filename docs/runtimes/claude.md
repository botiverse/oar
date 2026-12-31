# Claude Code

Mapping claims follow current OAR source. Observations name their binary: the
live contract ([`experiments/live-contract.ts claude`](../../experiments/live-contract.ts))
ran on **claude 2.1.268** (darwin arm64, haiku, 2026-09-11); the probes on
**2.1.237** and **2.1.261** (linux x64) are listed in the
[experiments index](../../experiments/README.md); later observations carry
their version inline. The `basic`, `tool-detail` and `resume` live scenarios
last passed on **2.1.296** (Linux x64, `claude-haiku-5-5`,
[2026-10-10 report](../../experiments/runtime-version-checks/2026-10-10.md))
with no adapter change.
The 86 native vendor tests (MCP attachment and resume, tool search and list changes,
tool denial, streamed input, child attribution, structured output, service
tiers, effort, additional directories, error redaction, opening hooks) and
the shared behavior cases (17 passed, 2 skipped) last passed on **2.1.325** against a
local scripted provider. The vendor count includes the explicit built-in and
unavailable plan-classifier controls in PR #674
([2026-11-14 report](../../experiments/runtime-version-checks/2026-11-14.md#claude-21325)).
Versions are evidence baselines, not a support range.
Tags follow the [spec conventions](../spec/README.md): `[src]` vendor source,
`[sym]` binary symbols, `[env]` observed. See the [runtime index](README.md)
for status labels.

## Native concepts and calling interfaces

Claude Code owns the agent loop, tools, context management, and persistent
conversation. A **session** is persistent conversation identity; a **user turn**
can contain multiple **model steps** and tool executions. Assistant messages
carry text, thinking, and tool-use blocks; tool results return in user-message
blocks. A result ends a user turn, not the conversation or necessarily every
native child. [Agent loop][native-loop], [streaming input][native-input].

Native **subagents** have separate conversations and can run concurrently.
The `Agent` tool invocation and `parent_tool_use_id` identify child activity;
child identity, tool-call identity, and main session identity are different
concepts. [Subagents][native-subagents].

Programs have two entry points:

- **CLI print mode:** `claude -p` supports structured output and bidirectional
  `stream-json`; a long-lived process accepts multiple user turns. OAR uses
  this interface. [CLI reference][native-cli].
- **Claude Agent SDK:** TypeScript `query()` exposes an async message stream;
  SDK APIs add configuration, callbacks, session discovery, history
  retrieval, and fork. OAR does not use the SDK.
  [SDK sessions][native-sessions], [permissions][native-permissions].

Known credentials passed through `SessionOptions.env` are removed from OAR
records and errors even if a provider echoes them in a failure. See the
[shared credential rules](../spec/record-stream.md#the-rules) for the exact
name, length and path rules. A real CLI regression verifies a local
provider's echoed authentication header across live delivery and replay.

## High-level mapping to OAR

| Native concept or interface | OAR mapping (record stream) |
|---|---|
| CLI process | One owned subprocess per OAR Session; stdio carries inputs, controls, and frames. Its exit is an `exited` response record (answering `dispose` when OAR caused it). |
| Persistent session ID | `Session.id`, passed as `--session-id` or `--resume`. Every record carries it as `sessionId`. |
| stream-json frame | One `Frame` record per stdout line (control traffic below is the exception; the `get_settings` effort read-back at open is emitted as a redacted `control_response` frame): `type` = `type[/subtype]`, `native` = the frame verbatim, `events` = OAR's readings (text_delta, reasoning, tool_call_started/ended, user_message, turn_ended, usage, model, tools, effort, task_*, compaction_started, compaction_ended). Frames OAR does not interpret (`system/thinking_tokens`, …) carry no events; nor does `rate_limit_event`, read only for a failed turn's `resetsAt` ([below](#usage-limits)). No `spanId`: claude frames carry no turn id. |
| User turn and `result` | The `prompt` request records intent. After native `command_lifecycle queued`, its turn starts at the matching `started`; otherwise the request remains the fallback start. The root `result` frame emits any `service_tier` and `usage` event (the root's tokens from the main loop's `usage`, the session total from `modelUsage` ([tokens](#token-totals)), and the context the root's latest model call sent ([context](#models-instructions-and-context))) before ending the turn with `turn_ended` (`aborted` while OAR's own interrupt is outstanding, `failed` on `is_error`, else `completed`; a model refusal is `model_refused`; a subscription limit is `quota` with any reported reset, [below](#usage-limits)). |
| Subagent messages (`parent_tool_use_id`) | `agentPath = [...parentPath, taskCallId]` ([details](#observation-children-and-history)); `capabilities.attribution` is `attributed`. |
| `tool_use` / `tool_result` blocks | A streamed `content_block_start` gives `tool_call_started` (`callId`, `tool`, no input); `input_json_delta.partial_json` gives append-only `tool_call_input_delta`; the completed `tool_use` gives `tool_call_input` with the whole input. Without a partial opening, the completed block gives one `tool_call_started` carrying its input. `tool_call_ended` (`callId`, `content`, `result`): `is_error: true` is `failed`; `false` or an absent field is `ok` ([evidence](#tool-call-outcome-reporting)). |
| `control_request` / `control_response` | OAR's interrupt is an `abort` request record whose id is the `control_request` id; claude's `control_response` becomes its `accepted`/`rejected` response. Native calls through `experimentalClaudeNative` are `native` request records whose id is the `control_request` id; their matching `control_response` is the response record (never a frame), while a timed-out or duplicate reply may remain a frame. A `control_request` from claude is recorded as a Frame plus a `toApp` request (`app_request` with the request subtype as `type`). For unattended [MCP `elicitation` requests](#mcp-elicitation), OAR automatically sends `{ action: "decline" }` (matching Claude's Agent SDK default when no handler is configured) and records the `answered` response (`app_answered`), preventing hangs. With `approvals: "host"`, `can_use_tool` remains pending until `Session.answerApproval`; with `approvals: "decline"`, it is denied. Other unexpected subtypes remain recorded and unanswered. A `control_cancel_request` (claude withdrawing an unanswered request it sent) reads as `app_request_cancelled`. |
| `system/task_*` | `task_started`, `task_updated`, `task_ended` events for commands, subagents, workflow runs and backgrounded MCP calls (claude moves a main-conversation MCP call past two minutes to the background). A changed `task_progress.description` emits `task_updated`; repeated descriptions do not. `background_tasks_changed` and nested `workflow_progress` stay native. |
| `command_lifecycle` | Read by `command_uuid` only for inputs OAR wrote as prompts (a `prompt`, a `queue()` written while idle, a held queue message a turn end drains), never for a steer. `queued` gives `input_queued { inputId }`, which only arms the pending input and changes no status; `started` gives `turn_active { inputId }`. `cancelled` before that input has `started` gives `input_dropped { inputId, reason: "turn_interrupted" }`. A replayed user message or `completed` before this write has received either `queued` or `started` proves an ignored duplicate input id and gives `input_dropped` with `reason: "runtime_refused"`, `failure: "invalid_request"` and a diagnostic `message`. Other `completed` frames, steer lifecycle frames, and `cancelled` after `started` remain native-only ([attribution](#prompt-steering-queueing-and-abort)). |
| `system/init` | The reported model, effective tool names (`tools`) and service tier; additionally `turn_active` without input identity when a root turn starts on its own, including while a host prompt is still natively queued. A repeated init in an active turn gives no second start. |
| `system/status` with `status: "compacting"` | `compaction_started` on manual compaction and automatic recovery from an oversized prompt in [2.1.326](../../experiments/claude-compaction-start/README.md). The start has no trigger or compaction id. Repeated statuses during the same summary stay in the native stream and produce only one start per agent. |
| `system/compact_boundary` | The after-the-fact compaction report: a `compaction_ended` event, outcome `completed`, `trigger` from `compact_metadata.trigger` (`manual` \| `auto`), `tokensBefore` from `pre_tokens`. The frame carries `compact_metadata { trigger, pre_tokens, post_tokens?, cumulative_dropped_tokens? }` [sym 2.1.272]. |
| SDK configuration and interaction APIs | `--model`, `--effort` (confirmed by `get_settings` at open), service tier ([below](#service-tiers)), the system prompt flags and `--mcp-config` ([session MCP servers](#session-mcp-servers)). |

A status clear with `compact_result: "failed"` reports `compaction_ended` with
outcome `failed` and the native `compact_error` when present. A plain status
clear, a turn result or a process exit can leave a start without a matching
end. A later compaction can report a new start.

Claude retries 401s silently, so OAR has no `retry` event for them. Tool
output arrives whole in the `user` tool_result frame, with no
`tool_call_progress` event.

Sources: [adapter](../../packages/oar/src/runtimes/claude/session.ts),
[Claude projection profile](../../packages/oar/src/runtimes/claude/projection.ts),
[shared stream-json driver](../../packages/oar/src/shared/stream-json/session.ts) and
[fold](../../packages/oar/src/shared/stream-json/projection.ts),
[task frames](../../packages/oar/src/runtimes/claude/tasks.ts),
[Session contract](../../packages/oar/src/contracts/session.ts).

## Capability details

Claude supplies launch flags, usage baselines, limit/failure classification,
private settings and context readbacks, and task notifications. The shared
stream-json driver owns message I/O, control pairing, input scheduling and
interrupts; its fold preserves the original frames and ordered events.
The [26 full-frame baselines](../../tests/replay/claude-stream-json-equivalence.test.ts)
were captured before extraction, alongside the existing session interleaving
regressions. Claude's permission requests remain recorded without an answer
unless the host opts into `SessionOptions.approvals`.

### Session creation and resume

Claude refuses `goals: true` and `endTurnProcessesOnAbort: true` at open.
Native `/goal` is a prompt command. OAR has no verified way to end only
the processes owned by an aborted turn while keeping the session usable.
[Declared refusals](../../packages/oar/src/runtimes/claude/options.ts).

OAR's resume call:

```sh
claude -p --input-format stream-json --output-format stream-json --verbose \
  --replay-user-messages --include-partial-messages \
  --resume=SESSION_ID --dangerously-skip-permissions
```

A new session passes `--session-id=UUID` (OAR's `randomUUID()`) instead.
OAR then writes newline-delimited frames such as
`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Continue"}]}}`.
The SDK equivalent is `query({ prompt: "Continue", options: { resume: sessionId } })`;
`forkSession` instead creates a new identity from existing history.
[CLI reference][native-cli], [SDK sessions][native-sessions].

The resume token is a **native session ID**, not a turn ID or file path; its
transcript must exist under the active Claude configuration home. Native
documentation describes cross-directory ID lookup since 2.1.223; a resume
through OAR naming another `cwd` kept the conversation and ran its shell
there (2.1.288, 2026-10-03, [resume in another directory](resume-cwd.md)).
Resume restores context for new requests, not a prior process.
[SDK sessions][native-sessions].

**Mapped:** `await claudeRuntime.session(installation, { cwd, resume: sessionId })`
sends the native `initialize` control request and waits for success within
`SessionOptions.openReadbackTimeoutMs` (default 30 seconds of active readback time), with the bounded
[SessionStart hook pause](#opening-with-sessionstart-hooks) described below.
A requested `serviceTier` uses that
same answer, and requested `effort` is read back afterward. Next, `get_status`
confirms that Claude's `Session ID` row matches `sessionId` (rejecting a
saved `--name` title match that opened another UUID), and `get_usage` reads
its [token baseline](#token-totals), each under the same active readback budget and shared `SessionStart` hook pause;
the usage answer never fails the open. Fresh opens without those readbacks,
`modelRequests`, or a non-FIFO `mcpServers` handoff keep the immediate
post-spawn path; no fresh open sends `get_usage`.

A missing resume ID reports `result/error_during_execution` before answering
`initialize`, then exits. When `errors[0]` starts with
`No conversation found with session ID` or reports that the value
`is not a UUID and does not match any session title` (2.1.326+), OAR rejects with
`SessionNotFoundError`, the requested `sessionId`, Claude's `errors` text and `cause: { method: "initialize", native: <result frame> }`, under the
shared credential-redaction rules. This narrowly pinned prose is a last resort;
other execution failures keep their original errors
([missing targets](../spec/runtime-matrix.md#missing-resume-targets)). An exit without a result names the exit
code; an unanswered handshake reaches the readback deadline. Both fail the
open and release the process. Observed on 2.1.292 and 2.1.295
(2026-10-09): the missing-ID result arrived at about 0.8 seconds, followed by
exit code 1 at about 1.2 seconds, with no initialization answer or model
request. [Recorded frame](../../tests/fixtures/claude-missing-resume.json),
[readback regressions](../../tests/claude/claude-resume.test.ts),
[real CLI and local-provider tests](../../sea-trial/vendor/claude-resume.vendor.test.ts).

The successful initialization response is not recorded because it carries
account details, including email, organization and subscription, plus a
process ID and a home-directory path; nor is the `get_usage` answer, which
carries the subscription type, rate-limit windows and credit amounts beside
the session totals. The private readback establishes
readiness, not proof of restored history; a prompt's outcome still
establishes continuity. The reopened adapter keeps the native session
id, but has fresh observers, sequence numbers and an empty queue. It takes
startup options again and restores neither old control handles nor historical
OAR records. [Adapter](../../packages/oar/src/runtimes/claude/session.ts),
[kernel](../../packages/oar/src/shared/session-kernel.ts).

**Session name (mapped, [#368](https://github.com/botiverse/oar/issues/368)).**
`SessionOptions.name` launches a new session with `--name`, which claude
reports as a `session_title_changed` frame and keeps in the transcript. A
resume does not pass it: `--name` there replaces the name the session has,
which may be the user's, and claude reports that name only once it has
started ([env] 2.1.292; `rename_session` exists on the control channel but
is not used). A blank name, or one with a NUL character, is refused before
launch ([session name](../spec/runtime-matrix.md#session-name)).
[Vendor test](../../sea-trial/vendor/claude-session-name.vendor.test.ts).

**Fork (mapped).** `SessionOptions.fork` with `resume: <source>` launches
`--resume=<source> --fork-session --session-id=<OAR's new id>`, so the copy
runs under the id `Session.id` reports; `fork.through` adds the hidden
`--resume-session-at=<uuid>`, which keeps the history through that assistant
message ([env] 2.1.323: the source transcript is unchanged, the copy resumes
later under its id). Before the open returns, the private `get_status`
readback must report that id in its `Session ID` row (claude names its
session in no other answer at open; the same answer carries the account
email, so it is not recorded); another id, none, or no answer within `SessionOptions.openReadbackTimeoutMs`
(default 30 seconds of active readback time) fails the open and stops the process, as does a failed write of
the request. A claude without `get_status` fails the fork open too (2.1.323
answers an unknown control request with `Unsupported control request
subtype`, which the open reports; no release without `get_status` was
run), since `Session.id` could not be confirmed. The first turn's
`system/init` repeats it as `session_id`. The anchor is the `uuid` of the turn's last root
assistant message, carried as `turn_ended.forkAnchor`. A fork through a
`tool_use` drops the saved `tool_result` and claude answers the call with
`[Tool result missing due to internal error]`, so a turn gets no anchor
when that message holds a `tool_use` or a root `tool_result` follows it:
observed on 2.1.323 for an `outputSchema` turn that completes on its
`StructuredOutput` call, an `error_max_turns` stop after a tool call, and an
abort that interrupts a tool call (the saved interruption is lost). An
aborted turn gets none in any case. An API-error failure's anchor is the
synthetic `API Error` message claude saves (observed with a 400), and a
fork through it carries what the source's next prompt carried. A manual
compaction has no anchor, and a turn after one forks normally (2.1.323).
From 2.1.341 a turn before one forks too, with the history as it was then:
neither later turns nor the summary. Earlier builds fail that open with
`No message found` (below). The copy keeps
the source's message uuids, so source anchors also fork the fork. Other
options follow `resumedSessionOptions`, as on a resume. `--resume-session-at`
is hidden and verified on 2.1.323 only. An unknown uuid ends
startup with `result/error_during_execution` and `No message found with
message.uuid of: <uuid>`, which fails the open with that text. `--name` is
passed as on a new session (the copy gets the host's name; the source keeps
its own, observed on 2.1.323 through `session_title_changed`), and the open
reads the usage baseline as a resume does, so token totals count the fork's
own turns. Forking a source still open in another live Session copies its
saved turns and leaves the source running (2.1.323; a source mid-turn is
untested)
([forking a session](../spec/runtime-matrix.md#forking-a-session),
[unit](../../tests/claude/claude-session-fork.test.ts),
[vendor](../../sea-trial/vendor/session-fork.vendor.test.ts),
[vendor cases](../../sea-trial/vendor/session-fork-cases.vendor.test.ts)).

Session listing and stored-message reading are exposed as the experimental
read-only `experimentalClaudeListSessions` and `experimentalClaudeReadSession`
on `@botiverse/oar/runtimes/claude`. They read Claude's local transcript store
under the effective environment's config home without launching Claude or
mutating the store. Listing returns Claude's session metadata (`summary`,
`customTitle`, `firstPrompt`, `gitBranch`, `cwd`, `tag`, timestamps,
`fileSize`, `archived`) with project and worktree filtering,
programmatic-session filtering, deduplication, sorting, pagination, a
deadline and credential redaction. Reading follows Claude's `parentUuid` chain
and returns SDK-shaped stored messages (`type`, `uuid`, `session_id`,
`message`, `parent_tool_use_id`, `parent_agent_id`, and observed `timestamp`)
in chronological order, with system-message filtering and pagination; a
missing, empty or malformed transcript yields an empty message list. A message
Claude took while a turn was running, such as an accepted `steer()`, is stored
as an attachment; reading returns it as the `user` message it is, in the place
it was taken. A `user` message the person did not write says so: `origin`
carries what Claude recorded, such as `{ kind: "task-notification" }`, and
`isCompactSummary` marks the summary a compaction left. Neither
reader becomes a live `Session` event stream. Rewind, reset identity
management, subagent readers and store mutations are **not exposed**. Their
design and evidence are recorded in
[decisions.md](../design/decisions.md#claude-driver-native-session-store-and-native-control-2026-12-26)
and the [local-store probe](../../experiments/claude-session-store-2026-12-26.md).
[Unit regressions](../../tests/claude/claude-session-list.test.ts),
[read regressions](../../tests/claude/claude-session-read.test.ts), and the
real-CLI [listing](../../sea-trial/vendor/claude-session-list.vendor.test.ts)
and [reading](../../sea-trial/vendor/claude-session-read.vendor.test.ts)
regressions pin these slices. Superseded `continued-in` transcripts are a
deferred, unverified edge: the readers do not follow their continuation link
yet, so both the predecessor and its continuation can appear as separate
sessions. Duplicate transcripts and concurrent controllers resuming one ID
are **unverified**.

The live stream-json control channel is exposed as
`experimentalClaudeNative(session)` on `@botiverse/oar/runtimes/claude`; it
returns a `ClaudeNativeSession` for an open Claude session (or `null` for
another runtime). `request(subtype, request?, options?)` validates a
JSON-serializable plain object, snapshots separate copies for the retained
record and wire payload, sends one native `control_request` over the existing
child, and records the request and matching `control_response` in wire order,
as `accepted` or `rejected` `runtime_refused` carrying the native reply. Known
`SessionOptions.env` credentials are redacted, and a `get_settings` reply has
its sensitive settings keys (`env`, `envHelper`, `headers`, `httpHeaders`,
`headersHelper`, `customHeadersHelper`, `otelHeadersHelper`, `apiKeyHelper`,
`awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `proxyAuthHelper`,
`proxyAuthHelperConfig`, `clientSecret`, and `clientSecretHelper`) across
`effective`, `sources[].settings`, and nested maps replaced with `"[redacted]"`
in both records and the returned `ControlResult`.
`options.timeoutMs` defaults to 30 seconds; a timeout rejects with `error`
without killing the child, and a late or duplicate reply remains a raw frame.
A timed-out call keeps `Session.configure` busy until its reply arrives, the
session exits or it is disposed.
Opening readbacks and `Session.configure` reserve the child, so native calls
are rejected `busy` while one is in flight; likewise, a reserved or pending
native call rejects `Session.configure` as `busy` until it settles. OAR
refuses its private `initialize`, `get_status` and `get_usage` subtypes without
sending them,
answers pending calls when the session exits or is disposed, and leaves native
mutations host-owned: it interprets no turn outcome. Higher-level native
mutation wrappers are **not exposed**.
[Unit regressions](../../tests/claude/claude-native-session.test.ts) and the
real-CLI [native regression](../../sea-trial/vendor/claude-native-session.vendor.test.ts)
pin this slice.

### Opening with SessionStart hooks

Claude runs SessionStart hooks before answering opening `initialize`,
`get_settings`, `get_status` and `get_usage` requests. OAR pauses each
request's `SessionOptions.openReadbackTimeoutMs` active clock (default 30 seconds) only
between native root `system/hook_started` and `system/hook_response` frames
whose `hook_event` is `SessionStart`, paired by `hook_id`. After the last
running hook responds, the request has only its unused active time left.
Overlapping hooks count once, repeated starts do not reset the allowance,
and all readbacks in one open share at most ten minutes of paused time.
Other hook events and child-agent hooks do not pause it. An exit or native
initialization failure still rejects immediately.

If that pause allowance runs out, opening fails with the names of the hooks
still running, and OAR kills the process tree. The error does not copy hook
stdout, stderr or output. Hook frames remain in the record stream; private
readback answers remain excluded. Fresh opens without resume, effort or
serviceTier still return after spawn, with no extra handshake or hook wait.

Observed with real CLI hooks and aimock on 2.1.292 and 2.1.304 (2026-10-20): effort,
serviceTier and a cold resume waited past a shortened active deadline;
exceeding the shortened pause allowance rejected and stopped the hook
process. No model request was sent by opening; the resume's original
conversation was created against the local provider.
[Native regressions](../../sea-trial/vendor/claude-open-hooks.vendor.test.ts)
use short internal limits; [virtual-clock tests](../../tests/claude/claude-open-hooks.test.ts)
pin overlapping hooks, the shared cap and the remaining active budget.

### Interrupted input

A plain interrupt preserves unread steering input. On 2.1.293, the
`control_response` receipt's `still_queued` listed its UUID and a later
provider request contained the input, so OAR does not emit `input_dropped`
from that interrupt or from its result. The installed binary documents
`cancel_queued: true` as a separate interrupt option, advertised by
`interrupt_cancel_queued_v1`. OAR sends it only when that capability has
been declared by `system/init` and OAR has written a prompt-like input that
has not received `command_lifecycle started` yet. This includes the short
window before `queued` arrives. All other aborts use an ordinary interrupt.
The bulk option also removes queued task notifications without UUIDs; those
notifications are not listed in the receipt. It does not clear OAR's held queue.

The native `command_lifecycle cancelled` returns the input via `input_dropped`
only if that prompt-like input has not received `started`. It clears the
pending input even without an OAR abort request. After `started`, an ordinary
abort also ends with `cancelled`, after the turn's result; this is not an input
discard and remains native-only. A matching input wait resolves as `aborted`
on the drop, without synthesizing `turn_ended`. The status becomes idle only
if no other native turn is running. An `awaitIdle` during that other turn
continues until it too ends.

Without the declared capability, the ordinary interrupt targets the running
turn; a pending prompt reported in `still_queued` may run afterward. No
cancellation is inferred from an absent echo or an empty `still_queued`.
[Plain-interrupt probe](../../experiments/input-interruption-2026-10-08.md).
Four Claude 2.1.292 recordings with a scripted provider pin the distinction:
[collision](../../tests/replay/fixtures/claude-cancel-queued-collision.raw.jsonl),
[before start](../../tests/replay/fixtures/claude-cancel-queued-before-start.raw.jsonl),
[cancel-queued after start](../../tests/replay/fixtures/claude-cancel-queued-after-start.raw.jsonl),
and [ordinary interrupt after start](../../tests/replay/fixtures/claude-plain-interrupt-after-start.raw.jsonl).
The before-start case has no init or result at all. Adjacent `.stdin.jsonl`
files preserve each experiment's requests; the after-start experiment forced
`cancel_queued`, whereas OAR sends an ordinary interrupt once `started` is known.

### Held queue ownership

`queue()` records acceptance with `queued: "adapter"`. Dispatch adds a
separate prompt request with `carries: [originalInputId]` (the queue request
id when no input id exists), preserves the original native input UUID and
answers only that new request. The original queue response stays unchanged;
conversation views retain one logical input. Held ownership keeps status
running through the gap before dispatch, including synchronous terminal
observers, so a new prompt cannot overtake the FIFO. Withdrawal remains
possible until dispatch begins. A thrown transport write is not a native
refusal: the input stays held and withdrawable without automatic retry.
[Record and replay tests](../../tests/adapter-held-queues.test.ts) and
[transport boundary tests](../../tests/adapter-held-queue-boundaries.test.ts)
use controlled processes with the runtime's actual projection dialect.

### Manual compaction

`manualCompaction` declares support with `activeTurn: "reject"`; opened
sessions expose [`compact()`](../spec/manual-compaction.md). OAR reads
`initialize.commands` on this same process (consuming its account fields
privately), requires `compact.builtin === true` with no non-builtin entry of
the same name, then writes `/compact` with its control request UUID. It waits
for that command's start, a root manual `compact_boundary` and the matching
`result.user_message_uuid`; a normal result alone is not evidence. Native
`system/status.compact_result: "failed"` wins even over a successful ordinary
result, and `commands_changed` between validation and the boundary makes the
result `failed` / `command_changed`.

Busy sessions are refused, because native queued slash commands can be
reparsed as project or user commands before execution. The idle catalog read
and write are not atomic, and OAR does not reload or replace user commands. A
signal already aborted at invocation refuses dispatch. After dispatch, a
caller timeout or signal ends only the wait: the session stays compacting,
ordinary prompts and repeated compaction are busy, and held queue input runs
after native completion. Disposal still stops the process. Native failure and
resumed prompt replacement are covered by the
[control regressions](../../sea-trial/vendor/manual-compaction.vendor.test.ts).

A queued compact cancelled through native `command_lifecycle: cancelled`
returns `aborted`. After the command starts, `abort()` still sends interrupt,
but Claude reports the interrupted compaction as `compact_result: failed`, so
OAR returns `failed/native_failed` with that frame, without classifying its
error text; the ordinary turn's `aborted` outcome follows OAR's cancellation
convention and does not change this compaction result.

The [same-session initialize control](../../experiments/manual-compaction/claude-initialize-effects.ts)
on 2.1.316 repeated the provenance query three times: SessionStart and MCP
initialization each stayed at one, the changed permission mode stayed
`plan`, and settings, system instructions and tools were unchanged. Query
failure or timeout is distinct from a command override; disposal ends the
wait and prevents a late response or dispatch.

### Prompt, steering, queueing, and abort

**Prompt (mapped):** `prompt(string)` records a `prompt` request and answers
it `accepted` once the user message is on stdin, or `rejected` `busy` while a
turn or a natively queued prompt is owned. A `system/init` before a queued
prompt has started is a separate spontaneous turn, with no prompt attached.
A basic turn's frames are `system/init`, several `system/thinking_tokens`, a
`rate_limit_event` (not on every turn), one `assistant` frame per content
block (thinking, then text) and `result/success`, plus the prompt's `user`
echo that `--replay-user-messages` adds; the number of frames varies from
turn to turn. The [multi-turn fixture](../../tests/replay/fixtures/claude-multi-turn.raw.jsonl)
holds two such turns, recorded without the echo.
[Projection](../../packages/oar/src/runtimes/claude/projection.ts).

**Native input/turn attribution:** OAR generates an `inputId` UUID when
omitted, and writes it as the user frame's `uuid`. An input is registered
for these facts when OAR actually writes it as a prompt: a `prompt`, a
`queue()` written while idle, or a held queue message a turn end drains. A
steer never is: its queued/started frames are not projected as turn facts,
and its replayed user message already reports its landing. For a registered
input, claude's `command_lifecycle queued` (`input_queued`) establishes that
it has not started; the matching `started` (`turn_active { inputId }`)
begins its turn, and the next root `result` ends it. A turn that ends
between queued and started is a separate spontaneous turn. Claude can also
fold a queued input into an ongoing notification turn at a tool boundary:
its replayed user message precedes `started`, without a new init. That input
is delivered normally and shares the following result. `completed` is not a
turn boundary: it follows the prompt's result, but for a steer can precede
that result. Without a matching queued report, the existing
request/init/result behavior remains.

On Claude 2.1.326 a background shell finishing after idle triggered a root
`system/init`. OAR reported the notification turn running from that frame.
Input delivered during its foreground tool call joined the turn. With a
text-only reply, Claude started the input after the notification result.
[Native delivery controls](../../sea-trial/vendor/stream-json-notification-delivery.vendor.test.ts)

`input_queued` only arms the pending input: it changes neither status nor
the input's place in the view (a prompt stays `running/waiting_model` from
its request). A conflicting native turn moves its input to pending and
removes only its empty provisional segment. That turn's result restores
`waiting_model` for the pending prompt; its matching start places the input
before its own turn. `awaitIdle` waits through the intervening result until
the pending input completes or is cancelled.

The notification's root `system/init` can arrive after OAR writes the prompt
but before its `queued` receipt. OAR retains that init until `queued` proves
the prompt has not started, then emits `input_queued` followed by `turn_active`
without an inputId in that same queued frame. It does so only for an init
observed since this write, still active and unclaimed by `started`, and not
already reported as spontaneous. This keeps the notification's text in its
own turn in both live views and record replay. Repeated init or queued frames
do not report that spontaneous start again.

`promptAndWait` sends a UUID by default (or the caller's `inputId`) and uses
these facts to return only that prompt's answer. `awaitTurnEnd(session, seq,
inputId)` and `turnEndAfter(records, seq, sessionId, inputId)` can use the same
correlation. Without `inputId`, those lower-level helpers still return the
first root end after the cursor. A process exit always releases the wait.
Direct `session.prompt()` callers can pass `result.request.body.inputId`
(with the prompt body narrowed) to those helpers, including generated IDs.

**Use a fresh inputId for every resend.** Claude remembers message UUIDs,
including cancelled queued inputs and messages in resumed sessions. Reusing
one can produce only a replayed user message and/or `completed`, without a
turn. For a registered prompt-like write with no `queued` or `started`
since that write, OAR reports `input_dropped` with `reason: "runtime_refused"`,
`failure: "invalid_request"` and `message: "claude ignored the input: its inputId was already used in this session"`.
This frees the prompt slot; input-scoped waits return that failed outcome
without waiting for a turn or killing the process. A replay after `queued`
or `started` is not a duplicate refusal. These facts reset on every write,
so reusing an id previously queued and cancelled is still detected.

[Recorded regressions](../../tests/claude/claude-duplicate-recordings.test.ts)
cover resend after cancellation, reuse after resume, and a queued prompt
folded into a notification turn. Each keeps the original stdin and stdout
sequence, with local paths removed.

Evidence: Claude 2.1.292 with a scripted provider, no account:
[notification collision](../../tests/replay/fixtures/claude-workflow-prompt-collision.raw.jsonl)
and its [two host writes](../../tests/replay/fixtures/claude-workflow-prompt-collision.stdin.jsonl),
plus the [mid-turn steer order](../../tests/replay/fixtures/claude-steer-lifecycle.raw.jsonl).
[Regressions](../../tests/claude/claude-command-lifecycle.test.ts) keep live
records, pure projection and replayed status/view in agreement.
The [init-before-queued regression](../../tests/claude/claude-init-before-queued.test.ts)
uses two further Claude 2.1.292 recordings with a scripted provider: a prompt
written 20 ms after a background Bash task's notification saw init first;
at 0 ms it saw queued first. It also checks a prompt written while the task
is still running, and cancellation while the notification turn remains active.

**Steer (mapped, landing observed):** `steer()` writes stdin and records
`accepted`, which hands delivery to the adapter and does not prove model
receipt. In multi-step turns claude absorbs the input at the next model step:
a steer issued after the first `tool_call_started` of a two-tool turn landed
in the same turn's final text with one `turn_ended`. Input arriving after the
last step becomes a subsequent turn.

On 2.1.293, `haiku` selects Haiku 5.5. In the scripted two-step probe,
the mid-turn input reached the next Messages API request as a `role:
"system"` entry in `messages`, before the same turn ended. Haiku 4.5 on
2.1.292 and 2.1.293 carried it in a user entry. The replay echo and its UUID
were unchanged ([probe](../../experiments/claude-293-compatibility.ts),
[2026-10-07 report](../../experiments/runtime-version-checks/2026-10-07.md#claude-code-21293-evening-follow-up)).
aimock's normalized chat messages omit that system entry;
provider-inclusion tests inspect the original request body, separately from
the native acknowledgement.

**Input identity:** the input's `inputId` is the stream-json message `uuid`,
and OAR passes `--replay-user-messages`; the echo becomes a `user_message`
event (`evidence: "acknowledged"`), separate from evidence of model
consumption. The [conversation contract](../spec/conversation.md) owns echo
mapping, including steer → queue fallback; the
[steer delivery probes](steer-delivery.md) hold the native observations.

**Images (mapped):** `InputOptions.images` become base64 `image` content
blocks ahead of the text block in the stdin user message (prompt, steer and
queue alike); claude forwards them to the Messages API unchanged
([vendor test](../../sea-trial/vendor/images.vendor.test.ts)). Live (claude
2.1.284, 2026-09-29): asked the color of a plain green PNG named `probe.png`,
it answered `green`. The echo's `user_message.input` stays the text alone.

With empty text and images, OAR sends only image blocks on stdin. Claude
2.1.293 still adds its own system reminder and image-source label to the
provider request; neither is an empty user-text block. Verified with the
[image-only provider test](../../sea-trial/vendor/image-only.vendor.test.ts), without a login.

**Queue (mapped):** `queue()` is adapter-held (`capabilities.queue.durable:
false`), drained one message per turn end; acceptance and dispatch records
are under [held queue ownership](#held-queue-ownership), and the native
start still names the original input. A queue while idle is written after
its acceptance is recorded. Once written, its reservation prevents another prompt even before
the native start. An accepted interrupt alone does not release it: the
next held input waits for a native end or cancellation receipt. `withdraw(inputId)` takes a held message back before a turn
end writes it (`accepted`) and answers `not_queued` once it is on stdin;
this is independent of the native bulk cancellation used for a pending prompt
([input cancellation](input-cancellation.md),
[test](../../tests/claude/claude-session-withdraw.test.ts)).

**Abort (mapped):** `abort()` records an `abort` request whose id is the
`control_request` id and sends `control_request/interrupt`; claude's
`control_response` (`still_queued: []`) is that request's `accepted`
response, and the turn ends on claude's own `result/error_during_execution`,
which the fold classifies `aborted` because OAR's interrupt was outstanding.
A late abort is rejected `no active turn`. Before dispatch, OAR takes one
asynchronous descendant-identity observation with a one-second wait limit.
A timeout still sends the interrupt and leaves cleanup unverified. If the
turn ends during that wait, no interrupt is sent and held input resumes.
Repeated aborts reuse that turn's observation; a later or resumed turn gets
fresh evidence. See the [cancellation ownership contract](../spec/record-stream.md)
for queue, refusal and cleanup boundaries.

If claude exits before replying and before OAR's fallback, each pending
interrupt is answered once with `rejected: runtime_exited`. If the turn is
still running ten seconds after the first interrupt was sent, OAR accepts its pending
interrupts before terminating the process using the cleanup described below.
A late `control_response` remains a frame only. The timer follows the turn,
even after an interrupt acknowledgement, and is cleared when the turn ends
or a native drop leaves no turn or prompt pending;
a native refusal cancels only that attempt. The folds read exit after an
accepted abort as `aborted`, and an unrequested exit as `failed:
runtime_exited`. A native `result` arriving first keeps its own outcome.
Continue after forced termination by resuming the
session. [Exit and deadline tests](../../tests/claude/claude-session-death.test.ts),
[real-binary transport-fault test](../../sea-trial/vendor/abort-fallback.vendor.test.ts).

**Unreachable runtime:** a `dispose` mid-turn ends with `request dispose`,
`response exited` (code 143) and no `result` frame, so the turn end for
observers is the exit itself, read as `aborted` from the dispose request.
The exit code remains unchanged. When claude dies on its own (SIGKILL), the
stream gets `response exited` with `requestId ""` and code `null`; the kernel
then rejects every prompt/steer/queue/abort `runtime exited` and answers a
later `dispose` `accepted`
([test](../../tests/claude/claude-session-death.test.ts)).
[Phase probe](../../experiments/claude-stream-json-phases.ts),
[adapter probe](../../experiments/claude-session-adapter.ts),
[queue probe](../../experiments/session-queue.ts).

### Usage limits

Claude Code 2.1.325 reported a weekly limit on a synthetic assistant
frame with `error: "rate_limit"`, `api_error: "usage_limit_reached"` and
status 429. This ends the turn as `quota`, even when
`api_error_params` is absent or no `rate_limit_event` preceded it. When
available, `api_error_params.rate_limit_info` supplies the native
`rateLimitType` (for example, `seven_day`) and the blocked limit's
`resetsAt`, converted from Unix seconds to UTC. [Captured frames](../../tests/fixtures/claude-synthetic-failures.json).

For a generic `rate_limit`, the latest separate `rate_limit_event` can
establish that a subscription limit is exhausted: it must report
`status: "rejected"`, a reset, and no available paid overage. Otherwise the
outcome is `rate_limited`. A later event replaces the earlier reading. A
host treats a reset already in the past as unknown. [Replay tests](../../tests/claude/claude-limit-reset.test.ts).

Claude-generated assistant frames marked `is_api_error_message: true` or
`message.model: "<synthetic>"` remain in the native stream. Their diagnostic
text supplies the failed turn's reason and stays out of model output.
`verification_required` maps to `auth`; `overloaded` maps to `overloaded`
even when only the result carries the HTTP status. A native
`stop_reason: "refusal"` takes precedence over the CLI's error category
and reports `model_refused`. [Failures](#failures).

### Observation, children, and history

Claude Code 2.1.330 sent two completed `assistant` frames from a scripted
Task child. Both named the spawning call in `parent_tool_use_id` and the
same model in `message.model`. OAR emits the first observed model and any
change on that full child path. CLI-synthesized errors contribute no model.
The root still reads its selection from `system/init`. A 2.1.292 child that
reported Haiku is also covered by [recorded replay](../../tests/replay/fixtures/claude-usage-subagent-compact.projected.txt).

**Mapped:** every JSON frame enters the stream verbatim in `native` (of a
Frame, or of the response record for a control reply), except the raw
`get_settings` effort read-back at open (which is emitted as a redacted
`control_response` frame keeping only `applied: { effort }`), so message
identity, input echoes, control replies and telemetry are there even where OAR
has no event for them. OAR requests `--include-partial-messages` on both new sessions
and resumes. Every `stream_event` becomes a frame, including message/block
boundaries, signatures and partial tool JSON. Text and thinking deltas become
`text_delta` and readable `reasoning`, with the API `message.id` carried from
`message_start` as `messageId`. A completed `assistant` block only projects
text or reasoning that was not already streamed. Redacted and empty thinking
remain distinguishable. Final result usage is unchanged.

Claude 2.1.293 emits each completed block just before its
`content_block_stop`; several completed blocks can share one API message ID.
Deduplication tracks blocks independently within each agent's message, so
parallel child output does not suppress root output or another child. A
`message_stop` releases that agent's partial projection state; its raw
records remain available.

Tools start once, with their original IDs. A partial `content_block_start`
for `tool_use` gives `tool_call_started` without input. Each
`input_json_delta.partial_json` becomes `tool_call_input_delta {callId, delta}`,
using the block index within that agent's current API message to find the
call. OAR does not parse or accumulate these fragments in the adapter. The
completed `assistant.tool_use` emits `tool_call_input` with the complete
input, replacing the preview even if it differs from the fragments. Without
a partial opening, including children that only report completed blocks,
the original single `tool_call_started` carries the full input.

`SessionView` appends argument text and sets `inputPartial: true` after a
delta; the complete input clears it. Interrupted tools retain any partial
input, and later input can replace it without changing their ended state.
Hosts consuming events directly must allow the opening event to have no
input and use the complete input event before parsing arguments.

Evidence: the [Claude 2.1.292 recording](../../tests/replay/fixtures/claude-tool-input-stream.raw.jsonl)
from 2026-10-10 uses a mock provider and local MCP echo tool, with sanitized
paths and no account. A root tool's 20 KB input arrives in 313 fragments,
then the complete assistant block, then `content_block_stop`. The fragment
sizes reflect the mock provider's 64-character chunk setting, not a native
guarantee. A child in the same recording has only a completed block.
[Replay assertions](../../tests/claude/claude-tool-input-stream.test.ts)
pin both paths and preserve every raw frame;
[native regression](../../sea-trial/vendor/tool-input-stream.vendor.test.ts)
checks long, escaped Unicode input on new and resumed sessions.

This emits more, smaller records, comparable to Codex's streamed deltas;
hosts retaining records should budget for them. `events(observer,
{ coalesceText: true })` combines consecutive text and readable reasoning
without duplicating the completed block. It changes the consumer view only;
every raw frame stays available. [Native streaming][native-output],
[projection](../../packages/oar/src/shared/stream-json/content.ts),
[native regression](../../sea-trial/vendor/claude-partials.vendor.test.ts).

**Attributed:** frames carrying `parent_tool_use_id` get
`agentPath = [...parentPath, taskCallId]`, where `parentPath` is the agent
that issued that Task call, so nested sub-agents nest the path. A Task
sub-agent's `user` and `assistant` frames arrive with that path; the root
additionally emits the `system/task_*` frames read as task events (mapping
table above), for subagents and background commands alike
([record stream](../spec/record-stream.md)). When a
background task ends while the session is idle, claude starts a spontaneous
turn of its own to handle the result [env 2.1.284]. Child records arriving
after the parent's `result` still enter the stream (nothing is gated on turn
state). With 2.1.293, a background Task against the scripted provider
reported complete child thinking/text blocks after the root result, but no
child `stream_event` frames. The partial-output flag does not make that
native child path incremental; its completed blocks remain the source of
child events. There is no separate child session handle; `stopTask`
addresses a native task id ([task control](#native-task-control)). A
subagent's spend is in the session total but has no `byAgent` entry of its own: it is `unattributed`
([tokens](#token-totals)). The interleaving of concurrent children is
**unverified**. [Native subagents][native-subagents].

`rawEvents(observer, cursor)` replays the retained records after `afterSeq`
for the lifetime of the adapter process (a mid-turn subscribe replays exactly
the retained records and continues live; a full replay equals `records()`);
it is not a history API across processes. The
[recording helper](../../sea-trial/record/claude.ts) scrubs frames for
projection tests; it is not a public raw/replay interface.

### Service tiers

Claude 2.1.293 has both required native seams: a per-process
`--settings '{"fastMode":true}'` flag and the pre-turn `initialize` control
response's `fast_mode_state`. `SessionOptions.serviceTier: "fast"` uses that
flag on new sessions and resumes; `default` explicitly sends false. This
changes no user settings file. Any other tier is refused before launch.
`list_models` supplies `supportsFastMode`; OAR lists `serviceTiers: ["fast"]`
only when it is true. `default` is an opt-out, never a menu entry.

Before returning the session, OAR requires `on` for fast or `off` for
default. By default, `off`, `cooldown`, an absent report or a native rejection
cannot confirm requested fast, and opening fails with both the request and
native status/reason. With `SessionOptions.serviceTierFallback: "default"`,
a successful `initialize` reporting `fast_mode_state` `off` or `cooldown` when
`serviceTier: "fast"` was requested is accepted; absent/unknown states, unknown
tier names, `initialize` errors, and timeouts still fail the open. Private
`initialize` remains unrecorded, so `Session.serviceTier()` stays `null` until
turn 1's `system/init` or `result` reports `default` or `fast`. The wait has
the same `SessionOptions.openReadbackTimeoutMs` active budget (default 30 seconds) and bounded
[SessionStart hook pause](#opening-with-sessionstart-hooks); failure stops the child.
Native error answers to this `initialize` or the effort `get_settings`
call are retained as `{ method, native }` in the thrown error's `cause`,
with known session credentials redacted. Successful `initialize` and
`get_settings` answers are never attached, even on a readback mismatch:
they include private account details and merged settings. Spawn failures
retain their existing safe diagnostic fields without the original Node error
or its arguments.
`get_settings.effective.fastMode` is **not** sufficient: it is configuration
intent, and `applied` currently carries no fast-mode status. Sonnet with
fastMode true still reports off and is correctly refused before a model call.
From 2.1.354 so does the `opus` alias: it resolves to `claude-opus-5-6`, for
which claude reports `off`. Name a model whose entry lists the tier, such as
`claude-opus-5-5`, or set `serviceTierFallback`.

On Claude 2.1.329, `get_settings` reported only the last `--settings`
value when given an inline object and a settings file in either order.
Whenever OAR supplies its own settings
([`claudeSettingsArgs`](../../packages/oar/src/runtimes/claude/launch-args.ts)),
open refuses both `--settings VALUE` and `--settings=VALUE` in `launchArgs`
with `UnsupportedOptionError("launchArgs")` before starting Claude.
When OAR supplies no settings, the host may pass a settings file or inline JSON.

Success confirms the requested tier at open, but produces no
`service_tier` event (the initialization response is not recorded,
[above](#session-creation-and-resume)); `Session.serviceTier()` remains null until a turn
reports it through `system/init` or `result`. Those reports map `on` to
fast, `off` and temporary `cooldown` to default. Native reasons remain in
the frame. A provider can downgrade fast after opening, so this is
observable state rather than a promise about future capacity or billing.

Real-binary tests in a fresh Claude config directory confirmed Messages
`speed: "fast"`, its removal on a resume with default, and fast again on
another resume. No real model account was used. See the
[native regression](../../sea-trial/vendor/service-tier.vendor.test.ts) and
[dated evidence](../../experiments/service-tier-2026-10-08.md).

### Models, instructions, and context

**Mapped:** `--model` selects the initial model; `model()` folds the `model`
event OAR reads from each `system/init` frame, so it is `null` until the
first turn's init frame (`haiku` reads back as `claude-haiku-5-5` since
2.1.293, `claude-haiku-4-5-20251001` before).
Opening with a model that does not exist succeeds; the first turn fails with
claude's "issue with the selected model" message (`error: model_not_found`,
`api_error_status: 404`), classified `model_unavailable`
([failures](#failures)). `listModels` sends
the token-free `list_models` control request from a process started in
`ListModelsOptions.cwd` (the host's cwd by default); the answer preserves
selector versus resolved ID, disabled entries, and effort choices
(`supportedEffortLevels` per model; Haiku 4.5 lists none).
The list is the server's model rows as claude filters them, not the
binary's built-in catalog. On one account (2026-11-12), claude 2.1.319,
whose catalog stops at Fable 5.1, listed `claude-fable-5-2` enabled (effort
low to max), and a turn with `--model claude-fable-5-2` succeeded; the only sign was
the stderr line `[claude-code:unrecognized_model]` (claude assumes a default
context window). 2.1.283 on the same account listed `claude-fable-5-2`,
`claude-sonnet-5-5` and `claude-haiku-5-5` disabled with "Update Claude Code
to use this model", which `listModels` returns as the entry's
`disabled.reason`; the text is claude's own (static reading of 2.1.283: a
row whose model its catalog does not know is disabled with it). 2.1.319 also
disables a row whose `min_claude_code_version` is above its own version with
"Requires Claude Code v<version> or later" (static reading; not exercised).
On another account, listings from 2.1.284, 2.1.288 and 2.1.292 held five
rows, with no 5.2 row and no disabled hint. What decides that is not
established, and a model missing from a listing is not shown to be unusable
or to need an upgrade.
The listing process starts with hooks and MCP servers switched off
(`--settings '{"disableAllHooks":true}' --strict-mcp-config --mcp-config
'{"mcpServers":{}}'`; claude 2.1.x measured: without them a listing fires the
user's SessionStart hooks and starts every configured MCP server before being
killed; with them the answer is the same models, faster. User settings stay
loaded, so authentication is unaffected).
[Catalog](../../packages/oar/src/runtimes/claude/list-models.ts),
[readback probe](../../experiments/session-model-readback.ts),
[unit test](../../tests/claude/claude-session-model.test.ts).

**Effort (mapped, confirmed at open, redacted into the stream).** `SessionOptions.effort`
is `--effort <level>` (2.1.284: low, medium, high, xhigh, max) on a new
session and on `--resume` alike; the Messages API request then carries
`output_config: {effort}` beside `thinking: {type: "adaptive"}` (`low` on the
first turn, `high` after a resume asking for it:
[vendor test](../../sea-trial/vendor/effort.vendor.test.ts), claude-aimock).
claude keeps no effort per session: a resume without `--effort` sends its
default (`medium`) whatever the session ran before
([experiment](../../experiments/effort-channels.ts)). No frame names the
level (`system/init` carries only `per_turn_effort_active`; `assistant` and
`result` nothing). The transcript does, as `effort` / `perTurnEffort` on each
assistant message (live 2026-09-29: `low`, then `medium` after the resume),
but OAR never reads transcripts.

Four cases change the level without a word on stdout:

- an unknown value only warns on stderr (`Unknown --effort value 'bogus'`,
  ignoring it for the default effort, `medium`);
- a known level the model lacks is lowered silently, with nothing on stderr
  either: `xhigh` on Opus 4.6 or Sonnet 4.6 applies `high`, while `max` on
  Opus 4.6 applies `max`;
- a model without effort (Haiku 4.5) sends none, whatever the level, also
  silently;
- a `maxEffortLevel` setting or `CLAUDE_CODE_EFFORT_LEVEL` can clamp or
  override the flag ([sym] 2.1.284 setting docs). When `SessionOptions.effort`
  is given, OAR clears inherited `CLAUDE_CODE_EFFORT_LEVEL` from the child
  environment before applying `SessionOptions.env` so ambient shell settings
  cannot silently override `--effort` (an explicit `SessionOptions.env.CLAUDE_CODE_EFFORT_LEVEL`
  still wins; omitting `SessionOptions.effort` leaves the inherited variable
  unchanged).

So the adapter asks claude before the session opens with the token-free
`get_settings` control request, answered once the SessionStart hooks ran
(30 seconds outside the bounded hook pause, or
`SessionOptions.openReadbackTimeoutMs`). Its `applied.effort` is "what will actually be sent to
the API", `null` when the model takes none; the first three cases read so
in its answer on 2.1.292 ([env] 2026-10-14; the 4.6 and Haiku 4.5 refusals
are pinned by the [vendor test](../../sea-trial/vendor/effort.vendor.test.ts),
claude-aimock). OAR keeps no per-model table of
levels: by default, anything but the requested level refuses the open with claude's
word and stops the process: `claude applies effort medium for
claude-opus-5-5[1m] although bogus was requested`, `claude applies effort
high for claude-opus-4-6 although xhigh was requested`, `claude sends
no effort for claude-haiku-4-5-20251001 (the model takes none), so effort low
would be dropped`. With `SessionOptions.effortFallback: "lower"`, an open also
succeeds on fresh, resume, and fork sessions when both the requested level and
the string `applied.effort` lie on Claude's ordered scale
(`low < medium < high < xhigh < max`) and the applied level is strictly lower
than requested; with `SessionOptions.effortFallback: "any"`, any valid level on
that scale (lower or higher than requested, for example when a third-party model
or local configuration overrides `--effort` upward) is accepted and reported
truthfully through `Session.effort()`. In both modes, `null` (models without
effort), unknown requested or applied levels, and `get_settings`
errors/timeouts/exits are still refused (and `"lower"` still refuses upward
escalation). Because the raw `get_settings` answer dumps the merged settings of
every source (hooks, permissions, any `env` block) verbatim, the adapter
consumes the raw reply and reports a redacted `control_response` frame keeping
only `applied: { effort }` (replacing all other `response.response` keys with
`"[redacted]"` and stripping other `applied` keys) with
`{ kind: "effort", effort }` whenever `get_settings` ran at open (`effort` or
`modelRequests` set) and reported a string `applied.effort`
([decision](../design/decisions.md#recording-claudes-effort-read-back-2026-09-29)).
`Session.effort()` therefore reports the confirmed applied effort immediately
at open whenever `get_settings` ran (and stays null when neither `effort` nor
`modelRequests` was given). On Claude Code `>= 2.1.284`, a running process
exposes `Session.configure`, which sends Claude's `set_model` and
`apply_flag_settings` controls, then waits for a
redacted `get_settings.applied` read-back before admitting held input. The
native success acknowledgement alone is not trusted because Claude can ignore
or clamp an effort level. A model-only change reports an explicit null effort
when the selected model takes none. Older or unreported versions omit
`configure`
([live configuration](live-configure.md)).
[Adapter](../../packages/oar/src/runtimes/claude/session.ts),
[read-back](../../packages/oar/src/runtimes/claude/effort.ts),
[open read-backs](../../packages/oar/src/runtimes/claude/open-settings.ts),
[unit test](../../tests/claude/claude-session-effort.test.ts).

The `haiku` alias's model, Haiku 5.5 since 2.1.293, takes effort: it reports
the requested `low` in `get_settings` and sends `output_config.effort: "low"`
with adaptive thinking, while explicit Haiku 4.5 reports null and sends no
effort on both 2.1.292 and 2.1.293
([probe](../../experiments/claude-293-compatibility.ts)). The refusal test
therefore selects Haiku 4.5 by its full ID, not the moving alias.

Replace/append instructions map to `--system-prompt-file` and
`--append-system-prompt-file`; native harness metadata may remain alongside
replacement text. The vendor test checks that the configured instructions
survive manual `/compact`.
On resume, Claude 2.1.316 first sends its saved prompt snapshot. New
`systemPrompt` and `appendSystemPrompt` values are accepted and forwarded but
apply only after the next native compaction replaces that snapshot; an
omitted one keeps its saved value only until compaction, then the new-session
default applies. **Pass the current prompts on every open** to retain them
after compaction, repeated text included; OAR neither compares values nor
rewrites history. `Runtime.resumedSessionOptions` declares both options as
`next_compaction` / `saved_until_compaction`
([resume contract](../spec/runtime-matrix.md#resumed-session-options)).

The [regression](../../sea-trial/vendor/resume-system-prompt.vendor.test.ts)
checks supplied and omitted values on the same native session before and
after `/compact`, with the runtime's `compact_boundary` confirming completion.
The earlier
[pre-compaction observation](../../experiments/runtime-version-checks/2026-10-23.md#resumed-system-prompts)
missed this later effect and does not justify refusing the options.
[Adapter](../../packages/oar/src/runtimes/claude/session.ts),
[vendor test](../../sea-trial/vendor/claude.vendor.test.ts).

OAR writes each explicit prompt to a mode-0600 file in a private mode-0700
temporary directory. Only paths appear in the child command line; the
files are removed on process exit or opening failure. Empty strings remain
explicit prompts. Unix permissions are checked in the unit test; on Windows
Node uses the directory's inherited ACL. The native regression sends both
replacement and appended multiline prompts longer than the Windows command
line limit and checks the actual provider request, using Claude 2.1.309
and a local scripted provider
([files](../../packages/oar/src/shared/prompt-files.ts),
[cleanup test](../../tests/claude/claude-prompt-files.test.ts),
[native test](../../sea-trial/vendor/claude-prompt-files.vendor.test.ts)).

Context fullness is what the root agent's latest model call sent: its
assistant frame's input, cache-read and cache-creation tokens (claude's own
status-line reading; the frame's `output_tokens` is the stream's start, so
output is left out), with the window from `result.modelUsage` for that
call's model. The turn's `result` frame carries it as `usage.context`
(`Session.contextUsage()` folds it). The `result` frame's own `usage` is
not the context: claude sums it over every main-loop call of the turn
(recorded, 2.1.292: two calls of 21,426 and 22,450 tokens gave 43,876; the
result's `usage.iterations` keeps the last call alone), so read as the
context it counts a turn of N tool round trips about N times, past the
window. A subagent's calls and a message claude makes up (`<synthetic>`) are
not the root's context. After a `compact_boundary` the context is unknown
(`tokens: null`) until the next call: claude's `post_tokens` counts the kept
messages only. A turn that calls no model and compacts nothing (a local
command) reports no context, and the previous reading stands. The same latest
non-synthetic root `assistant` frame also supplies `UsageReport.cacheWriteByTtl`
from `message.usage.cache_creation` (`ephemeral_5m_input_tokens` as `"5m"`,
`ephemeral_1h_input_tokens` as `"1h"`), emitted on the turn's `result` `usage`
event so hosts can see the most recent model call's cache-write TTL tier without
reading native files.
[Usage calculation](../../packages/oar/src/runtimes/claude/context-usage.ts),
[test](../../tests/claude/claude-context-usage.test.ts),
[native usage](https://code.claude.com/docs/en/agent-sdk/cost-tracking).

`Session.contextBreakdown()` asks claude itself what fills the window: the
`get_context_usage` control request with `detail: "full"`, the data `/context`
draws. claude 2.1.292 answered without a model call, and mid-turn in 0.5 s
while a Bash tool ran; each read does send the provider a batch of
`/v1/messages/count_tokens` requests (16 with tool search off and 28 with it
on, for one MCP tool, one agent, one memory file and 14 skills; more with
more), so a host reads it when the user asks and does not poll. Its `categories` keep claude's names and order (System
prompt, System tools, System tools (deferred), MCP server instructions, MCP
tools, MCP tools (deferred), Memory files, Skills, Custom agents, Messages,
Autocompact buffer, Free space); its kinds `used`, `deferred`, `buffer` and
`free` become `used`, `deferred`, `reserved` and `free`, and any other kind
is kept as `unknown`. `tokens` is `totalTokens`, the sum of the `used`
categories; `contextWindow` is `maxTokens`, which every category but the
deferred ones sums to. Four lists itemize their category: `memoryFiles` by
path, `skills.skillFrontmatter` by name, `agents` by agent type, and
`mcpTools` by tool name under the MCP category the answer has. `isLoaded`
does not follow the category (with tool search off the only category is MCP
tools, yet every tool says `isLoaded: false`), so it splits the tools only
when both MCP categories are there. The answer is consumed before the
projection, so it enters no record; a refusal rejects with claude's words,
and from the start of a dispose, and after the exit, the answer is null.
[Reader](../../packages/oar/src/runtimes/claude/context-breakdown.ts),
[test](../../tests/claude/claude-context-breakdown.test.ts).

### Latest model request

Open a session with `modelRequests: "latest"` to read the complete Anthropic
Messages body Claude recorded for its most recent answered root request.
`await session.lastModelRequest()` returns the model, provider when reported,
an approximate build time from the request file, and the recorded body.
Fresh, resumed and forked sessions start with no reading. A session opened
without this option has no reader.

Claude Code 2.1.274 introduced the index that joins an answered request to its
root message. OAR requires that version or later and checks the effective
capture directory at open. Fresh capture worked at that floor. A resumed
open on 2.1.274 failed Claude’s separate session-identity check because
that version did not implement `get_status`. Fresh, resumed and forked
capture were verified on 2.1.326. If a root assistant frame arrives first, a read
waits up to two seconds for the complete attribution and body. On 2.1.326 the
measured delay was 7 to 14 ms. Reads keep rejecting a missing attribution
until the expected entry or a newer one arrives. An
aborted or failed turn releases its own waits, so an earlier answered request
can still be latest. A read returns `null` once disposal begins or the process
exits. [Contract and native evidence](../spec/model-request.md)

Claude can replace account memory without marking it, redact thinking text,
withhold a whole body or report a response without a captured request.
`withheld` names the omissions Claude makes detectable. For a missing request,
`at` uses the response file time. OAR redacts session credentials before
returning the body. It keeps the files in a private per-open directory,
removes superseded captures and removes the directory at exit. A hard host
crash can leave that directory until the next private-directory sweep.
While capture is on, Claude writes a full body for each model call, including
child and auxiliary calls, even if the host never reads it. Each successive
write can include more conversation history. Reading a body adds nothing to
session records. [Scripted-provider check](../../sea-trial/vendor/claude-model-request.vendor.test.ts)

### Token totals

claude reports two figures on each `result` ([#282](https://github.com/botiverse/oar/issues/282)).
Its schema (2.1.289) calls `usage` "MAIN AGENT LOOP ONLY", which "excludes
Task subagent, sidechain, and auxiliary model calls, and is per-turn in
streaming-input sessions. Prefer modelUsage for token/cost accounting", and
`modelUsage` the per-model totals of "every model call made through the
query pipeline … main loop, Task subagents, sidechains, and internal calls
such as compaction and Workflow agents", cumulative across turns: each
result carries the running total. [sym]

**Mapped:**

- `usage().total` is the latest `modelUsage`, summed over models: `input`
  is `inputTokens + cacheReadInputTokens + cacheCreationInputTokens`
  (`inputTokens` excludes the cache, like `input_tokens`), `output` is
  `outputTokens`, and the two cache counts are `cacheRead` and `cacheWrite`
  ([spec](../spec/attribution.md#cache-reads-and-writes)). It is read, never
  summed across results.
- The root agent's `byAgent` entry is the main loop: each result's `usage`
  added up, its `input` `input_tokens + cache_read_input_tokens +
  cache_creation_input_tokens` (recorded: 39009 = 4 + 29198 read + 9807
  written, [replay](../../tests/replay/fixtures/claude-background-tasks.projected.txt)).
- `unattributed` is the rest: the subagents', sidechains' and compaction's
  calls. A subagent gets no entry, because the stream does not say what it
  spent. In the 2.1.292 usage recording only the first assistant frame
  carried the parent call ID. Its `message.usage` is the stream-start value (3 output tokens
  in the recording), not the request's final usage, which claude's schema
  says "arrive[s] on the result message". [env 2.1.292]
- A result with a zeroed `modelUsage` (claude's crash and startup-error
  results: `{}` on the missing-resume result) leaves the total where it
  was. A total lower than the last one is claude resetting its running total
  (its schema: "a mid-session /clear resets the running total"): what this
  Session counted before stays, and counting restarts from zero. [sym; not
  recorded]
- **Resume.** The resumed process's `modelUsage` continues the previous
  process's running total (and so does `total_cost_usd`): its first result
  already carries the earlier turns. Before the first turn the adapter
  sends `get_usage` (`skip_behaviors: true`); its `session.model_usage` is
  that running total (`{}` when nothing was saved), consumed privately
  ([above](#session-creation-and-resume)), and every later `modelUsage` is
  less it, model by model, so `usage()` counts from when this Session
  opened ([spec](../spec/attribution.md#usage-one-constraint)). Don't know,
  don't report: when `get_usage` times out, fails, or answers without
  `session`, the Session's `usage` events carry `context` only and
  `usage().total` stays null, never the session's lifetime figure.
  `get_session_cost` is not used: it answers only human-readable text.

Recorded on 2.1.292 (haiku, 2026-10-09; [frames](../../tests/replay/fixtures/claude-usage-subagent-compact.raw.jsonl),
[projection](../../tests/replay/fixtures/claude-usage-subagent-compact.projected.txt),
[regressions](../../tests/claude/claude-token-usage.test.ts)): a turn that
ran one Task subagent reported main-loop input 43876 / output 834 and
`modelUsage` 69147 / 1011, so 25271 / 177 unattributed; a plain turn grew
both by the same 22563 / 29; a manual `/compact` reported a zeroed `usage`
while `modelUsage` grew by 23987 / 1173. The
[resumed process](../../tests/replay/fixtures/claude-usage-resume.raw.jsonl)
reported `modelUsage` 137784 / 2249 for one turn whose main loop spent 22087
/ 36: the previous process's 115697 / 2213 plus that turn. With the
`get_usage` baseline, `usage().total` is 22087 / 36. The `get_usage` answer
in the regressions is shaped from the schema, its `model_usage` the previous
process's last `modelUsage`, which a live read found identical
([adapter regressions](../../tests/claude/claude-usage-baseline.test.ts),
[token usage](../../packages/oar/src/runtimes/claude/token-usage.ts)).

### Tools, permissions, and extensions

Native Claude supports tool selection, MCP, agents, skills, plugins,
permission modes, and SDK approval/hook callbacks. OAR passes session MCP
servers, tool denials, explicit noninteractive permission modes and the
verified `approvals` channel. Other native settings can be supplied through
configuration or `launchArgs`. Native configuration still applies by default.
`userConfiguration: "exclude"` sets the controls described
in [user configuration](#user-configuration).

**Effective tool readback ([#253](https://github.com/botiverse/oar/issues/253)).**
Claude's root `system/init` carries its own `tools` list for the turn: the
built-in tool names and any MCP names as `mcp__<server>__<tool>`
([recorded init with a host MCP tool](../../tests/replay/fixtures/claude-tool-input-stream.raw.jsonl)).
OAR's shared stream-json init fold emits a `tools` event for each init whose
`tools` is an array of non-empty strings, and `Session.tools()` folds the
latest root report (also exposed through `toolsOf` and `SessionView.tools`).
It is `null` before the first turn's init (the init arrives when a turn
starts, not at open) and never derived from `SessionOptions.disallowedTools`
or other requested options; an empty array means Claude reported no tools, so
null is unknown, not an empty set. A child init does not change the root's
list. A later root init replaces the list; an init without a well-formed
`tools` array emits no event and leaves the previous report.
`get_context_usage` lists only MCP tools and counts their tokens, so it is not
a substitute for the complete effective-tool list.

Without an explicit mode, OAR passes `--dangerously-skip-permissions`.
To tighten native policy without interactive approval, prefer
`launchArgs: ["--permission-mode", "dontAsk"]`. OAR also accepts `default`,
`acceptEdits` and `plan`, including `--permission-mode=plan`. With any of
these modes OAR omits its bypass and adds `--permission-prompts none`:
a remaining request for approval becomes a native local denial, while
operations already allowed by the mode or native rules can proceed.
Native safety checks still apply: on Windows, 2.1.312 refused an
`acceptEdits` write through an 8.3 short-path alias as requiring manual
approval, and `none` converted that request into a local denial ([observed
tool result](https://github.com/botiverse/oar/actions/runs/40713945389/job/122906405704)).

`--permission-prompt-tool` in `launchArgs` is refused before launch: OAR owns
the flag for [user questions](#user-questions) and host approvals. A host-supplied
`--permission-prompts` must be `none`; unknown or missing mode values and
combining a mode with `--dangerously-skip-permissions` are also refused with
`UnsupportedOptionError` on `launchArgs`. This prevents waiting for a host
permission answer; it does not bound hooks, model requests, or tools. Unattended
MCP `elicitation` requests are automatically declined with `{ action: "decline" }`,
while other unexpected native requests remain recorded and unanswered.

`SessionOptions.approvals` (`"host"` and `"decline"`) requires a verified
Claude `2.1.274` or later installation (older or unreadable versions declare
`refusedSessionOptions.approvals` in `sessionCapabilities` and refuse at open
with `UnsupportedOptionError`). `SessionOptions.approvals: "host"` is the
opt-in interactive permission path: it passes `--permission-mode default` and
`--permission-prompt-tool stdio`, holds each non-question `can_use_tool`
request and exposes `Session.answerApproval`. `allow_once` writes Claude's `{ behavior: "allow",
updatedInput }` response, while `reject` writes `{ behavior: "deny", message }`.
The native callback has no separate cancellation outcome, so `cancel` is
reported as unsupported. `option` accepts only the current native behavior
IDs `allow` and `deny`. `SessionOptions.approvals: "decline"` uses
`--permission-mode dontAsk` when standalone, declines any request that still
reaches OAR and does not expose an answer method. When combined with
`userQuestions: "host"`, it uses `--permission-mode default` so
`AskUserQuestion` can still reach `Session.answerQuestion`; non-question
`can_use_tool` requests are declined. Both policies are supplied again on
resume.
Native cancellation, turn completion, exit and disposal withdraw pending
approvals. Evidence is pinned by the [Claude approvals vendor regression](../../sea-trial/vendor/claude-approvals.vendor.test.ts)
against Claude 2.1.346 and the [unit coverage](../../tests/claude/claude-approvals.test.ts).

### User questions

`SessionOptions.userQuestions: "host"` adds `--permission-prompt-tool stdio`.
The same channel carries tool approvals. With `approvals: "host"` alone,
OAR denies an `AskUserQuestion` callback immediately. With both controls
enabled, only `answerQuestion` can answer a readable question. A malformed
question receives a native denial and cannot be approved as a tool.
Without an explicit permission mode it keeps the bypass flag; with
`--permission-mode` set to `default`, `acceptEdits` or `plan`, OAR omits both
the bypass flag and `--permission-prompts none` so `AskUserQuestion` reaches
OAR while every non-question `can_use_tool` approval is denied at once. Claude
then offers `AskUserQuestion`, and each call arrives as
a `can_use_tool` control request (`requires_user_interaction: true`) that
waits; Bash and Write still run without one under the default bypass ([env] 2.1.274 and 2.1.332,
[probe](../../experiments/user-questions-2026-11-25.md)). `answerQuestion`
replies `{ behavior: "allow", updatedInput: { ...input, answers } }`, `answers`
keyed by the question's text: one string each, several choices and free text
joined with `, `. Declining replies `{ behavior: "deny", message }`, and the
message is the tool result. An interrupt sends `control_cancel_request` for the
open question before it answers the interrupt.

The prompt target also makes `EnterPlanMode` and `ExitPlanMode` available.
Entering needs no approval and leaving does, so a session that entered plan
mode could not edit again; OAR disallows both, as they are without the target.
Any other `can_use_tool` (a hook's `ask`, or a tool requiring approval under
`default`, `acceptEdits` or `plan`) is denied at once. The option stays refused
with `--permission-mode dontAsk` or `--permission-prompts` in `launchArgs`,
except that `approvals: "decline"` combined with `userQuestions: "host"`
selects `--permission-mode default` so questions remain routable.

**On resume, supply `--permission-mode` again.** OAR does not store
`launchArgs`. Omitting the mode restores OAR's default bypass, so a previously
restricted session becomes unrestricted by that mode. This differs from
native Claude without OAR: in the isolated fixtures, omitting a saved
`acceptEdits` or `plan` mode returned to native `default`. Hosts must retain
and reapply their own launch policy on every open.

The actual reported mode is in the native `system/init.permissionMode`
frame, which OAR retains verbatim when Claude starts a turn, including
after resume. Before the first turn, `get_settings` provides no current-mode
readback; its `effective.permissions.defaultMode` is configuration and can
differ from the active mode. OAR adds no inferred opening value or event.

[env + src] The [native investigation](../../experiments/claude-permissions/README.md)
on 2.1.311 and adapter regressions on 2.1.312 use local model providers.
Write was allowed under `acceptEdits`, denied under the other three modes,
and no host permission request waited. Reapplying `dontAsk` on resume
preserved denial; omitting the mode restored bypass and allowed the write.
Plan-mode Bash can consult the built-in model classifier: a scripted allow
result permitted a file write, while a deny result blocked it. In the
[2.1.319 local-provider control](../../experiments/claude-permissions/2026-11-06.md),
with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, the default instead
denied Bash without a classifier request and reported
`tool_result_meta[].non_execution_kind: "automode-unavailable"`. Setting
`SessionOptions.env.CLAUDE_CODE_AUTO_MODE_SERVER` to `"0"` explicitly
selected the built-in classifier and restored those allow/deny controls.
Since 2.1.337 a turn with such a denial ends `failed`: its result frame keeps
`subtype: "success"` and the assistant's text, but sets `is_error: true`,
`permission_denials[].auto_mode_unchecked: "no_check_in_session"` and an
`errors` entry ending `[auto_mode_unchecked]`, which OAR reports as the
failure reason (2.1.336 still completes; both checked with a local provider
on 2026-12-10, the later on 2.1.341).
OAR does not set this switch for the host. These checks do not exercise the
server-side check or claim what a real model will classify as safe.
Permission modes are not OS isolation. A host needing an enforcement
boundary supplies an OS sandbox or container; `disallowedTools` separately
removes named tools from the session. [Native permissions][native-permissions],
[adapter regressions](../../sea-trial/vendor/claude-permissions.vendor.test.ts).

Inventories (2026-09-16) are control queries in their own
`--no-session-persistence` process, scoped to a workspace cwd, without a
prompt: skills from `get_context_usage` skill frontmatter joined with the same
process's `initialize.commands` (view `discovered`; see below),
MCP servers from `mcp_status` with bounded startup polling (view
`discovered`), and tools explicitly MCP-only from the same `mcp_status`.
[Inventory reader](../../packages/oar/src/runtimes/claude/inventory.ts),
[query contract](../spec/inventory.md),
[native probe evidence](inventory.md).
On Linux 2.1.325, a clean-home query includes 13 built-in skills, including
`update-config` and `claude-api`, with native `source: "built-in"`. A project
`.claude/skills` fixture appears separately as `projectSettings`. These are
native context entries, not names inferred by OAR.
[Built-in skill control](../../experiments/runtime-skills-2026-11-16/README.md#claude-built-ins-are-already-returned).

On 2.1.322 the skill list also carries each entry's native `path`, and Claude
loads legacy `.claude/commands/*.md` files as skills there (`deploy` from
`.claude/commands/deploy.md` with `projectSettings`). `initialize.commands`
supplies what the context list lacks: a skill's `description` (Claude appends
" (project)" or " (user)" to file-backed entries; OAR removes only the label
naming the entry's own scope) and `userInvocable: true` when Claude lists the
skill's own command. Claude identifies a command only by name, alias and a
scope label, and a model-hidden file of the same name is missing from the
context list, so a command can belong to a file OAR cannot see. A file-backed
skill therefore joins a command only when the label names the skill's scope,
the alias names the skill's file (Claude lists a directory named differently
from its frontmatter `name` as the alias; without an alias the file must have
the skill's own name), the file's own frontmatter `description` equals the
command's, and the file does not declare `user-invocable: false`. Claude lists
every user-invocable file as its own command, so two runnable files of one name
appear as two commands and join nothing; a single matching command therefore
belongs to the visible file unless that file declares itself not invocable.
OAR reads only those two fields, from the path Claude reported, and only for
skills that share a name with a command. Otherwise nothing is claimed
(2.1.322, 2.1.326). A builtin command never describes a non-builtin skill of
the same name and does not make it invocable: `/name` runs the builtin there.
A name listed twice, in the commands or in the context list (two skill
directories can declare one frontmatter name), joins nothing, so its
description and `userInvocable` stay unknown. `userInvocable: false` is claimed only for user and project settings
skills, where a skill with `user-invocable: false` was verified to be absent
from the commands; local settings and other sources not listed stay unknown.
A command that is labeled with a user or project scope, is not builtin, and is
missing from the context list is added with that `scope`, without `source`,
`path` or a model-invocation claim. That covers skills with
`disable-model-invocation: true`, which are commands but never in the context
list, and also skills the context budget left out (then the result is also
`partial`). Other unlisted commands (MCP prompts, unlabeled sources) are not
skills here. The
result is `partial` when the context list reports fewer `includedSkills` than
`totalSkills`. One process answers both queries.
[Probe](../../experiments/claude-skill-catalog-2026-11-18.md).

### MCP elicitation

Register `experimentalClaudeNative(session)?.setMcpElicitationHandler(handler)`
from `@botiverse/oar/runtimes/claude` before prompting to handle MCP forms and
URL requests. The [handler example and result contract](codex.md#mcp-elicitation)
apply to both runtimes. Claude's `can_use_tool` approval remains separate.
Without a handler, or after setting it to `null`, future elicitations decline
automatically. A `control_cancel_request` or the end of the root turn aborts
the signal for a pending request. OAR drops late answers and omits submitted
fields from the recorded `control_response`.
[Real CLI test](../../sea-trial/vendor/mcp-elicitation.vendor.test.ts).

### Session MCP servers

Claude Code 2.1.326 on Linux opened while a served HTTP catalog was still
loading. A first prompt submitted immediately after open caused no generation
request until a 6.5-second list hold was released. Its first request included
the host tool. The hold simulated slow discovery on an otherwise in-process
server.

`SessionOptions.mcpServers` is claude's `--mcp-config <path>`
([handoff](../../packages/oar/src/runtimes/claude/mcp-config.ts)). Each entry
becomes one `mcpServers` member of that JSON document: stdio
`{type: "stdio", command, args, env}`, http `{type: "http", url, headers}`.
Measured on claude 2.1.292 against a scripted provider
([vendor test](../../sea-trial/vendor/mcp-servers.vendor.test.ts),
[recording](../../tests/replay/fixtures/claude-mcp-echo.raw.jsonl)):

- Both transports attach, `system/init` lists each as
  `{name, status: "connected", source: "dynamic"}`, and the model calls a
  server's tool as `mcp__<name>__<tool>` (a name like `my server.x`
  becomes `mcp__my_server_x__echo`); `--dangerously-skip-permissions`
  covers MCP tools too. The tool result reached the provider as the
  server wrote it, so the server ran with the entry's `env` (stdio) or
  `headers` (http).
- By default the user's own servers stay: no `--strict-mcp-config`.
  `userConfiguration: "exclude"` instead loads only the host's session servers.
  On a name clash in the default mode,
  the session's server replaces a user-scope one of the same name
  (`~/.claude.json`, here a `CLAUDE_CONFIG_DIR`) for that process: one
  `echo` is listed, `source: "dynamic"`, and the call reached the
  session's server; the user's other servers still load.
- A resume remembers none: resumed without the option, `system/init` lists
  no server. oar passes the same flag on `--resume`.
- A stdio server inherits claude's whole environment (`SessionOptions.env`
  included) with the entry's `env` on top.

Since **2.1.304**, a custom `ANTHROPIC_BASE_URL` also enables tool search by
default. MCP tools can appear as searchable deferred names instead of schemas
in the request's `tools` array. `ToolSearch` loads their schemas, then the
model can call them. A gateway's 400 or 422 response makes Claude retry
without tool search
([native changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21304)).
The [vendor regression](../../sea-trial/vendor/claude-mcp-tool-search.vendor.test.ts)
keeps that default and checks search, schema loading and actual host-handler
execution. Claude also has a native per-server `alwaysLoad` setting
(2.1.287 added explicit `false` to defer that server's tools); OAR does not
map it as a session option.

The path is never inline JSON on argv, where `ps` would show the
credentials. It is `oar-claude-mcp-<host pid>-*/mcp.json` in the system
temporary directory, a fresh 0700 directory
([test](../../tests/claude/claude-session-mcp-servers.test.ts)):

- **POSIX: a FIFO, so the values never reach a disk.** It is mode 0600.
  oar opens its write end once claude has opened the read end, polling
  without blocking, writes the document, closes, and removes the directory
  at once. Measured on 2.1.292: claude opens the path once, about 0.3 to
  1.3 s after it starts and before any prompt, and waits for the writer
  when it gets there first (a writer opened only once claude waited, and
  writing a second later, delivered the whole document). It keeps the
  config in memory: a stdio server it restarts and an http server it
  initializes again after a 404 both got their credentials with the path
  gone. A [vendor test](../../sea-trial/vendor/claude-mcp-config.vendor.test.ts)
  checks all three on every claude CI installs.
- **Regular-file fallback.** On platforms without FIFOs (Windows, or when
  `mkfifo` is unavailable), OAR writes a 0600 `mcp.json` inside the same
  0700 private temporary directory and deletes the file and directory as soon
  as `initialize` completes (before the first prompt), and at the latest on
  process exit.
- **A host that ends without disposing.** On its `exit` event
  (`process.exit()`, an uncaught exception) oar removes what is left. A
  signal or SIGKILL fires none: a file stays until the next claude session
  on the machine starts, which removes the directories of hosts no longer
  running ([test](../../tests/private-temp.test.ts)). A FIFO holds nothing,
  so nothing is on disk, but a host killed in claude's startup window
  leaves that claude waiting on the FIFO. The next claude session started
  with or without servers releases it: it reads an empty document, reports
  `MCP config is not a valid JSON` and exits
  ([test](../../tests/claude/claude-mcp-config-host-death.test.ts)).

claude's frames name servers and their status only, never an `env` or
`headers` value; the vendor test asserts no record holds one. A clash with a
project-scope (`.mcp.json`) or local-scope server was not measured.

A server named `__proto__`, `__defineGetter__`, `__defineSetter__`,
`__lookupGetter__` or `__lookupSetter__` is an `UnsupportedOptionError` on
`mcpServers` before launch, as on every runtime: claude's `--mcp-config`
drops all five without a word, and the session opens with no such server
(2.1.304, [probe](../../experiments/claude-reserved-mcp-names.ts);
[refused session options](../spec/runtime-matrix.md#refused-session-options)).
Tools the host serves with `serveMcpTools` attach as an http entry. When a
server announces a changed tool list, Claude offers the additions. With
tool search enabled, it withdraws removed names from the searchable catalog,
but a schema loaded before removal stays in later requests. Searching for
that tool returns no match; calling it still fails as an unknown tool.
Consequently `mcpToolsListChanged: "additions"` remains the declaration,
including on **2.1.304**. A removed tool that was never loaded leaves no schema
behind ([2026-10-20 report](../../experiments/runtime-version-checks/2026-10-20.md);
[host-served tools](../spec/runtime-matrix.md#host-served-tools)).

Receiving `tools/list` at the server does not mean Claude has applied its
response. The updated catalog reaches the next model request after the client
processes that response; a request sent earlier can still carry the old catalog.
The vendor test samples the model-visible catalog with bounded, recorded probe
turns before checking replacement, search, schemas and tool calls. A failed
probe turn fails the test immediately. This adds no wait or retry to the adapter.

### Workflows

Claude's local `Workflow` tool is available in headless stream-json sessions
[static binary inspection, 2.1.292]. It is disabled by
`CLAUDE_CODE_DISABLE_WORKFLOWS`, the `disableWorkflows` setting, an organization
policy that refuses `allow_workflows`, or the server's `tengu_workflows_enabled`
flag. `CLAUDE_CODE_WORKFLOWS=0` also disables it. Unless explicitly set,
`enableWorkflows` defaults off for Pro subscriptions and on for Max, Team and
API-key sessions; `CLAUDE_CODE_WORKFLOWS=1` uses the server flag as the default.
OAR does not change these gates or orchestrate the workflow.

One run is one `taskType: "workflow"` task, mapped from `local_workflow`.
Agent-team `in_process_teammate` tasks map to `agent`. For every native task
type, a changed `task_progress.description` becomes a `task_updated`
description, giving the host the runtime's current activity line. The task's
identity is `task_id`; the frame's `run_id` and the tool result's workflow
`runId` (`wf_…`) are separate native identifiers.

The nested `workflow_progress` list has phase and agent summaries, including
child tool command text, but is outside Claude's SDK schema. It stays in the
native frame under the normal credential redaction rules. OAR creates no
phase events, child-agent frames or per-agent tasks from that summary. Claude
emits none of those child frames on stdout. In native withhold mode
(`withholdScriptFromSdkEvents`), `prompt` is empty, phase names are generic,
agent prompt previews are removed and errors are withheld.

Each workflow call's spend appears in the first `result.modelUsage` written
after that call finishes. That can be the current host turn's result if the
call finishes before it, or a later result. It contributes to the session
total and `unattributed`, without an invented agent attribution. Task-frame `usage.total_tokens` sums the agents'
latest calls, not all their calls, so it is not spend and is never projected
as tokens. Closing before a later result may leave that spend unreported.
On completion Claude starts a turn itself (`system/init`) to handle the
notification. OAR reports `turn_active` and becomes busy immediately, even
before any text arrives (except when a host prompt was written just before
that init: then the start is reported in the prompt's `queued` frame, after
its `input_queued`, [above](#prompt-steering-queueing-and-abort)). `TaskStop` instead yields a `killed` patch and a
`stopped` notification, both mapped to stopped; the recorded stopped run had
no notification usage and no spontaneous turn. Host stops go through
[`stopTask`](#native-task-control), unverified for workflow tasks.

Evidence: Claude 2.1.292, a temporary HOME and a scripted provider with a
synthetic API key, no account. Three original recordings pin
[two phases/two agents](../../tests/replay/fixtures/claude-workflow.raw.jsonl),
[a child Bash call](../../tests/replay/fixtures/claude-workflow-agent-tool.raw.jsonl)
and [a stopped run](../../tests/replay/fixtures/claude-workflow-stopped.raw.jsonl).
Their [adapter regressions](../../tests/claude/claude-workflows.test.ts) check
native order, descriptions, spend and spontaneous turns. Withhold mode and
host-initiated workflow stops were not exercised.

### Idle compaction

By default OAR's print-mode sessions use Claude's `sdk-cli` entrypoint,
which does not enable its idle-compaction timer. Removing the inherited
entrypoint prevents a parent desktop/editor session from changing that
behavior. An explicitly supplied entrypoint can still enable the native
path; OAR does not override that choice.

Static inspection of Claude 2.1.292 found these gates: `idleCompaction` may
disable it (true cannot force it), the server's `tengu_sunny_locket` must
select `mode: "compact"`, auto-compaction must be enabled, the cache duration
must be one hour, context must meet `minTokens` (default 200,000), quota must
be allowed, and no turn may be active. The default `fireAtFraction` is 0.9,
about 54 minutes. The session kind must not be bg/daemon, and the UI must be
interactive or the entrypoint must be one of Claude's supported desktop,
editor, remote, Slack, Teams or coworker entrypoints.

The native report is `compact_boundary` with `trigger: "auto"`; the schema
only distinguishes manual and auto, so OAR cannot distinguish idle from
threshold compaction. A `compaction_ended` while idle leaves `statusOf` idle,
including its last turn outcome. Only a running status moves to
`waiting_model`. The live idle trigger, any transcript notice and an
out-of-turn `system/status` were not exercised; the regression covers the
observed boundary schema outside a turn.

### Process ownership, environment, installation, and account usage

A synchronous host `exit` also kills OAR-owned process groups, including
live sessions and probes, and the descendants of each that left its group.
See [host lifetime and signal limits](../spec/record-stream.md#the-rules).

**Mapped:** OAR owns the spawned process; disposal settles active work, kills
the process, and waits for exit. On POSIX the process leads its own process
group: SIGTERM goes to the group, then SIGKILL if claude is still running
after a grace period (10 s, or `OAR_KILL_GRACE_MS`), so disposal settles even
when claude ignores SIGTERM
([process mechanics](../../packages/oar/src/shared/executable/process.ts),
[test](../../tests/session-dispose.test.ts)). The group does not hold all
claude starts: claude 2.1.292 runs each Bash tool command in a session of
its own (observed), which a group signal misses and which, once claude is
gone, is re-parented to init or a subreaper. So OAR also reads claude's
descendants from the process table (`/proc` on Linux, `ps` elsewhere) when
the kill begins and again just before the SIGKILL, and SIGKILLs those still
running, with the process groups they belong to, at the SIGKILL or as soon
as claude has exited, whichever comes first. A pid is signalled only while
its start time matches the one read, so a reused pid is spared
([process tree](../../packages/oar/src/shared/executable/process-tree.ts),
[test](../../tests/process.test.ts)). On SIGTERM, claude 2.1.292 ends its
running Bash commands and background tasks itself before it exits; the
descendant kill is what ends them when claude cannot (stuck, or stopped) and
only the SIGKILL ends it, as in the abort fallback that left a command
running in [oar#210](https://github.com/botiverse/oar/issues/210)
([vendor test](../../sea-trial/vendor/stuck-runtime-tools.vendor.test.ts)).
OAR also remembers identities before sending a user interrupt, so a native
cancel can end a shell without hiding its already observed tool from later
fallback or disposal. A root exit while that cancellation is active cleans
those observed tools. Completing or refusing that turn clears the active
marker; a subsequent unrelated natural exit leaves tools untouched.
On Windows, the first tree-owning spawn starts a background process table read.
Before disposal's EOF and immediate `taskkill`, capture waits at most five
seconds total including queueing and any non-timeout retry. A timeout is not
retried. Preparation never supplies cleanup identities; failed capture stays
unverified. Later force and post-exit revalidation each have a separate
five-second budget including queueing. This does not bound native exit, and the
Windows path does not wait the POSIX SIGTERM grace before its first taskkill.
A tool already outside claude's tree before observation remains unknown.
Later cleanup follows new descendants of identity-matched observed tools,
but cannot infer an unobserved tool whose parent already exited.

The grace period's default is sized to claude's own SIGTERM handling
[sym 2.1.283]: it runs its SessionEnd hooks (a 1.5 s budget unless a hook
declares a longer `timeout`, capped at 60 s) and
force-exits after max(5 s, hook budget + 5 s), at least 15 s while writes are
still pending; the claude-aimock runs exited 0.6 to 2.3 s after the SIGTERM.
A longer hook budget needs a longer `OAR_KILL_GRACE_MS`, or the SIGKILL cuts
the hooks short. The own process group also takes claude out of the
terminal's job control: a host's Ctrl-C does not reach it, so a host that
wants it stopped disposes the session. This supplies resource release, not
detached execution or a lease against other controllers. The environment
overlay applies to the child process; `null` deletes an inherited variable
and `CLAUDECODE` is always removed. A host started from inside Claude Code
(its Bash tool or a hook) inherits that session's markers, and OAR removes
them from sessions and from the claude subcommands it runs (auth status, login,
logout, account usage, model list, inventory, `claude update`):
`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`,
`CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_CODE_CHROME_MCP_ORG_DENIED`,
`CLAUDE_CODE_EVAL_INTERVIEW_SESSION`, `CLAUDE_CODE_BRIDGE_SESSION_ID`,
`CLAUDE_CODE_HOST_WORKTREE`, `CLAUDE_CODE_HOST_WORKTREE_FENCE`,
`CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_MESSAGING_SOCKET` and
`CLAUDE_CODE_MESSAGING_TOKEN`. That is the list claude itself drops when it
launches an independent claude (2.1.292), plus the parent's messaging socket
and token. Left in, `CLAUDE_CODE_CHILD_SESSION` makes claude treat itself as
part of the parent session (skill proposals off, org memory refused, no prompt
history), and an inherited entrypoint replaces print mode's own `sdk-cli`.
`TRACEPARENT` and an `AI_AGENT` set by another tool pass through. An explicit
`SessionOptions.env` value for any of them still wins, except `CLAUDECODE`.
The installation probe (`claude --version`) uses its explicit environment
overlay through the shared paths. The vendor install script uses the host
environment.
[Markers](../../packages/oar/src/runtimes/claude/environment.ts). See the
[environment contract](../spec/runtime-matrix.md#session-environment). [Launch](../../packages/oar/src/runtimes/claude/launch.ts).

On Windows, disposal and the abort fallback use `taskkill /T /F` to terminate
the entire process tree, including a `.cmd` launcher and native claude. There
is no POSIX-style graceful signal phase; if the tree walk fails, OAR falls
back to terminating the direct child. Killing only the launcher left a live
provider request and further Claude output after the recorded exit in the
[native abort regression](../../sea-trial/vendor/abort-fallback.vendor.test.ts)
(Claude 2.1.292). The host-exit hook runs the same tree cleanup synchronously;
see the [lifetime limits](../spec/record-stream.md#the-rules). A recognized
npm or pnpm `claude.cmd` shim never goes through `cmd.exe`: OAR reads it and
starts the `claude.exe` it wraps directly, so host text in a flag such as
`--append-system-prompt` is not parsed by a shell (claude 2.1.301 on the
Windows runner, [#410](https://github.com/botiverse/oar/pull/410),
[shim reader](../../packages/oar/src/shared/executable/windows-shim.ts)). Any
other `.cmd` launcher starts as before.

Installation uses `OAR_CLAUDE_BIN` alone when non-empty; otherwise it checks PATH, then the native installer's
launcher `~/.local/bin/claude` (`%USERPROFILE%\.local\bin\claude.exe` on
Windows), which a GUI or service process's PATH can miss. When none is
found, `install` runs Anthropic's native installer,
`curl -fsSL https://claude.ai/install.sh | bash`
([setup docs](https://code.claude.com/docs/en/setup); macOS and Linux;
[runtime install](../spec/install.md), [sandbox run](install.md)). That
method because its copy is the native install `claude update` updates:
claude records `installMethod: native`, and `checkUpdate` reads the release
pointer for it. Update checks and upgrades are covered in
[runtime updaters](update.md). Account usage is separate from
session context: the reader runs claude with `--safe-mode` (no user hooks or
MCP servers; a CLI without the flag is `unsupported/unsupported_installation`,
and a `--help` probe that times out rejects)
and sends native stream-json `initialize` and `get_usage`
(`skip_behaviors: true`) control requests without a prompt. It reads neither
credential files nor Keychain and makes no direct provider HTTP requests.
`rate_limits_available: false` maps to `unsupported/quota_unavailable`
without guessing an authentication cause; unsupported control requests map to
`unsupported/endpoint_unavailable`. Available replies map native five-hour,
weekly, model-scoped and enabled extra-usage windows. The new process's
session totals are not account usage and are not exposed. The native API is
experimental (verified on 2.1.273); older versions can lack it. Login is
mapped [below](#login).
[Installation](../../packages/oar/src/runtimes/claude/installation.ts),
[account usage](../../packages/oar/src/runtimes/claude/account-usage.ts),
[updater](../../packages/oar/src/runtimes/claude/update.ts),
[installer](../../packages/oar/src/runtimes/claude/install.ts).

On macOS, when `OAR_CLAUDE_BIN` is unset, after checking `PATH` and
`~/.local/bin/claude`, `claudeRuntime.installation()` falls back to Claude
Desktop's downloaded CLI bundles under
`~/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app/Contents/MacOS/claude`
(highest semver version first, newest `mtime` first within the same version,
up to three executable copies, gated by the same `(Claude Code)` `--version`
identity check; [installation](../../packages/oar/src/runtimes/claude/installation.ts)).
Measured on Apple Silicon across Desktop 5.1231.2 (two signed arm64 copies in
one version directory returning `2.1.321 (Claude Code)` while the standalone CLI
returned `2.1.328`), Desktop 6.28899.6 (`2.1.330` at
`.../2.1.330/4262a1273231/claude.app/Contents/MacOS/claude`) and Desktop
7.37095.0 (`2.1.331 (Claude Code)` at
`.../2.1.331/5cdc5c10ac5c/claude.app/Contents/MacOS/claude`). An absolute
`OAR_CLAUDE_BIN` still selects a specific cached copy explicitly. Because Desktop
keeps its active choice in memory and can replace or remove cached directories
independently of its own app release, hosts should re-probe `installation()`
rather than pinning a discovered cache path across upgrades; OAR leaves cached
copy updates to Desktop (`checkUpdate` reports `unavailable/package_manager`
and `upgrade` reports `unsupported/unsupported_installation`,
[update regression](../../tests/update-sources.test.ts)).

### Credentials

`claudeRuntime.credentials` declares the names a host can clear when switching
provider accounts. Claude Code 2.1.328 chooses a client first. That client
determines which credentials, headers, signing region, model and account
scope apply. Hosts can set `CLAUDE_CONFIG_DIR` and `ANTHROPIC_CONFIG_DIR`
to isolate each agent's stores. Both names appear exclusively in
`stores[].directoryEnv`. The identity profile directory follows XDG when
`ANTHROPIC_CONFIG_DIR` is absent, as described below. Hosts can preserve
`XDG_CONFIG_HOME` when clearing credential variables.
[Declaration with the individual names](../../packages/oar/src/runtimes/claude/credentials.ts).

| Native reader in 2.1.328 | What it uses |
| --- | --- |
| Direct API and OAuth | The API client reads the API key, bearer token, base URL and custom request headers. The host-managed and OAuth readers also accept token/key descriptors, a host-selected credential variable, a host credential or background snapshot file, refresh-token settings and an OAuth endpoint. A header can contain a bearer or API key. |
| Anthropic identity profiles | The profile loader resolves `ANTHROPIC_CONFIG_DIR`, then `XDG_CONFIG_HOME/anthropic`, then `~/.config/anthropic`. An explicitly named profile precedes `active_config`. The federation reader consumes the organization, rule and optional workspace, takes the identity token from a configured file or the environment, and caches exchanged credentials. |
| Bedrock, Mantle and Claude Platform on AWS | Each client reads its own enable, skip-auth and endpoint variables. The clients support bearer/key auth or AWS signing. The credential chain reads access/session keys, profile and shared configuration files, web identity, or container/instance credentials. Region and inference-profile settings route requests, including the separate small-model region. |
| Vertex AI and Claude Platform on Google Cloud | The client selects the project, account endpoint and regional deployment. Vertex consults a table of model-specific region variables before `CLOUD_ML_REGION`. Google Auth resolves application default credentials, including `GOOGLE_APPLICATION_CREDENTIALS` and metadata. |
| Microsoft Foundry | The client reads its endpoint or resource name, explicit token/key and signing switch. The Entra credential chain reads tenant and client identity, client secret, certificate or federated token file. |
| Model resolver | Main and small-model selectors, model-family aliases, the custom model option and subagent model selectors can point to a cloud deployment. A display label alone leaves routing unchanged. |

In isolated Linux `claude auth status --json` checks, an empty home returned
`loggedIn: false`. A dummy API key selected `api_key`. Either a direct bearer
or OAuth token selected `oauth_token`. The Bedrock, Mantle, Vertex and Foundry
selectors each reported their own `apiProvider`. These checks did not submit a
model request. Endpoint, signing, profile and model selectors above were
verified in the corresponding readers in the published 2.1.328 executable.
[Authentication](https://code.claude.com/docs/en/authentication),
[environment variables](https://code.claude.com/docs/en/env-vars),
[Bedrock](https://code.claude.com/docs/en/amazon-bedrock),
[Vertex](https://code.claude.com/docs/en/google-vertex-ai).

Native sign-in can use the macOS Keychain or
`${CLAUDE_CONFIG_DIR:-~/.claude}/.credentials.json`. The global
`.claude.json` can carry a login-managed API key. It lives under the explicit
configuration directory or directly under the home directory. Settings can
supply environment values or an `apiKeyHelper`; the project settings, trust
and policy in force matter. Cloud credential chains can also consult local
cloud sign-in tools, well-known files and machine identities. Clearing Claude
environment variables alone leaves those sources available.
[OAuth store controls](#user-configuration), [AWS credential chain](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html),
[Google application default credentials](https://cloud.google.com/docs/authentication/application-default-credentials).

Three names from Raft's previous isolation list have no credential routing
entry in this declaration. Claude 2.1.328 contained no
`ANTHROPIC_BEDROCK_MANTLE_API_KEY` reader. Mantle's client accepts a helper
or `AWS_BEARER_TOKEN_BEDROCK`. `ANTHROPIC_BEDROCK_SERVICE_TIER` sets a
service-tier header. `CLAUDE_CODE_USE_CCR_V2` appears in remote child
environment handling without selecting a model provider or credential.

### Login

`login`, `logout` and `authStatus` accept the same `env` overlay as sessions,
including their confirmation reads and executable lookup. `null` removes an
inherited variable. `CLAUDECODE` is always removed and browser suppression
overrides caller `BROWSER` only in the login child. The host environment is
unchanged. See [environment capture](../spec/login.md#environment).

**Mapped** ([runtime login](../spec/login.md)): `login` runs
`claude auth login` (the default claude.ai subscription login; `--console`,
`--email` and `--sso` are not exposed) over pipes, with `CLAUDECODE` cleared
as for sessions. Native behavior [sym 2.1.288]: it prints
`If the browser didn't open, visit: <url>` (an OSC 8 hyperlink from 2.1.202)
and `Paste code here if prompted > ` with no newline on stdout, then races
two ends: the browser's redirect to its localhost listener, and a
`code#state` line on stdin, which the page behind the URL shows after the
sign-in. A line it cannot parse prints `Invalid code. Please make sure the
full code was copied.` to stderr and reading goes on. Success is
`Login successful.`, followed by a few seconds of telemetry flushing before
exit 0. A failure exits 1 with `Login failed: <message>` on stderr, or with a
message of its own (a suspended account, an organization or provider that
disallows the login, a managed gateway login).

Claude Code 2.1.326 printed the manual URL on the same stdout line as its
introduction. On 2.1.330 the URL was on the following line. The default
Claude.ai flow used a compact authorize link, while a managed Console login
used an expanded OAuth link. OAR recognizes the first matching HTTPS
authorize URL anywhere in stdout and relays it unchanged as `auth_url`.
If the paste prompt arrives first, OAR stops the login with
`failed/process_failed` and a detail beginning with `login_url_missing`.

OAR strips terminal escapes,
asks a `manual_code` prompt when the paste prompt appears and again after a
stderr line that starts with `Invalid code` (not after
`Login failed: Invalid code verifier`, which is a failure), and writes the
answer (whitespace removed) to stdin only; the pasted value and its
authorization code are redacted from every reported `detail`. A failure is
`rejected` with the `Login failed:` message, or else claude's last stderr
line. By default claude also tries to open a browser, and a sign-in
finished there ends the login while the prompt is still open. claude has no
deadline of its own, so OAR stops it after 15 minutes. A successful exit, or a
deadline or abort after `Login successful.` (while claude flushes), is
confirmed with `claude auth status --json`, which is also `authStatus`:
`loggedIn` (exit 0 logged in, 1 logged out) and `email`, `subscriptionType`
and `authMethod` as the account. For Claude.ai subscription accounts, both
`authStatus` (also used by `login`) and `accountUsage` read
`oauthAccount.planDisplayName` read-only from `.claude.json` (under
`CLAUDE_CONFIG_DIR` or the native home), validate it against Claude Code's own
regex (`^[\p{L}\p{N}](?:[\p{L}\p{N} .+-]{0,38}[\p{L}\p{N}+])?$`, verified on
2.1.329), and use it as `plan` only when the stored profile matches the
signed-in account (by email or `orgId`, with no conflicting `orgId` or
organization name); otherwise `plan` falls back to native `subscriptionType` /
`subscription_type` (for example Claude Ultra reports `subscriptionType: "max"`
and `planDisplayName: "Ultra"`). `auth login` arrived in
2.1.41 and reading a pasted code in 2.1.126 [doc changelog], so an older
claude is `unsupported` / `version_unsupported`. Verified against a fake CLI
that prints the 2.1.288 strings
([tests](../../tests/login/claude-login.test.ts)), and on a real login with
claude 2.1.289 on a fresh Linux test machine (2026-10-05, all five steps of
the manual checklist of [#94](https://github.com/botiverse/oar/pull/94)
passed at commit `f7e6428`); for claude: the status read, a login with the code pasted back, and a cancel
at the paste prompt (`login cancelled`, exit 130, no process left over, the
previous login unchanged).
[Login](../../packages/oar/src/runtimes/claude/login.ts).

On Claude Code 2.1.327, a rejected OAuth refresh left the previous email and
display name in the native `oauthAccount` profile even though both
`auth status` and `initialize.account` stopped reporting the email.
`authStatus().lastAccount` on a logged-out result reads that profile from
`.claude.json` under `CLAUDE_CONFIG_DIR` or the native home. Explicit
logout removed the profile. A successful refresh kept the ordinary signed-in
account. In both logged-out controls `get_usage` reported
`rate_limits_available: false`, so the usage result remained
`unsupported/quota_unavailable`. Hosts can use `authStatus` to display
the previous sign-in. [Local OAuth controls](../../experiments/claude-last-account/README.md).

`login(..., { openBrowser: false })` suppresses that local browser attempt.
OAR sets `BROWSER` only in the login child's environment: `true` on POSIX,
the system `hostname.exe` on Windows. The program receives the URL and exits
without opening it or reading stdin; its output stays inside the login
driver. The parent's environment and the default/`true` paths are unchanged.
Claude has honored `BROWSER` since at least 2.1.126, so this adds no new
version floor. The URL still reaches `auth_url`, and a code pasted back
still completes the login. The [native probe](../../experiments/claude-login-browser/README.md)
uses a local OAuth stand-in and synthetic credentials. It verified browser
suppression on Linux, Windows and macOS with 2.1.126 and 2.1.304. Linux and
Windows also completed the login and status query; macOS login completion
remains unverified in the CI keychain environment, as recorded in the probe.
On Linux all three browser controls passed on 2.1.126, 2.1.326 and 2.1.330
on November 21. The 2.1.330 control also verified that OAR handed the
unmodified compact link to the host before asking for a code. Claude's
stream-json `claude_authenticate` control produced structured URLs, but
refused a managed Console login that `auth login` selected automatically.
[Sign-in controls](../../experiments/claude-login-browser/README.md#observed-2026-11-21).

**Many claude processes on one machine share one login, and can lose it
([#402](https://github.com/botiverse/oar/issues/402)).** Every claude process
started without an environment credential reads the subscription login from
`~/.claude/.credentials.json` (the macOS Keychain), and the first one that
finds the access token expired refreshes it. The refresh token is single-use:
the server retires it as it answers. Two processes refreshing at once, or a
process that exits after the server answered and before it wrote the new pair
back, leave the file holding a retired token; the next refresh gets
`invalid_grant`, claude blanks the stored login, and every claude on the
machine is logged out until someone signs in again
([claude-code#102265](https://github.com/anthropics/claude-code/issues/102265),
[#88947](https://github.com/anthropics/claude-code/issues/88947),
[#91009](https://github.com/anthropics/claude-code/issues/91009)). As of
2.1.328, `claude -p` waits up to `2000 ms` on a normal exit for an in-flight
OAuth refresh and then exits without waiting further, leaving the retired
refresh token on disk if the exchange takes longer; only subcommands such as
`auth status` enable the longer 8.5 s startup deadline (2.1.354 gave about
four seconds on the same fixture). While it refreshes, claude holds
`<config>/.oauth_refresh.lock` until the new pair is saved. Before stopping a
short-lived query (`listModels`, `accountUsage`, and inventory reads), OAR
waits for that lock to be released, bounded by `KILL_GRACE_MS` (default
10 s); a due file-store login (under five minutes left) first gets one second
for the refresh to take the lock unless `CLAUDE_CODE_OAUTH_TOKEN` is set (which
bypasses the file store; 2.1.357 still refreshes a due file store in the
background under `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`). Only that
file's expiry is read; the macOS
Keychain is not, so there only a refresh already holding the lock is awaited.
A caller's deadline still answers on time and the wait continues behind it.
OAR closes those queries and idle Claude sessions on `dispose()` through
`stdin` EOF, escalating to process-tree kill only after the grace period;
disposing a session with an active turn still kills immediately so dispose
stays prompt. Side questions and one-shot `authStatus` runs end by natural
exit and keep the native bound.
On Windows this replaces an immediate `taskkill /T /F` that killed `claude` at
0 ms before its shutdown refresh wait could run at all. On POSIX, 2.1.328
already gives `SIGTERM` the same `2000 ms` refresh wait bound as a normal
`claude -p` exit (`shortenOAuthRefreshWait()` caps it there), so ending
through `stdin` EOF mainly removes the race between EOF and `SIGTERM` (and
avoids truncating any longer normal-exit wait if upstream raises it) rather
than eliminating POSIX refresh losses. A host that runs many sessions or polls
those queries still meets the upstream bound more often than one person at a
terminal.

claude's own way around it is a long-lived token: `claude setup-token` (a
browser sign-in, like `auth login`) prints an OAuth token valid for a year,
and a claude with it in `CLAUDE_CODE_OAUTH_TOKEN` authenticates with it and
never reads or refreshes the shared file. OAR has no login path for it (it
would hand the host a credential, which no OAR login does); the host runs it
once, keeps the token in its own secret store, and gives it to the processes
OAR starts:

- in the host's own environment, which the claude processes OAR runs outside
  sessions inherit (`authStatus` then reads `authMethod: "oauth_token"`);
- per session in `SessionOptions.env`, which records redact by its name.

The cost, per Anthropic's documentation: such a token makes model requests
only, so Remote Control sessions and claude.ai connectors are unavailable
(MCP servers configured locally still work). The token carries the
inference scope only, while the subscription login also has `user:profile`;
`accountUsage` asks claude's own `get_usage`, which then most likely reports
no limits (`unsupported` / `quota_unavailable`). Not verified: making one
takes a person signing in in a browser.

### Limit resets

[Remote-label evidence](../../experiments/claude-reset-remote-text/README.md)
verifies that changed native confirmation labels return unknown promptly
without confirming or making a redemption request.

**Driven through the interactive UI** ([contract](../spec/account-usage.md#claude-limit-resets),
[decision](../design/decisions.md#claude-limit-resets-through-its-interactive-ui)):
`inspectLimitResets` and `redeemLimitReset` type claude's hidden
`/limit-reset <kind>` in a pseudo-terminal and read the screen, because
`/limit-reset` has no `-p`, SDK or control-protocol form (2.1.322; the
`get_usage` control request reads `/api/oauth/usage` without the reset
parameters; [bundle 2.1.322]). The claim is claude's own
`POST /api/organizations/<org>/reset_rate_limits` with
`program: "cedar_ember"`, a grant id and a fresh request id per Yes; the
older `juniper_tide` program posts with no dialog. OAR never calls that
endpoint itself and never reads the credential. Limit resets remain Linux
only. The spec describes the hazards, safeguards and startup rules. Claude
starts with `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`, the prompt is
decided once the screen has held still for 3 s within a 30 s startup
cutoff, an empty box (or one holding only the dimmed suggestion) is ready
and any other text in it ends the call at once with nothing typed, and a
`startup_failed` result may carry `startup`, OAR's own name for the last
screen it recognised and the banner's version, never screen text.

When first-run onboarding blocks that prompt, OAR accepts only the exact
recorded default theme and Security notes pages, each once after a
stable screen. Any other or changed page, including sign-in choices or
consent, stops as `startup_failed` with `startup.screen: "onboarding"` and
no key sent on that page. Inspect and redeem results add optional
`onboardingCompleted: true` when the notice advances to recognised trust
or the empty prompt. Claude writes its own onboarding completion/version;
OAR writes no config and does not choose a new theme. The
[synthetic native probe](../../experiments/claude-reset-onboarding/README.md)
records the two onboarding writes separately from ordinary startup writes.

**A call that launches the UI costs one model request** (a 1-token check
at startup, recorded offline against a fake backend; calls that return
before launching send nothing). On a subscription that request is reported
to count as usage and may start an idle account's 5-hour window (a
third-party report for 2.1.316, not measured by OAR). So inspect only when
the person asks, and never poll.

Evidence: screens recorded from 2.1.322, 2.1.332 and 2.1.336 against fake
backends (including onboarding, confirmation dialogs, and 2.1.332/2.1.336
result lines); no
real account's reset has been spent through OAR. On real accounts (2.1.322
and 2.1.323, a new empty folder) the empty input box shows a dimmed
suggestion such as `Try "how do I log an error?"`, which the fake backend
never drew; the driver reads a box holding only `Try "…"` as empty (OAR
0.103.0 instead failed startup on it, `not_attempted` / `startup_failed`,
after the whole 30 s wait). On 2.1.332, Claude Code changed the command
result gutter (`  ⎿ \u00A0`), default theme onboarding selection (`Auto
(match terminal)`), Security notes trailing line (`Press Enter to continue`
without ellipsis), signed-out status text (`Not logged in · run /login`),
unnumbered early-use warning, and per-kind `not_offered` / `Reset used · no
resets left` result lines; OAR matches both the 2.1.322 and 2.1.332 forms. On
2.1.336, OAR also classifies the older program's non-5-hour limit refusal
(`Claude Code can't reset your <limit> · …`, reported as `program: "legacy"`
with every kind `not_offered`), its already-spent line (`Weekly reset used`
with or without `available again …`, reported as `program: "legacy"` with
`five_hour: "none"` on inspect and `no_reset` on redeem), its dateless
5-hour success line, and one-time startup notices ending with `Enter to
confirm · Esc to close` (reported as `startup.screen: "dialog"` without
dismissing user preferences).

### Logout

**Mapped** ([runtime logout](../spec/login.md#logout)): `logout` runs
`claude auth logout` over pipes with its stdin closed and `CLAUDECODE`
cleared, and `claude auth status --json` decides. Native behavior [bundle
2.1.292: `authLogout`, then `performLogout`]: claude first revokes the stored
claude.ai OAuth refresh token on Anthropic's side (`POST <token URL>/revoke`,
5 s); a revoke that fails is only logged and the local logout goes on, so
the token can then stay valid on the server until it expires. It then
deletes its stored credentials (`~/.claude/.credentials.json`, or the macOS
Keychain) and the account in `~/.claude.json`, and prints `Successfully
logged out from your Anthropic account.` with exit 0. A failure is `Logout
failed: <message>` on stderr with exit 1, which is `rejected` with the
message. Observed in a temporary home with no network [run 2.1.292]: logged
out already, claude prints the same success line and exits 0, and the result
is `logged_out`. With `ANTHROPIC_API_KEY` in its environment the status reads
`loggedIn: true`, `authMethod: "api_key"`, `apiKeySource:
"ANTHROPIC_API_KEY"` before and after the logout, so the result is `failed` /
`still_logged_in` (`claude auth logout succeeded, yet claude auth status
--json still reads logged in (api_key, from ANTHROPIC_API_KEY)`);
`CLAUDE_CODE_OAUTH_TOKEN` reads `oauth_token` the same way. OAR never touches
either variable. The deadline is 60 s. `auth logout` arrived in 2.1.41 with
`auth login` and `auth status` [doc changelog], so an older claude is
`unsupported` / `version_unsupported`. Verified against the fake CLI
([tests](../../tests/login/claude-logout.test.ts)); the real-login checklist
of [#192](https://github.com/botiverse/oar/issues/192) is not run yet.
[Logout](../../packages/oar/src/runtimes/claude/logout.ts).

## Harness fact matrix

The harness investigation questions, answered for the one interface OAR
calls: print mode with bidirectional `stream-json`. Claude Code ships as a
closed binary, so there is no source to cite. Evidence labels: **source** is
OAR adapter, projection, or test code; **observed** is a recorded run or a
file inspected on a named binary version; **vendor** is native documentation
no observation here has confirmed. Baselines: claude 2.1.268 (live contract,
2026-09-11), 2.1.261 (`claude --help` on linux, 2026-09-12), 2.1.237 (a
native transcript file inspected on linux, 2026-09-12).

Two mechanisms share a root word. **Resume** is the runtime rebuilding model
context from its own persisted material. **Replay** is OAR rebuilding an
observer's event sequence from OAR's own appended stream; it does not depend
on runtime resume. The "runtime side resume material" row describes the
former only.

### Matrix columns

| Column | Claude on OAR's path | Evidence |
|---|---|---|
| Session identity | A native UUID: OAR picks it for a new session (`--session-id`), a caller supplies it through `resume` (`--resume`). It survives the OAR process ([resume section](#session-creation-and-resume)). | source [adapter](../../packages/oar/src/runtimes/claude/session.ts); observed live contract resume scenario |
| Connection identity | None at the protocol level. One spawned process is the only connection; no frame carries a connection id and there is no second client path. | source adapter; observed fixture frames carry `session_id` only |
| Transport cursor | None. Frames carry no sequence number and no turn id; `seq` is assigned by OAR's kernel and does not outlive the process. `--replay-user-messages` echoes user messages and is not a position. | source [projection](../../packages/oar/src/runtimes/claude/projection.ts), [kernel](../../packages/oar/src/shared/session-kernel.ts); vendor [CLI reference][native-cli] |
| Event stream scope | Per process: frames go to the stdout of the process that produced them; nothing is broadcast to a second reader. | source adapter |
| Runtime side resume material | The native transcript, `<sessionId>.jsonl` under the Claude config home in a per `cwd` directory. It holds message content, not OAR's stream (question 2). `--resume` feeds it back to the model as context and replays no frames to OAR. Diagnostic reference only: OAR never replays observers from this file. | observed transcript 2.1.237; source [resume section](#session-creation-and-resume) |
| Vendor claim versus evidence | Confirmed by observation: resume continuity on the same `cwd` and in another one (2.1.288), interrupt through the control channel, subagent attribution through `parent_tool_use_id`. Vendor only: print mode transcript persistence identical to interactive mode. Unverified either way: two controllers resuming one id at once. Missing-ID resume fails before initialize succeeds (2.1.295). Vendor quirk observed: `result` frames with subtype `success` and `is_error: true`; since 2.1.337 such a frame can hold the model's closing text in `result` and the reason in `errors`, so a non-empty `errors` is the failure reason (#1329). | this page, [open gaps](#verification-and-open-gaps) |

### Eight dimensions

1. **Entry.** `claude -p --input-format stream-json --output-format stream-json
   --verbose --replay-user-messages --include-partial-messages`, then
   `--session-id <uuid>` (and `--name`) or `--resume <id>` (a fork:
   `--resume <source> --fork-session --session-id <uuid>`, optionally
   `--resume-session-at=<uuid>`, and `--name`), and optional
   `--model`, `--effort` (then a `get_settings` control request before the
   first turn) and one `--settings` object (service tier and
   [user configuration](#user-configuration)); then
   `--dangerously-skip-permissions` by default, or `--permission-prompts none`
   with an explicit native permission mode (omitting both bypass and
   `--permission-prompts none` when `SessionOptions.userQuestions: "host"` is
   combined with `--permission-mode` `default`, `acceptEdits`, or `plan`);
   `--permission-mode default|dontAsk` plus `--permission-prompt-tool stdio`
   under `SessionOptions.approvals: "host"|"decline"`;
   `--system-prompt-file`, `--append-system-prompt-file`;
   `--permission-prompt-tool stdio` under `SessionOptions.userQuestions: "host"`
   (which standalone keeps `--dangerously-skip-permissions`, and adds
   `EnterPlanMode` and `ExitPlanMode` to `--disallowed-tools`);
   `--setting-sources project,local
   --strict-mcp-config` under `userConfiguration: "exclude"`; `--json-schema`;
   then the host's `launchArgs`, `--add-dir`, `--mcp-config <file>` (for
   `SessionOptions.mcpServers`) and `--disallowed-tools`. `CLAUDECODE` is cleared from
   the child environment, as is an inherited `CLAUDE_CODE_ENTRYPOINT` (an explicit
   host entrypoint wins) and, when `SessionOptions.effort` is set, an inherited
   `CLAUDE_CODE_EFFORT_LEVEL` (an explicit `SessionOptions.env` value still wins). Prompts are `user` message lines on stdin. Present
   in 2.1.261 help but not on the session path:
   `--no-session-persistence` (the inventory and account
   usage readers pass it), `--tools`, `--agents`, `--bg`, `--cloud`, `--teleport`,
   `--remote-control`. Source:
   [launch](../../packages/oar/src/runtimes/claude/launch.ts).
2. **Session and state storage.** Native identity and transcript are claude's;
   OAR's record stream is process memory behind `records()` and is gone with
   the process. OAR owns no storage. Source: kernel; observed: the transcript
   file above.
3. **Event model.** One record per stdout frame (see the
   [mapping](#high-level-mapping-to-oar)). Frame classes in one recorded tool
   round: `system/init`, `system/thinking_tokens`, `rate_limit_event`,
   `assistant` with `thinking`, `tool_use`, `text` blocks, `user` with
   `tool_result` blocks, `result/success`; plus `control_response` answering
   OAR's interrupt and `control_request` from claude. That recording has no
   deltas; with `--include-partial-messages`, which OAR passes, `stream_event`
   frames carry them ([observation](#observation-children-and-history)). A
   turn is the span from OAR's `prompt` request to the `result` frame; no frame
   names the turn. Source: [projection](../../packages/oar/src/runtimes/claude/projection.ts);
   observed: [tool round fixture](../../tests/replay/fixtures/claude-tool-round.raw.jsonl).
4. **Ownership and identity.** The spawning OAR process owns the child.
   Records carry `sessionId` and `agentPath`; `parent_tool_use_id` nests a
   child under the Task call that spawned it. There is no lease against
   another controller and no connection id. Source: adapter, projection.
5. **Capability honesty.** Declared `{ queue: { durable: false },
   attribution: "attributed", images: true }`, and the session has `steer`,
   `withdraw`, `compact`, `stopTask`, `contextBreakdown`, and (on `>= 2.1.284`)
   `configure` (plus opt-in `answerApproval`, `answerQuestion`, and
   `lastModelRequest`); what an accepted steer or queue means is in the
   [steering section](#prompt-steering-queueing-and-abort).
   Source: adapter; observed: steering section.
6. **Deployment and lifecycle.** Local subprocess only. Process exit is an
   `exited` response ([unreachable runtime](#prompt-steering-queueing-and-abort));
   after it every control is rejected `runtime exited`. Hosted forms in the
   CLI (`--bg` with `attach`, `logs`, `respawn`, `rm`, `stop`; `--cloud`;
   `--teleport`; `--remote-control`) are vendor only here; OAR does not use
   them and has no evidence about their lifecycle events. Source:
   [death test](../../tests/claude/claude-session-death.test.ts); vendor
   [CLI reference][native-cli].
7. **Tools and permissions.** Default `--dangerously-skip-permissions`, or
   explicit `default`, `dontAsk`, `acceptEdits` or `plan` with native local
   approval denial (`--permission-prompts none`). On `2.1.274` and later,
   `SessionOptions.approvals: "host"` opens `--permission-mode default` with
   `--permission-prompt-tool stdio`, holds non-question `can_use_tool` requests
   for `Session.answerApproval`, and `"decline"` uses `--permission-mode
   dontAsk` (or `default` alongside `userQuestions: "host"`) and denies every
   non-question `can_use_tool` request immediately.
   Under `SessionOptions.userQuestions: "host"` without `approvals: "host"`, OAR adds
   `--permission-prompt-tool stdio` (keeping `--dangerously-skip-permissions`
   standalone, or omitting both bypass and `--permission-prompts none` when
   combined with `--permission-mode` `default`, `acceptEdits`, or `plan`, and
   disallowing `EnterPlanMode` and `ExitPlanMode`), where `AskUserQuestion`
   waits for `Session.answerQuestion` and every non-question `can_use_tool` is
   denied immediately.
   Reapply the mode and options on resume. Tool blocks map as in the
   [mapping](#high-level-mapping-to-oar); a `control_request` from claude is a
   `toApp` request. OAR automatically declines unattended MCP `elicitation` requests with
   `{ action: "decline" }` (recorded as `answered` / `app_answered`), holds
   non-question `can_use_tool` requests for `Session.answerApproval` under
   `approvals: "host"` or denies them under `approvals: "decline"` and
   `userQuestions: "host"`, and leaves other unexpected requests unanswered.
   Under skip permissions without `userQuestions: "host"` or `approvals`, no
   `can_use_tool` has been observed. Source: projection and session.
8. **Extension points.** MCP, agents, skills, plugins, hooks, and permission
   callbacks exist natively; OAR passes session MCP servers (`--mcp-config`),
   tool denials (`--disallowed-tools`) and noninteractive native permission
   modes through launch arguments. OAR reads skills, MCP
   servers, and MCP tools through workspace-scoped inventory queries, and
   discovers models with the `list_models` control request. Source:
   [tools section](#tools-permissions-and-extensions),
   [models section](#models-instructions-and-context);
   [experiments](../../experiments/README.md).

### Six questions

1. **Is the native session id stable across a host restart, and can it be
   reopened?** Yes: a new process with `--resume <id>` keeps the id and the
   model recalls earlier turns, in the same `cwd` (observed, live contract)
   and in another ([resume in another directory](resume-cwd.md), 2.1.288).
   A missing id fails the open in about a second, before `initialize` is
   answered (2.1.295, [resume section](#session-creation-and-resume)).
2. **Does the runtime log keep every frame or only turn snapshots?** Neither.
   The transcript inspected here (2.1.237, an interactive session, 15869
   lines) is a tree of entries linked by `parentUuid`, one entry per `user`,
   `assistant`, `attachment`, or `system` item, plus bookkeeping entries such
   as `queue-operation`. It holds full content blocks, including `tool_use`
   and `tool_result` with `is_error`, and zero `control_request`,
   `control_response`, or `interrupt` entries and zero deltas. OAR's own
   rejections (`busy`, `no active turn`) never reach claude, so they cannot
   be there. Whether print mode with `stream-json` writes the same entries is
   vendor only ([sessions][native-sessions] says print mode persists unless
   `--no-session-persistence`); it was not inspected.
3. **Is a stream rebuilt from that log isomorphic to the original?** No.
   Absent from the transcript: every OAR request and response record
   (`prompt`, `steer`, `queue`, `abort`, `dispose`, `exited`, rejections),
   the control frame pairs, `seq`, and the `system/init`, `rate_limit_event`,
   and `result` frames as frames. Recoverable: message content, tool call
   pairs with their outcome, order, and the tree. A rebuild is a subset with
   a different envelope.
4. **Can a second observer attach to the same session?** On OAR's stream,
   yes and without limit through `rawEvents` with a cursor (source, kernel;
   [observation section](#observation-children-and-history)). At the runtime
   there is no second reader of one process; two processes resuming one id
   at once is unverified.
5. **Is there a recognizable last frame on process death, and what does the
   log say about an in flight tool call?** No runtime frame. The last record
   is OAR's `exited` response with `requestId ""` and code `null` (source,
   death test). The stream then holds a `tool_call_started` with no
   `tool_call_ended`. The transcript then holds the `tool_use` without its
   `tool_result` until a `--resume` writes an interrupted error result and a
   synthetic `No response requested.`
   ([crash and resume](crash-resume.md), 2.1.284).
6. **Do hosted forms report environment lifecycle events?** Not on OAR's
   path. The CLI exposes background, cloud, teleport, and remote control
   modes (vendor); OAR spawns none of them and has no evidence about their
   events or granularity. The local surfaces probed on 2.1.237/2.1.261 do
   not appear to have an environment lifecycle concept.

### Tool call outcome reporting

A `tool_result` block reports its call's outcome through `is_error` ([src]
stream-json schema). Vendor: the Messages API defines the field as optional,
false by default ([tool result blocks][native-tool-result]). Observed: the
inspected transcript (2.1.237) has 2217 `false` and 158 `true`; 2.1.288 leaves
the field out of a successful Read, Write or Edit result and keeps `false` on
Bash (Ferry's log, 2026-10-03), so an absent field reads as `ok`. The
[tool round fixture](../../tests/replay/fixtures/claude-tool-round.raw.jsonl)
has no `is_error` on its result: the
[recording helper](../../sea-trial/record/claude.ts) keeps only
`tool_use_id` and `content`. The mapping to `tool_call_ended.result` is in
the [mapping table](#high-level-mapping-to-oar); the block stays verbatim in
`native`. A missing tool result after process death is not an observed
failure.

### Native identity, the peer registry, and declared capability, probed live

Observations from **2.1.237** and **2.1.261** on linux x64, probed 2026-09-12
outside OAR. They describe the runtime's own local surfaces, not adapter
behaviour.

**Identity is the live process, not the connection.** Session identity is a
UUID that names the session JSONL file; the runtime process mints and
registers it locally, with no central authority. Runtime identity is
separate: a triple `(pidDomain, pid, procStart)` plus one socket per process
at `cc-socks/<pid>.sock`. The socket path is the address, so a process, not a
connection, is addressable. `pidDomain` carries a PID-namespace inode, which
keeps two containers from colliding, and `procStart` guards against PID
reuse, so the triple is host local while the session UUID is globally unique.
The two layers have different lifetimes.

**Discovery is peer to peer; stale registry entries were observed.** There is
no broker: an observer reads `~/.claude/sessions/` and connects to the peer's
socket. `sessions/<pid>.json` was not removed after the observed process
deaths (PID 1360120's entry remained with no such process), and 52 empty
`session-env/<uuid>/` directories remained from processes long gone. A
registry entry alone does not establish liveness; a reader has to verify it
against the socket or `procStart`.

**`peerFeatures` reports declared capabilities.** A peer reads the feature
list the other side reports rather than assuming. The list grows with the
version: one entry on 2.1.237, three on 2.1.261, visible directly when both
versions run on one machine. The declarations were inspected; none of the
advertised features was exercised.

## Verification and open gaps

[`experiments/live-contract.ts claude`](../../experiments/live-contract.ts)
covers every promise above on the real login (logs under
`oar-trial-run/live-claude-*`); the remaining
[experiments](../../experiments/README.md) cover steering phases, abort,
queue, resume, catalog and model readback.
[Vendor tests](../../sea-trial/vendor/claude.vendor.test.ts) use the real CLI
with a scripted model for tools, 400-error settlement, silent 401 retry,
approval bypass, prompt configuration through compaction and the dispose
tail. Shared [session cases](../../sea-trial/cases/session.ts) intentionally
make weaker steering/resume assertions.

Open gaps: session MCP servers on a real login (verified against a scripted
provider only) and against a project- or local-scope server, an effort
clamp by `maxEffortLevel` (exercised with `effortFallback: "lower"` only
through model capability clamping on `claude-opus-4-6`; user-configured
`maxEffortLevel` in `~/.claude/settings.json` was not exercised against a
scripted provider), accepted-input receipt under load,
late interrupts across turns, a
recorded `/clear` and `get_usage` answer, concurrent-child interleaving, native identity changes
after conversation reset, the resumability floor of a session JSONL, and
whether anything ever collects `sessions/<pid>.json` or `session-env/<uuid>/`.

[native-cli]: https://code.claude.com/docs/en/cli-reference
[native-sessions]: https://code.claude.com/docs/en/agent-sdk/sessions
[native-loop]: https://code.claude.com/docs/en/agent-sdk/agent-loop
[native-input]: https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode
[native-output]: https://code.claude.com/docs/en/agent-sdk/streaming-output
[native-subagents]: https://code.claude.com/docs/en/agent-sdk/subagents
[native-permissions]: https://code.claude.com/docs/en/agent-sdk/permissions
[native-tool-result]: https://docs.claude.com/en/docs/agents-and-tools/tool-use/implement-tool-use

## Disallowed tools

`SessionOptions.disallowedTools` goes to native `--disallowed-tools` on
both new and resumed print-mode processes. Use Claude names such as `Bash`,
`Read` and `mcp__server__tool`; OAR passes the names unchanged. Omitted or
empty lists add no flag. The native tool selector removes built-in and MCP
tools from provider requests even with OAR's usual permission bypass.

Unknown or wrong-case names such as `NoSuchTool` or `bash` are accepted
silently and disable nothing. Neither Claude nor OAR reports that no tool
matched; use the native spelling (`Bash`, not `bash`).

Evidence and verification limits: [tool-denial audit](../../experiments/disallowed-tools-2026-10-08.md).

## Launch arguments

`SessionOptions.launchArgs` go on claude's command line after OAR's own flags and before `--add-dir`, `--mcp-config` and `--disallowed-tools`. Each takes several values until the next argument that starts with `-`, so a bare host value (one that is neither a flag nor a flag's value) after them would be read as theirs. OAR refuses at open (`UnsupportedOptionError` on `launchArgs`) a flag it manages itself, whose use would break the session or be silently overridden: `--continue`/`-c` and `--session-id` (claude exits next to OAR's own session id), `--resume`/`-r` (use `SessionOptions.resume`), `--fork-session` (use `SessionOptions.fork`, which passes it with the id OAR assigns so `Session.id` reports the fork's; with a fork also `--resume-session-at`, use `fork.through`), `--permission-prompt-tool` (OAR sets it for `SessionOptions.userQuestions` or `approvals`), `--print`/`-p`, `--input-format`, `--output-format`, `--include-partial-messages`/`--no-include-partial-messages`, `--replay-user-messages`/`--no-replay-user-messages`, `--model` (use `SessionOptions.model`), `--effort` (use `SessionOptions.effort`), `--system-prompt`/`--system-prompt-file` (use `SessionOptions.systemPrompt`), `--append-system-prompt`/`--append-system-prompt-file` (use `SessionOptions.appendSystemPrompt`), `--name`/`-n` (use `SessionOptions.name`), `--json-schema` (use `SessionOptions.outputSchema`), and `--` (OAR appends flags after host `launchArgs`), in `--flag=value` form and for short flags in attached form such as `-pfoo` or `-rabc` ([#336](https://github.com/botiverse/oar/issues/336), [launch-args.ts](../../packages/oar/src/runtimes/claude/launch-args.ts)). Each argument is normalized on its flag prefix, so a flag's value that happens to look like one of these is refused too; pass such text through the matching `SessionOptions` field instead. `--no-session-persistence` is allowed, but claude then keeps no transcript, so resuming the session later fails with `SessionNotFoundError`. A host `--settings` is also refused whenever OAR supplies its own [settings argument](#service-tiers). Other arguments pass unchecked: an unknown flag makes claude exit at once, so a fresh session without a readback can open with the exit as its first record; resume and settings readbacks reject at open if it exits before answering. Never recorded; give them again on resume. See [launch arguments](../spec/runtime-matrix.md#launch-arguments).

`--permission-mode` (`default`, `dontAsk`, `acceptEdits` or `plan`) replaces
OAR's default bypass and adds `--permission-prompts none` (except with
`SessionOptions.userQuestions: "host"` on `default`, `acceptEdits` or `plan`,
where OAR uses `--permission-prompt-tool stdio` and denies non-question
approvals). Explicit `SessionOptions.approvals` owns the mode and cannot be
combined with permission launch arguments. Its refusals, limits and resume rule are under
[permissions](#tools-permissions-and-extensions).
**Resume must repeat the mode: omission restores OAR bypass.**

## Additional directories

`SessionOptions.additionalDirectories` maps to `--add-dir`, after the host's
launch arguments and before the other variadic flags. Paths resolve against
`cwd`; cwd stays primary. The same flag is supplied on resume. Empty or
omitted adds no override to native configuration. This does not change OAR's
permission mode or provide OS isolation.

Claude 2.1.296 placed the extra path in the provider request's user environment
context, under “Additional working directories”, on both new and resumed
sessions. The regression uses the real binary with a local provider.

The extra directory's `CLAUDE.md` was not loaded by default. Setting native
`CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` loaded its marker in the
same probe; hosts may pass that variable through `env` when wanted. Loading
project rules or instruction files varies by runtime and is not guaranteed
by `additionalDirectories`.

[Evidence and verification limits](../../experiments/additional-directories-2026-10-11.md).

## Structured output

`SessionOptions.outputSchema` supplies native `--json-schema` as JSON. It
applies to the process, including subsequent prompts, held queued inputs,
steers within the current turn, and spontaneous turns. Pass it again when
resuming. A `--json-schema` in `launchArgs` is refused.

On a successful `result`, OAR carries `structured_output` unchanged on
`turn_ended.outcome.structuredOutput`. This is Claude's own validated value;
OAR adds no validation and never parses result text into it. A missing field
stays absent, and an explicit `null` is retained. Failed and aborted outcomes
do not carry it. `promptAndWait`, status and SessionView preserve the same
outcome live and from saved records.

**Completed does not guarantee a structured value, even with `outputSchema`.**
When the model never calls `StructuredOutput`, or returns plain text after
an invalid call, Claude can remind it once and then end with `result/success`,
`is_error: false` and no `structured_output`. OAR preserves that completed
outcome without the field. Hosts must check whether `structuredOutput` is
present, not just whether `kind` is `completed`.

With Claude 2.1.296 and a scripted provider, incorrect values exhausted native
StructuredOutput retries and ended with `error_max_structured_output_retries`
(`terminal_reason: structured_output_retry_exhausted`), mapped to
`failed: output_schema` with the native reason. A malformed schema instead made the
process exit; it did not produce a validated value. This is not a promise
that every invalid schema fails at open.

[Native evidence and regressions](../../experiments/structured-output-2026-10-11.md).

## Command discovery

Independent inventory, model-list and account-usage control readers stop
their owned process tree during cleanup, including Windows npm launchers and
their native children, and wait for the process exit before returning.

`commands(installation, { cwd })` reads the `commands` array from a fresh
print-mode `initialize` response, with session persistence disabled and no
user prompt. It reuses the inventory handshake once, extracts only command
metadata, and closes the process. Account, organization and other initialize
fields never leave this reader. Missing or malformed lists return
`unavailable`, not an empty catalog.

Names, descriptions, argument hints and aliases come from the native array.
Native `builtin: true` gives `source: "builtin"`; absent provenance stays
absent. The catalog can overlap `skills()` and includes native built-ins;
it does not promise that every entry works without an interactive UI or
starts a model turn. OAR does not execute or emulate commands for discovery.

On Claude 2.1.296 (2026-10-11), isolated configuration and one project command
produced 49 entries. The project command retained its native description and
argument hint, and another workspace excluded it. No login or model request
was needed. Counts depend on native configuration and are not a contract.
[Probe and evidence](../../experiments/commands-2026-10-11.md).

## Coming from the Claude Agent SDK

The Agent SDK is a library that starts the Claude Code binary and speaks the
same stream-json control protocol this adapter speaks; OAR drives the binary
directly and does not depend on the SDK. In common host scenarios OAR aims to
be no worse than the SDK
([comparison with 0.3.296, #342](https://github.com/botiverse/oar/issues/342)).
Where an SDK option has a counterpart:

| Agent SDK | OAR |
| --- | --- |
| `query({ prompt })`, a streamed `prompt` | `promptAndWait(session, text)`; later inputs `prompt`, `steer`, `queue` |
| a user message pushed mid-turn (default priority) | `session.steer(text)` |
| `priority: "later"` | `session.queue(text)` |
| `priority: "now"` | `session.abort()`, then `prompt` |
| `q.interrupt()` | `session.abort()` |
| `options.resume` | `SessionOptions.resume` |
| `forkSession`, `resumeSessionAt` | `SessionOptions.fork` (with `resume`), `fork.through` ([fork](#session-creation-and-resume)) |
| `options.continue` | not offered; `--continue` and `--fork-session` in `launchArgs` are refused |
| `options.model`, `options.effort` | `SessionOptions.model`, `SessionOptions.effort` (the open fails when claude would apply another level, or none: [effort](#models-instructions-and-context)) |
| `q.setModel`, `applyFlagSettings` mid-session | `session.configure({ model?, effort? })` on Claude Code `>= 2.1.284` ([live configuration](live-configure.md); `effort: null` rejected); reopen with `resume` below `2.1.284` or to clear effort |
| `options.cwd`, `options.env` | `SessionOptions.cwd`, `SessionOptions.env` (parent-session markers dropped) |
| `options.additionalDirectories` | `SessionOptions.additionalDirectories` |
| `options.disallowedTools` | `SessionOptions.disallowedTools` |
| `options.tools` | `launchArgs: ["--tools", "Read,Grep"]` |
| `options.mcpServers` (stdio, http) | `SessionOptions.mcpServers` |
| `createSdkMcpServer` (in-process tools) | `serveMcpTools({ name, tools })`: an http MCP server in the host process, attached as an `mcpServers` entry ([host-served tools](../spec/runtime-matrix.md#host-served-tools)); claude's in-process SDK channel is not used ([#341](https://github.com/botiverse/oar/issues/341)) |
| `systemPrompt` string, or preset with `append` | `SessionOptions.systemPrompt`, `SessionOptions.appendSystemPrompt` |
| `outputFormat` with a JSON schema | `SessionOptions.outputSchema`; the value in `TurnOutcome.structuredOutput` |
| `options.agents` | `launchArgs: ["--agents", json]` |
| `settingSources` | `launchArgs: ["--setting-sources", ""]` |
| `plugins` | `launchArgs: ["--plugin-dir", path]` |
| `maxTurns`, `maxBudgetUsd` | `launchArgs: ["--max-turns", "2"]`, `["--max-budget-usd", "0.5"]`; ends as `failure: "limit_reached"` |
| `permissionMode` | `launchArgs: ["--permission-mode", "dontAsk"]` (also default, acceptEdits, plan) for noninteractive local denial, or `SessionOptions.approvals` (`"host"` / `"decline"`, `>= 2.1.274`); must be repeated on resume |
| `canUseTool` | `SessionOptions.approvals: "host"` (`Session.answerApproval`, or `"decline"`, `>= 2.1.274`) for tool approvals; `SessionOptions.userQuestions: "host"` (`Session.answerQuestion`, `>= 2.1.274`) for `AskUserQuestion` |
| hooks callbacks | no OAR callback API; native configured hooks remain native |
| `listSessions` | `experimentalClaudeListSessions` on `@botiverse/oar/runtimes/claude` ([#631](https://github.com/botiverse/oar/issues/631); [design](../design/decisions.md#claude-driver-native-session-store-and-native-control-2026-12-26)) |
| `getSessionMessages` | `experimentalClaudeReadSession` on `@botiverse/oar/runtimes/claude` ([#631](https://github.com/botiverse/oar/issues/631); [design](../design/decisions.md#claude-driver-native-session-store-and-native-control-2026-12-26)) |
| stream-json `control_request` subtypes / SDK control methods | `experimentalClaudeNative(session).request(subtype, request?, options?)` on `@botiverse/oar/runtimes/claude` ([#631](https://github.com/botiverse/oar/issues/631); [design](../design/decisions.md#claude-driver-native-session-store-and-native-control-2026-12-26)) |
| `result.usage`, `modelUsage` | `session.usage()`, `contextBreakdown()`; `contextUsage()` from the last call's assistant `usage` |
| `result.total_cost_usd` | not reported (list-price estimate) |
| `q.accountInfo()` | `claudeRuntime.authStatus()`, `accountUsage()`, `login()` |
| `supportedModels()` | `claudeRuntime.listModels()` |
| `supportedCommands()` | `claudeRuntime.commands()` |
| `pathToClaudeCodeExecutable` | `OAR_CLAUDE_BIN` |

## User configuration

Choose the configuration sources to leave out on each open or resume, for
example `userConfiguration: { exclude: ["instructions"] }`. All combinations
preserve the native login, transcript location and host-provided MCP servers.

| Category | What Claude skips | What remains |
|---|---|---|
| `settings` | The native user settings source, including its hooks, plugins, skills, commands and agents. Selecting `--setting-sources project,local` also removes top-level user MCP servers from `.claude.json`. | Local-scope MCP for the current project, project `.mcp.json`, project hooks, and user instruction files. |
| `mcp` | User, local and project MCP via `--strict-mcp-config`, and account connectors via `ENABLE_CLAUDEAI_MCP_SERVERS=false`. | Host session MCP, plus the settings and instructions otherwise selected. |
| `instructions` | Home instructions and rules via `claudeMdExcludes`, and automatic memory via `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. | Project memory and the selected settings and MCP sources. |

The instruction exclusions cover the default and explicit config directories,
`~/CLAUDE.md` and `~/CLAUDE.local.md`, including when the project is below
home. A custom automatic-memory directory configured in user settings also
disappears when that settings source is omitted. OAR combines instruction
exclusions and a requested service tier in one `--settings` argument.

Omission, `"include"` and an empty exclusion list preserve normal loading.
`"exclude"` selects all three categories. An open rejects host launch flags
that override a selected category's managed flag. Earlier conversation text
remains available on resume.

Excluding settings or instructions also rejects a user directory that lies on the native cwd's ancestor
chain by real path but not by its configured spelling, before starting a
process. This includes a `.claude` directory on that chain that aliases the
configured user directory. Symlinks or Windows junctions outside the ancestor
chain are allowed. On Windows, both the launch spelling and the canonical
cwd's ancestor chains are checked: Windows can retain junctions in its cwd,
and Claude's own canonicalization has not been established. POSIX uses the
canonical cwd chain. Claude 2.1.309 can classify the
same user skills, agents and memory as project content when its canonical
cwd and the configured home use different path spellings. This was reproduced
on Linux with the [path-alias probe](../../experiments/claude-user-configuration/path-alias.ts);
the macOS fixture exposed the `/var` versus `/private/var` case.
OAR does not rewrite either path, because that can change native credential
or Keychain lookup. Inclusion keeps normal native path handling.

The [native regression](../../sea-trial/vendor/claude-user-configuration.vendor.test.ts)
runs Claude 2.1.309 against local model, MCP and OAuth stand-ins. Its positive
control loads an installed local plugin, user skills/commands/agents, hooks,
MCP, rules and memory. Exclusion removes them while keeping project hooks,
project memory and host MCP. An expired synthetic OAuth credential is
refreshed into its native store; a later fresh process actually sends the
rotated token and remains logged in. The same native session also resumes
through exclusion and inclusion modes. Separate fast/default tier cases
confirm Claude's native `fast_mode_state` and the absence of home memory
in the same session. No real account or provider is used.

On macOS 26.6.2 CI with Claude 2.1.309, the default Keychain was unavailable
(`security show-keychain-info` exited 37). Both inclusion and exclusion exchanged
a token from an expired plaintext credential, but subsequent model requests
still used the old token. This is native behavior observed under that storage
condition; it was not reproduced separately in SSH or launchd hosts.
The writable-Keychain control passed on the same macOS CI version on
2026-10-24: both inclusion and exclusion refreshed once, persisted the rotated
credential in the original Keychain, and sent the new access token from a later
fresh process without another refresh. Auth status remained logged in, and the
same native session resumed in both modes. The fixture creates a disposable real
Keychain and routes its child `security` commands to that file without replacing
the default Keychain or search list; its seeded account matches the child
`USER`. Other platforms retain the credential-file fixture. Setup errors fail the test, and token-reuse assertions remain strict.

`SessionOptions.nativeMemoryDefault: "off"` is refused at open
(`refusedSessionOptions.nativeMemoryDefault`). Claude **2.1.292** merges five
settings layers (`userSettings`, `projectSettings`, `localSettings`,
`flagSettings`, `policySettings`) with no layer below user settings; both
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `--settings '{"autoMemoryEnabled":false}'`
hard-override explicit user `autoMemoryEnabled: true` (observed on Linux x64
2.1.292 against a local scripted provider). Use
`userConfiguration: { exclude: ["instructions"] }` when a hard disable is
wanted. `Session.capabilities.nativeMemory` is also omitted so Claude keeps its
immediate post-spawn open contract without waiting for a control response.

## Orientation query costs

`listModels()` starts a short-lived native print process and sends the
`list_models` control request ([catalog](#models-instructions-and-context)).
It loads the current workspace's configuration with hooks and MCP servers
switched off, and can perform native account I/O. No model prompt is sent. `authStatus()` is not declared local: an expired OAuth record
can trigger network refresh. Explicit orientation `account` depth also reads
usage, which can execute the configured `apiKeyHelper`; native auth status alone
did not execute that helper in the Linux 2.1.309 control. Local orientation
therefore skips this reader rather than parsing credential files. The
[probe](../../experiments/orientation/README.md) uses synthetic stores and a
network recorder.

The shared-store probe on 2.1.309 observed native refresh coordination on Linux
with its credential file and macOS 26.6.2 with an isolated writable Keychain:
an auth-status process and a session starting from the same expired credentials
made one refresh exchange, and both used the rotated token. Native
`.oauth_refresh.lock` and `.storage-write.lock` files appeared. In a second
control, auth status refreshed while a session's model request was in flight.
After the local server rejected that request's old token with 401, the session
reread the rotated credentials and completed without a second refresh exchange.
The native implementation also rereads credentials after acquiring its refresh
lock. These are observations of one version with a local OAuth stand-in, not
a guarantee against every provider, storage or process failure. Hosts still
own scheduling of account queries; the aggregate adds no credential lock or
retry. Both macOS controls passed in CI on 2026-10-24, with matching persisted
tokens and a later fresh auth-status process still reporting logged in. This
does not cover a locked or unavailable login Keychain.

## Reader environment

Installation, models, usage and inventories accept the same explicit `env` as
authentication and sessions. Native queries retain Claude's parent-marker
cleanup; installation readiness and version commands use the supplied overlay.
See [reader environments](../spec/orientation.md#environment).

## Native task control

`stopTask(taskId)` sends native `stop_task`, records its acknowledgement,
and leaves the root turn and siblings alone. Task completion remains the
native notification. Claude 2.1.318 also accepted an unknown id, so accepted
never proves existence or termination. Linux controls covered background
Bash and foreground Agent tasks, a surviving sibling and a later parent prompt.

[Native evidence and reproducible probes](../../experiments/task-controls/README.md).

### Independent skill provenance

Skill provenance retains native `source` and `pluginName` (as `plugin`).
Settings and policy classifications map to the shared `scope`; plugin identity
alone does not override a settings scope. Missing or new classifications remain
unknown. See [skill provenance](../spec/inventory.md#skill-provenance).

## Failures

Measured on Claude **2.1.292** against a scripted provider
([failure evidence](../spec/runtime-matrix.md#failure-evidence),
[classifier](../../packages/oar/src/runtimes/claude/failure.ts)). Every cause
ends the turn with an `assistant` frame whose top-level `error` names a
category (its text is the message), then a `result` with `is_error: true`,
`api_error_status` (the HTTP status; `null` when no request was sent) and
`terminal_reason`. A retried cause first sends `system/api_retry` frames
`{attempt, max_retries, retry_delay_ms, error_status, error}`: 10 retries by
default (`CLAUDE_CODE_MAX_RETRIES`; the runs set 1).

| cause | `assistant.error` | `api_error_status` | retried (`api_retry.error`) | oar |
|---|---|---|---|---|
| missing login | `authentication_failed` ("Not logged in · Please run /login") | `null` | no | `auth`, `missing` |
| invalid key | `authentication_failed` | 401 | yes (`authentication_failed`) | `auth`, `rejected` |
| unknown model | `model_not_found` | 404 | no | `model_unavailable` |
| rate limited | `rate_limit` | 429 | yes (`rate_limit`) | `rate_limited` |
| usage limit (400) | `unknown` | 400 | no | `quota`: the words ("specified API usage limits"), the last resort |
| billing: credit balance (400) | `billing_error` ("Credit balance is too low") | 400 | no | `billing` |
| billing: 402 | `unknown` | 402 | no | `billing` (the status) |
| server error | `server_error` | 500 | yes (`server_error`) | `provider` (the status) |
| overloaded | `server_error` | 529 | yes (`overloaded`) | `overloaded` (the status) |
| oversized context | `invalid_request`; `terminal_reason: prompt_too_long` | 400 | no | `input_too_large` |
| inside the stream | none: claude retries the stream, then repeats the request without streaming, and that answer ends the turn | | | |

After a tool call the fields are the same; an oversized context first tries
compaction (`system/status` `compacting`).
[Claude 2.1.326 controls](../../experiments/claude-compaction-start/README.md)
observed the same start on manual compaction and automatic recovery after a
tool result. Sanitized recorded Claude 2.1 assistant/result pairs show
`verification_required` with 403 (`auth`) and `overloaded` with 529 on the
result (`overloaded`). A recorded 2.1.325 weekly-limit assistant names
`api_error: "usage_limit_reached"` (`quota`), with optional
`api_error_params.rate_limit_info` carrying the native limit name and reset in
Unix seconds ([sanitized recorded frames](../../tests/fixtures/claude-synthetic-failures.json)).
A generic `rate_limit` is `quota` only when the latest `rate_limit_event` names
a rejected limit with a reset and no available overage; otherwise it stays
`rate_limited` ([when a limit resets](../spec/runtime-matrix.md#when-a-limit-resets)).
Declared categories no run produced (`oauth_org_not_allowed`,
`account_on_hold`, `max_output_tokens`, `cloud_credential_error`) stay unmapped
and fall through to status.


### Side questions

`sideQuestion` takes the native session UUID and its working directory.
Pass the same `env` overrides used to open the source, including any
`CLAUDE_CONFIG_DIR`. Claude looks up the UUID in that configuration's
session store. The fork uses Claude's configured default model unless the
host passes `model`. Pass the source model explicitly to use it again.

Claude Code 2.1.326 answered from the stored history both while a source turn
was waiting for its provider and after the source session was disposed. Each
answer belonged to a new native fork. The fork saved no session file and
left the source transcript unchanged.

OAR sends the question on stdin, gives the fork zero tools, supplies an empty
strict MCP configuration, disables user and project hooks, turns verbose
output off, and asks Claude to skip session persistence. With `verbose: true`
in the user's settings, Claude 2.1.337 prints `--output-format json` as an
array of events instead of the one result object the answer is read from.
Managed policy hooks still run, as the administrator set them. The fork makes
its own provider request. A timed-out or aborted request rejects. Otherwise
the call resolves to `{ kind: "ok", answer }`, or to `{ kind: "failed",
reason }` when Claude exits with an error, reports an error result, or
returns no answer attributed to the fork. Either outcome carries `usage`
when the fork's own result, matched by its `session_id`, reports usage. It is
read from that result's `usage`, main loop only, as for a turn: `modelUsage`
of a resumed process can include the source's earlier turns. [Claude hook precedence](https://code.claude.com/docs/en/hooks#disable-or-remove-hooks)
