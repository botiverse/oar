# DeepSeek Harness (DSH)

OAR reaches DSH through its own plugin host, not through DSH's ACP server. Each
session owns one `dsh --profile acp --patch <private file>` process with the
`acp` protocol plugin disabled and a private bridge plugin inserted by its
absolute file URL. The profile supplies the native core and its stdin shutdown;
no ACP message is exchanged. Runtime id `dsh`, placement isolated only.

Native evidence: the [plugin probe](../../experiments/dsh-plugin/README.md) and
`sea-trial/vendor/dsh*.vendor.test.ts` against the real CLI with a loopback
provider. The first three rows are the Linux x64, Node 24 runs from 2026-11-05.
The later rows list the platforms and controls measured for those releases.

| Version | Vendor tests or focused native controls | Shared behavior suite |
|---|---|---|
| 0.2.1-rc.5 (November 5 CI pin) | 18 passed | 18 passed, 1 skipped by capability (`accountUsage`) |
| 0.2.2-alpha.2 | 18 passed | 18 passed, 1 skipped by capability |
| 0.2.2-rc.1 (`latest` and `next` on November 5) | 18 passed | 18 passed, 1 skipped by capability |
| 0.2.2-rc.3 | All 15 [file and shell controls](../../experiments/dsh-option-boundaries/README.md#session-scoped-writable-roots-and-shell-jobs) passed on Linux x64 and macOS arm64, including writable roots on open and resume. | Focused probes only |
| 0.2.2-rc.5 | All 15 writable-root controls passed on Linux x64. On Linux, [automatic and manual compaction](../../experiments/dsh-option-boundaries/README.md#image-input-and-compaction) reported matching boundaries. | Focused probes only |
| 0.3.0-rc.2 | Linux x64 [local provider checks](../../experiments/runtime-version-checks/2026-12-14.md) passed 63 vendor tests and failed seven on system prompts, unknown tool names, error reporting and default log upload. | 19 passed, 1 skipped |
| 0.3.0-rc.3 | Linux x64 [local provider checks](../../experiments/runtime-version-checks/2026-12-16.md#dsh-resume-roles) passed 63 vendor tests and failed the same seven as 0.3.0-rc.2. | 19 passed, 1 skipped |
| 0.3.0-rc.4 | Linux x64 [local provider checks](../../experiments/runtime-version-checks/2026-12-18.md#dsh-resume) passed 63 vendor tests and failed the same seven as 0.3.0-rc.3 on Node 24.22.3. | 19 passed, 1 skipped |

The [daily version inventory](../../experiments/runtime-versions.ts) compares
`@deepseek-ai/dsh`'s npm `latest` with `OAR_DSH_BIN` or `dsh` on PATH. Each new
version gets its own loopback-provider behavior and vendor runs; the CI pin
remains separate. [November 5 evidence](../../experiments/runtime-version-checks/2026-11-05.md);
`latest` is still 0.2.2-rc.1 in the [November 15 check](../../experiments/runtime-version-checks/2026-11-15.md).

Real provider (Bugen ran `d6e41da` on Linux, with a pay-per-use DeepSeek API
key, not a first-party plan; model `deepseek-official/deepseek-flash`, effort low): inference,
tool call, resume, mid-turn cancel and usage passed on 0.2.2-rc.1 and 0.2.1-rc.5.
0.2.2-alpha.2 was not run on a real key.

CI run 42078076588 on the 0.2.1-rc.5 pin (not 0.2.2-rc.1):
[macOS](https://github.com/botiverse/oar/actions/runs/42078076588/job/127423516264)
passed 18 vendor and 18 behavior cases;
[Windows](https://github.com/botiverse/oar/actions/runs/42078076588/job/127423516172)
passed 17 vendor and 18 behavior cases. Each behavior suite skipped
`accountUsage`; Windows also skipped the POSIX-only mid-turn process-kill case.

## Native interface

DSH is a Cordis plugin tree. Injected services, with no package import:

- `agents`: `create({sessionId, meta: {cwd}, agentOptions})`, `resume({resumeSessionId, agentOptions})`, returning a handle with `agent` and `dispose()`.
- `agent`: `status`, `followup(message)`, `steer(message)`, `cancel(cause, {keepInbox})`, `inbox.nextTurn`, `inbox.nextStep`, `inbox.remove(id)`; `agent.model.current()` and `select()` from 0.2.2-alpha.2, absent on 0.2.1-rc.5.
- `llm.resolveCallConfig(route)`: validates a route and effort before any provider request; `llm.listProviders()`, `listModels(provider)`, `resolveModelInfo(provider, model)`: the catalog; `agentDefaultModel.currentSelection()`: the configured default.
- `sessionPersistence.open(id, "read")`: the saved header and log without taking the session over; `sessionPersistence.stat(id)`: the session metadata and, from `0.2.2-alpha.2` once materialized on disk, `location.path` (`0.2.1-rc.5` omits `location`; live-verified on `0.2.2-rc.5`).
- `skills.snapshot({cwd})`: global invocation-neutral catalog and completeness flag, without an agent scope.
- Events: `session/event` (the durable log), `agent/assistant-stream` (transient chunks), `agent/status`, `agent/error`, `subagent/start`, `subagent/end`.

A package outside a profile cannot import `@deepseek-ai/*`
([evidence](../../experiments/dsh-plugin/README.md)), so the bridge
(`packages/oar/src/runtimes/dsh/bridge.ts`) uses only these services and Node
built-ins. It is a string written to a private 0700 directory per open, so
bundled and single-file hosts work without a packaging asset. The internal
transport is not a public protocol: a first `ready` frame with the service
inventory, or `startup-error` when the loader barrier fails (never an empty
inventory); `response` frames for commands; `native` frames carrying the payload
unchanged with routing fields beside it; `protocol-error` for a line that is no
command.

## Version policy

Floor, not an exact list: `dshRuntime.minVersion` is `0.2.1-rc.5`, compared by
semver prerelease ordering. Below it, or with an unreadable version,
`installation` answers `unsupported` naming the version and `session()` rejects
`RuntimeFailureError` (`invalid_request`). Above it, the startup and per-agent
method inventory decide: a missing method removes or refuses its control with the
reason (below), and records keep the native frames. Method presence does not prove
semantics, so the table above states what was actually run. Reopen the floor if a
release changes semantics silently.

A concrete semantic difference: from 0.2.2-alpha.2 a resumed session keeps its
recorded selection over `agentOptions`, so the bridge calls `agent.model.select`
when the host asks for another model or effort on resume. On 0.2.1-rc.5
`agentOptions` applies directly. The vendor tests pin that the requested route
reaches the provider on both. Where the runtime reports its selection at open and
it differs from the request, the open is refused rather than run.

## OAR mapping

| OAR | Native | Notes |
|---|---|---|
| open | `agents.create` | `Session.id` is the native id, supplied by OAR. Omitted model: `agentDefaultModel.currentSelection()`. Explicit model or effort: `llm.resolveCallConfig` first, so a route that cannot run is refused at open, and without that method the request is refused rather than run unchecked. |
| resume | `sessionPersistence.open(id, "read")`, then `agents.resume` | Saved header compared with `options.cwd` using the [shared directory check](resume-cwd.md); another directory is `ResumeCwdError` (`option: "cwd"`, `reason: "other_cwd"`, observed `savedCwd`) before the session is taken over. A header without a string cwd retains `UnsupportedOptionError("resume")`. Omitted model keeps the saved route from the last `request/header`. Missing: `SessionNotFoundError`. |
| prompt | `agent.followup` when `status` is idle | Rejected `busy` otherwise. The native claim starts the turn; accepted means delivered. |
| steer | `agent.steer` | Rejected `no_active_turn` when idle. Native `next-step` inbox; the input joins at the next step boundary, including when the model had just stopped. |
| queue | `agent.followup` | Native `next-turn` inbox. While idle it starts a turn at once. |
| withdraw | `inbox.remove(id)` | Only an input in `nextTurn`: a steer may already be in the next request. `not_queued` when native says it is gone. |
| abort | `agent.cancel({kind: "user"}, {keepInbox: false})` | Accepted is delivery; the outcome is the native `turn/end`. Pending inbox entries are discarded natively and reported as `input_dropped`. `keepInbox: true` would leave them stranded on an idle agent. A 10-second fallback kills the process if no turn end follows. |
| dispose | `handle.dispose()`, `persistence.flush()`, stdin close | Native turn end `aborted` with `{kind: "disposed"}`; pending inbox entries are discarded natively. The process owner bounds shutdown and removes survivors; the `exited` response answers the request. |
| nativeSessionFile | `sessionPersistence.stat(id)` (`location.path`) | Available from `0.2.2-alpha.2` (`0.2.1-rc.5` omits `location` on `stat(id)`, so `sessionCapabilities` declares `false` and the session member is absent below `0.2.2-alpha.2`). Queries `stat(id)` on each live call so selected-generation changes are picked up rather than cached; on an explicit call when `stat(id)` has not materialized yet while `session.seq > 0` (DSH's 200 ms live-write batch), drains the session via `sessions.flush(session)` before re-reading `stat(id)` without flushing a 0-event session. Returns the native absolute path once a regular file exists on disk (typically `session.v4.jsonl.zstd`), `null` before materialization, and remains readable after disposal from the last observed path. |

`inject` has no OAR control and is not exposed.

Inputs carry their `inputId` as the native message id, which the durable log
returns: `user/message` gives `user_message` with `evidence: "turn_item"`, and a
`next-turn` claim gives `turn_active { inputId }`. A turn native started with nothing waiting gives
`turn_active` with no id. `input_queued` is emitted only for a prompt held behind
input a crashed process left waiting; otherwise a claim follows at once, and a
queued input's withdrawal is not a native drop, which the status fold's pending slot
could not tell apart.

A missing native method: `prompt` and `queue` without `followup`, and `abort`
without `cancel`, are rejected `unsupported` with the reason. `steer` without
`agent.steer` and `withdraw` without `inbox.remove` are absent members, as the
contract asks, with `dsh/opened` keeping the inventory that says why. `create`
missing rejects the open (`RuntimeFailureError`); `resume` or a saved-session
read missing rejects a resume (`UnsupportedOptionError("resume")`); a model or
effort without `llm.resolveCallConfig` rejects (`UnsupportedOptionError("model")`, `("effort")`).

### Records

The projection (`projection.ts`) is a pure fold, replay-tested against the
captured probe frames of both versions. One native payload is one frame, its
`native` unchanged:

| Frame type | Events |
|---|---|
| `session/event:<type>` | durable log; see below; an unknown type stays a frame with no events |
| `agent/assistant-stream` | `text_delta`, `reasoning`, `tool_call_input_delta` from transient chunks, with the native `attemptId` as `messageId`; a call's argument chunks arrive before its durable `tool/call`, and the session view names that call's part when the start arrives |
| `agent/status` | none |
| `agent/error` | none; the native error object is structured, cause chain included (the probe kept only a string) |
| `subagent/start`, `subagent/end` | `task_started`, `task_ended` keyed by the native `runId`, on the root; `completed`, `aborted` is `stopped`, any other reason is `failed` |
| `session/event:job/registered`, `session/event:job/settled` | `task_started`, `task_ended` keyed by native `jobId`, on the owning session; `bash` and `pwsh` are `shell`, other producer kinds are `other` with `nativeType` retained |
| `dsh/ready`, `dsh/opened`, `dsh/stdout`, `dsh/protocol-error`, `dsh/dispose-failed` | none, except `dsh/opened` reporting a selection on versions that read one |

Durable events read: `turn/start`, `turn/end` (`turn_ended`), `agent/inbox/spliced`,
`user/message` (only `source.kind: "user"`), `tool/call` (`tool_call_started`),
`tool/result` (`tool_call_ended` with `isError` as `result`), `request/header`
(`model` as `provider/model`, `effort`, and changed `tools`), `request/context` (window),
`assistant/message` and `assistant/attempt` (usage), `subagent/catalog`
(`session_linked`), `compaction/start` and `compaction/end`. `assistant/message`
adds no second text. On 0.2.1-rc.5 and 0.2.2-rc.5, automatic compaction emitted both boundaries
with a turn number. A manual compaction on an idle session carried the initiating
command id instead. Its native return and durable boundaries agreed on the
compaction id. [Native controls](../../experiments/dsh-option-boundaries/probe-compaction-images.ts).

`stopTask(jobId)` stops a shell job this session explicitly started with `run_in_background: true`. DSH checks the
owner on `jobs.get`, `kill` and `wait`; OAR confirms the `killed` result.
The separate subagent run id has no corresponding stop operation.

Job events carry their native `toolCall.callId` and label. Settlement maps
`completed` and `failed` directly, and `killed` to `stopped`; unknown results
remain raw. The native event does not identify background execution, so the
projection leaves `background` absent and also reports foreground jobs. Copied
history whose `owner` differs from the containing session stays raw. Settlement
is a native registry fact, not proof that every OS descendant exited: `cause`
and `producerReported` remain in the original frame.

`Session.model()` and `effort()` are folds: null until a request header says them
on 0.2.1-rc.5 (no `agent.model`), reported at open from 0.2.2-alpha.2.
When that open-time route contradicts an explicit model request, OAR throws
[`ModelConfirmationError`](../spec/runtime-matrix.md#model-confirmation-failures)
with the original `requested` selector and reported `provider/model` (or
`null` for an incomplete route). This check does not enumerate a catalog, so
`catalogSelectorIds` is absent. A missing model-selection channel still uses
`UnsupportedOptionError("model", ...)`.

Tokens are native. `inputTokens` excludes the cache counts DSH reports beside it,
so `input` adds them (60 fresh plus 40 cached is 100). A failed attempt's usage
chunk counts when nonzero. `reasoning` copies `reasoningTokens` where reported;
the provider route tested does not pass it on. Context uses the committed call's
`totalTokens` over the last `request/context` window. On resume, DSH can go
many turns without repeating that event. OAR reads the saved session's
`requestContext()` during resume and uses its window for the next usage
report. A new `request/context` replaces that window, including when it omits
the size. An explicit switch to another model waits for that model's own
window. Resuming adds no historical tokens to the new handle's usage.
Auxiliary search calls made by `@deepseek-ai/dsh-web-search-deepseek` record
only the outbound `web/deepseek-search-llm-request` log-only event before
dispatch and emit no usage event, so `Session.usage()` cannot count them.
[Interrupted-turn controls](../../experiments/dsh-plugin/resumed-context.md).

Turn ends: `completed`; `aborted`; `error` by native code (below);
`max-tokens` is `failed` `limit_reached`; `blocked` and any later kind are `failed`
`unknown`, naming it; `interrupted` is `failed` `runtime_exited`.

Failure codes: `AUTH`, `INVALID_CREDENTIAL` `auth`; `QUOTA`, `ACCOUNT_QUOTA`
`quota`; `RATE_LIMIT` `rate_limited`; `CONTEXT_WINDOW_EXCEEDED` `input_too_large`;
`UNKNOWN_MODEL`, `NO_ADAPTER` `model_unavailable`; `INVALID_REQUEST`,
`UNSUPPORTED_REASONING_EFFORT` `invalid_request`; `SERVER` `provider`; otherwise a
reported `status`; otherwise `unknown`. Observed against a scripted provider:
401 `AUTH`, 429 `RATE_LIMIT`, 500 `SERVER`, 400 `INVALID_REQUEST`, `UNKNOWN_MODEL`,
`NO_ADAPTER`, `UNSUPPORTED_REASONING_EFFORT`. A 402 arrives as `PI_AI_ERROR` with
the status only in prose, so it stays `unknown`. The rest are constants in the
0.2.1-rc.5 source, not seen on a wire. DSH retries 429 and 5xx itself (six attempts
over about 15 seconds), each recorded as `assistant/attempt`; it does not announce
a retry, so no `retry` event is read.

### Children

The child's version 3 `subagent/descriptor` can report `agentProvider`,
`agentModel` and `agentReasoningEffort` immediately. A measured child
reported `deepseek-official/deepseek-flash` and `high` at sequence 0.
Its `request/header` at sequence 12 confirmed both. OAR emits changes to
model and effort independently under that child session ID. The descriptor's
`provider: "spawn"` describes its origin. The parent catalog supplies the
relationship and carries no model.

`capabilities.attribution` is `nested`. Child session frames carry the child's own
`sessionId`; the parent's durable `subagent/catalog` names the child and is the
only lineage edge (`session_linked`, `via: "tool_call"`), which `graph()` holds.
`subagent/start` alone names no parent, so its task event sits on the root with
`childSessionId` set. The native `subagent` tool returns at once and the child runs
in the background. In the verified case where the parent's turn ends before
the child completes, DSH starts another parent turn with a `subagent-settled`
input under a native id. A host prompt during that turn is `busy`, as with any
spontaneous turn. A child settling while the parent is still busy can instead
join that existing turn: the `interrupt_agent` control in the
[settlement probes](../../experiments/dsh-settlement-notifications/README.md#subagents-have-different-ordering)
inserted its notice into `next-step`, and the original parent turn consumed it.
`usage().withChildren` sums the child's own records.

### Root completion and background work

`turn_ended`, `awaitTurnEnd` and an idle root status describe the root turn.
They do not say that its children or shell jobs have finished. At that boundary,
`tasksOf(session.records(), session.id).value` includes their reported states;
`pending`, `running` and `paused` rows still represent unfinished work. Keep the
session and its tool-routing context available while those tasks run.

Under DSH's default `tool-jobs` `completionDelivery: "wakeup"`, an uncollected
shell result can start another root turn, just as `subagent-settled` can. That
turn can call tools. Do not dispose at `task_ended`: it can precede the wake.
For these wake-enabled flows, wait for the ensuing root turn to end and inspect
the task list again; the follow-up may itself launch more work. This is not a
universal session-complete signal.

The [settlement probes](../../experiments/dsh-settlement-notifications/README.md)
on DSH 0.2.1-rc.5 and 0.2.2-rc.1, Linux with local providers, distinguish these
native outcomes:

- A successful model `job_kill`, or completion collected by a waiting
  `job_output(wait: true)`, suppresses the completion notice. The job settlement
  is still recorded, but there is no separate "no notification" record. An
  earlier read that returned a running job is not this case.
- `completionDelivery: "quiet"` and an exhausted `maxConsecutiveWakes` budget
  still persist a notice in the `next-step` inbox. In the probes the agent stayed
  idle with that notice pending until a later host input consumed it.
- The job's `job/settled` record precedes notice insertion. An empty inbox at
  that record does not yet describe its notification decision. For the tested
  subagent completions, notification insertion precedes `subagent/end`; the
  notice may already have been claimed by then. The jobs plugin's `quiet`
  setting does not govern subagents.

A host can reconstruct currently queued notifications by applying native
`agent/inbox/spliced` records in order to the `next-turn` and `next-step` lists:
splice at `start`, remove `removedCount`, and insert `inserted`. OAR retains
these events in `session/event:agent/inbox/spliced` frames, with the original
event in `body.native`. Notice sources include `tool-jobs` and
`subagent-settled`; claiming or cancellation removes them. An empty inbox does
not mean that no notification or turn can arrive later. Neither the inbox
target nor `task_ended` is a durable wake decision for each settlement. OAR
does not infer that missing fact or rely on undocumented `turn/start.cause`.

A spontaneous turn can have a native `inputId` with no corresponding host
request. Its durable `user/message` records the source, such as `tool-jobs` or
`subagent-settled`; that notification is not projected as a host `user_message`.
Attribute tool calls by their session and native turn, not by assuming every
turn has a new host prompt or every spontaneous turn lacks an input id.

[Background-work probes](../../experiments/dsh-background-work/README.md) held
child and shell completion until after the root turn (DSH 0.2.1-rc.5 and
0.2.2-rc.1, Linux, local providers); job events cover the shell side. The shell
regression also passed on Linux, macOS and Windows in CI with 0.2.1-rc.5. The
report links those results; its manual Claude/Codex comparisons are Linux only.

## Session options

Supported: `cwd`, `resume`, `env`, `model` as `provider/model` (a bare name is
refused at open: it has no route), `effort` as `reasoningEffort`, `maxTokens`
([output token limit](#output-token-limit)), `additionalDirectories` (Linux and
macOS on `>= 0.2.2-rc.3`), and per-session
stdio or streamable HTTP `mcpServers` ([MCP details](#session-mcp-servers)), `name`,
`disallowedTools` ([native title and tool boundaries](#session-name-and-tool-denial)),
`systemPrompt` and `appendSystemPrompt` ([prompt boundaries](#system-prompts)),
`goals: true` ([native goals](#native-goals)), and `sessionLogUpload: "off"`
([session-log upload](#session-log-upload)).

`DSH_PERMISSION_MODE` is `danger-full-access` unless the host names its own for this
session in `SessionOptions.env`: nobody sits at an approval prompt, and native reports
`approval/policy: never` so an action needing approval is rejected. Verified that
tools run and the native `permission/preset` frame is recorded.

Refused with `UnsupportedOptionError` until an effective native mapping is verified:
`fork`, `launchArgs`, `serviceTier`, `outputSchema`,
`userConfiguration: "exclude"`, `endTurnProcessesOnAbort: true`, and the remaining options in `Runtime.refusedSessionOptions`
([`options.ts`](../../packages/oar/src/runtimes/dsh/options.ts)). The opened session reports image support when its selected model advertises
image input and DSH mounts a matching attachment store. Images are saved as
native attachments. A scripted vision model received the original PNG bytes,
including with an empty text input. `queue.durable` is false: native dispose clears the inbox
(measured). After a SIGKILL,
one probe on 0.2.1-rc.5 found the queued input still in the log: it does not run at
resume, `dsh/opened` reports it as `pending`, and it runs at the next wake, ahead of
the prompt that woke it. Flush timing has not been established, so OAR promises
nothing here. Login, auth status and account usage are absent. Manual compaction requires an idle session and the native `compactNow` service.
An empty history yields `not_compacted`. DSH exposes an
[independent skill catalog](#independent-skill-catalog). Its `commands()`,
`mcpServers()` and `tools()` inventories return `unsupported`.

## Native goals

With `goals: true`, the bridge verifies the native goal service before opening
and exposes `Session.goal`. Set, read and clear use native controls; durable
`goal/change` events and explicit read observations become `goal_changed` at
their original stream positions. Omitted or false exposes no controls and
changes no native feature configuration. Resume needs the opt-in again.

Set supports objective and the native `active`, `paused`, `complete` statuses.
DSH requires a reason for `blocked`, which the shared setter does not carry,
so that request is refused. Native blocked state is still observed. DSH's
budget is measured in rounds; `tokenBudget` is rejected before mutation and
snapshots omit token budgets/counters. Native timestamps are converted from
milliseconds to seconds; raw frames retain round and activation fields.

DSH's goal-round-driver cancels a running goal turn when the host pauses it.
OAR records the native ending as `aborted`. Clearing does not interrupt the
current turn. Paused goals survive a process restart; an explicit active set
rearms native continuation. The runtime owns continuation and completion.
The [shared contract](../spec/goals.md) makes the pause difference visible to
hosts without requiring a runtime-specific assumption.

The [remaining-option probes](../../experiments/dsh-option-boundaries/remaining.md)
cover DSH 0.2.1-rc.5 and 0.2.2-rc.1 on Linux with synthetic providers. They also
explain the following boundaries:

- Extra writable roots work in 0.2.2-rc.1's native sandbox policy, but the
  minimum version ignores them. A roots-only overlay replaces the whole
  policy config and resets its mode. From 0.2.2-rc.3 on Linux and macOS,
  OAR registers each requested directory on the live session at open or resume.
  The original workspace root, configured roots and read-only mode survive.
  Peers receive no grant. Windows lacks the matching shell guarantee.
  [File and shell controls](../../experiments/dsh-option-boundaries/probe-session-roots.ts).
- Default-config dumping omits user provider routes and cannot be combined
  with `--patch`. It is not a verified configuration-exclusion launch that
  preserves providers, login and history.
- Native cancellation leaves background jobs alive. Killing a selected
  Linux job preserves another session's job and an earlier turn's job,
  and the session accepts further input. This does not establish complete
  process cleanup for a turn across platforms, so
  `endTurnProcessesOnAbort: true` stays refused.

Revisit configuration exclusion when a host needs to preserve its selected
providers, login and history while suppressing user configuration. Revisit
abort cleanup when a host needs verified ownership of every process started
by the aborted turn on its target platforms.

## Launcher arguments

`launchArgs` remains refused before a process starts. Native `--patch` can
append an overlay successfully, but a later overlay can also disable OAR's
bridge or re-enable the ACP transport. Arbitrary overlays need a verified
check of the effective composition, including native dynamic configuration;
OAR does not have that check. Both argument styles for a second `--profile`
are rejected natively, and config-dump flags exit instead of starting the
bridge. The ACP profile has no application options; `--plugin-dir` is unknown,
not a way to change plugin resolution.

[Successful and conflicting native controls](../../experiments/dsh-option-boundaries/README.md)
cover both supported DSH versions. These probe-only launches bypass the public
refusal. Reopen support when a host needs a concrete overlay, then verify that
specific composition and its protocol boundary. There is no general overlay
validation project until that use case exists.

## Final-output schema boundary

`outputSchema` remains refused. In DSH 0.2.1-rc.5 and 0.2.2-rc.1, passing it
directly in root `agentOptions` did not install structured output: the provider
received neither a response format nor a `structured_output` tool, and a
plain-text response completed normally. A positive control using native
`subagents.startActivation` with `outputSchema` did install that tool and
returned a structured result. The child API is not a verified root-session
output channel. This finding does not rule out another native integration;
it establishes why simply forwarding this field would silently ignore it.
See [selected native evidence](../../experiments/dsh-option-boundaries/selected.json).

## Session name and tool denial

`name` uses native `sessionTitle.rename` after the opening checks succeed and
before the host receives its Session. A resumed session with any native title
keeps it, including an automatically generated title; an unnamed one gets the
supplied name. DSH normalizes the accepted title and records `session/title`
with source `user`. OAR refuses blank names and NUL characters before launch.
A refused opening does not rename the session. An unrelated plugin may start
native work during creation; naming precedes the host's first prompt, not
those autonomous hooks.

`disallowedTools` calls native `agent.scope.ctx.tools.restrict({ deny })` in
setup. Denied tools disappear from model declarations and a forged call is
rejected by the native tool lookup. OAR checks after creation hooks that the
requested tools remain unavailable before queued input can run. On 0.2.2-rc.5,
unknown, scope-only or reserved transport names are refused with
`UnsupportedOptionError`. Use native global tool names such as `bash` or
`pwsh`. A creation hook that shadows a denied tool also causes refusal.
On 0.3.0-rc.2 through 0.3.0-rc.4, denying an unknown name allowed the session to open.
A scripted call to that name failed with an unknown tool error. A denied
`bash` remained unavailable on all four versions.
Supply the list again on resume. Omission or an empty list adds no OAR
restriction. Native children have separate scopes; this is tool selection,
not an OS sandbox or an inherited security boundary.

[Native controls and review evidence](../../experiments/dsh-name-tools/README.md)
cover both supported release lines on Linux, first host turns, resume,
forged calls, opening failures and two agents in one process. Windows native
execution is not part of this observation.

Separately, each native `request/header` carries `header.tools` entries with
`name`; the projection extracts those names and emits a `tools` event when a
well-formed list differs from that session's previous report. `Session.tools()`
folds the latest root-session report; malformed lists leave the previous
report and child sessions' reports do not change the root's list.

## System prompts

**Hosts that replace system prompts on resume should avoid DSH 0.3.0-rc.2 through 0.3.0-rc.4.**
In [Linux loopback tests](../../experiments/runtime-version-checks/2026-12-14.md#dsh-resume-roles),
0.2.2-rc.5 sent the replacement as the system message. With
[0.3.0-rc.2 and 0.3.0-rc.3](../../experiments/runtime-version-checks/2026-12-16.md#dsh-resume-roles)
and [0.3.0-rc.4](../../experiments/runtime-version-checks/2026-12-18.md#dsh-resume),
the provider received the old system message and the new text in a user
message. All four versions recorded the new marker in a native `system/message`
event. Check the outgoing message roles when verifying resume behavior.

The bridge registers a literal section in the agent's own native scope, inside
DSH's setup barrier before creation hooks can start a turn. `systemPrompt` is a
complete section replacing the native system text. `appendSystemPrompt` alone
adds a section immediately after the deployment persona suffix. When both are
supplied, the complete section contains the replacement, two newlines, and the
append text: DSH otherwise discards ordinary sections beside a complete one.
`{{...}}` remains literal. Tool declarations and the separate user-role runtime
context (cwd, sandbox and approval policy) are not replaced.

The bridge confirms the native assembled sections after existing creation
listeners, while publication still holds queued input, to check that the literal
contribution survives. A native complete prompt that conflicts with replacement
or suppresses an append is refused at open with `UnsupportedOptionError`, before
a provider request. It is not silently combined with a competing complete prompt.

On 0.2.1-rc.5 and 0.2.2-rc.1, supplied text takes effect on the first
request after ordinary resume. Omitting both options restores the native
default prompt. The scoped registration
is rebuilt on every open, not recovered from the saved prompt event. Hosts must
supply their intended options on each resume. Native sibling agents in the same
process keep independent prompts. A native `subagent` starts with its own default
prompt and does not inherit the parent's OAR section.

These are Linux observations on DSH 0.2.1-rc.5 and 0.2.2-rc.1 against local
providers, checked against native durable `system/message` events and outgoing
provider messages. Compaction and other platforms have not been measured for
these options. `resumedSessionOptions` declares both prompt options as
`provided: "immediate"`, `omitted: "default"`. See the
[reproduction and review evidence](../../experiments/dsh-system-prompt/README.md).

## Models

`Runtime.minVersion` exposes the existing `0.2.1-rc.5` floor. Installation
and direct model listing both retain `unsupported.code: "version_unsupported"`
with `requiredVersion` and an optional `installedVersion`. The model reader
checks a versionless executable before starting the bridge; it does not rely
on an earlier installation probe. This does not replace native method checks
or add authentication, usage or inventory queries.

`listModels` starts a short-lived process the way a session does and reads the native
catalog: `id` is the `provider/model` selector, with display names, `effortLevels`
and `defaultEffort` from `resolveModelInfo`, and `default` from
`agentDefaultModel`. A provider that fails to list is left out; if none listed
anything and one failed, the answer is `unsupported` with the native reasons. A
missing method answers `unsupported`, and an executable below the floor does too, read
from the executable when the installation names no version. Measured on DSH
`0.2.1-rc.5` and `0.2.2-rc.5` in an isolated home with no DeepSeek credentials,
native `models` lists both `deepseek-official` and `deepseek-account` with zero
models and no failure while still naming `default: deepseek-official/deepseek-flash`;
with `DEEPSEEK_API_KEY` set (no network call), `deepseek-official` lists its
models (`deepseek-flash` default, `deepseek-v4-pro` on `0.2.2-rc.5`) with their
reasoning efforts. When no provider lists any model and the provider DSH names as
its `default` is present with zero models and no failure, OAR answers
`unauthenticated` naming that default provider rather than `ok` with an empty list.

## Standalone dictation

DSH 0.3.0-rc.2 on Linux x64 ships a speech controller and recognizers in its
experimental voice input bundle. OAR mounts them for each explicit dictation
operation in a private process. It leaves the user profile and running coding
sessions alone. Earlier versions return `unsupported`. Select a source before
recording. The host supplies a canonical mono 16 kHz PCM16 WAV file and decides
whether to edit, discard or deliver the draft.

```ts
import type { Runtime, AvailableInstallation } from "@botiverse/oar";

async function localDraft(runtime: Runtime, installation: AvailableInstallation,
  cwd: string, record: (limitSeconds: number) => Promise<Uint8Array>, signal: AbortSignal) {
  const speech = runtime.dictation;
  if (!speech) return;
  const catalog = await speech.sources(installation, { cwd, signal });
  if (catalog.kind !== "ok") return catalog;
  const source = catalog.sources.find(s => s.location === "host-local" && s.state === "ready");
  if (!source) return;
  const wav = await record(catalog.maxDurationSeconds);
  return speech.transcribe(installation, { cwd, source, wav, signal });
}
```

SenseVoice needs model files prepared in DSH. OAR never requests their
download. DeepSeek cloud ASR can send audio off the machine and incur usage.
Its readiness reflects native credential checks, without verifying quota.
The selected source and location must still match at transcription time.
A provider failure cannot trigger a retry with a different recognizer.
Cancellation stops the private process. It cannot recall submitted audio.
The CLI prints the result as JSON, including the draft on success.

Offline checks on 0.3.0-rc.2 returned Mandarin, Cantonese and English drafts
with local weights. An empty home reported `needs_preparation` locally and
`sign_in_required` for cloud recognition. Paid transcription was not tested.

## Installation and configuration

`installation` uses `OAR_DSH_BIN` alone when non-empty; otherwise it checks `dsh` on PATH, falling back off `PATH` to the DeepSeek Harness Desktop bundled launcher on macOS (`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh` and `~/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`) and Windows (`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`), OAR's managed user-space npm launcher (`oarManagedNpmCandidate("dsh", env)` under `<oarData>/npm`), and `npm prefix -g`. `installPlan` and
`install` run `npm install -g @deepseek-ai/dsh`, checking `node` on PATH against `^24.22.3 || >=26.13.1` and planning OAR's multi-stage user-space Node.js 24 LTS bootstrap (`<oarData>/toolchains/node`) and managed `<oarData>/npm/packages` installation when `npm` or a compatible `node` is missing or the default unconfigured global npm prefix is unwritable ([runtime install](../spec/install.md)). DSH's
default route is `deepseek-official`, with an API key (see the real-provider run
above). Any other route goes in the user's own patch, for example
`$DSH_HOME/cordis.patch.yml` with `llm-pi-ai` providers and `agent-default-model`,
which is what the test fixture does.

OAR writes nothing to user configuration: its overlay is an invocation `--patch` in
a private directory. DSH itself writes under `DSH_HOME` (default `~/.dsh`): cold
start creates `profiles/acp/{package.json,pnpm-workspace.yaml,cordis.yml,cordis.patch.yml}`,
and sessions write `sessions/<cwd key>/<id>/` logs and locks and
`storages/session_projcache/`. Telemetry and session-log settings stay the user's by default; see
[session-log upload](#session-log-upload) for the default upload path, user
off switch, and OAR's `sessionLogUpload: "off"` host option. The test home
turns them off with `DSH_TELEMETRY_DISABLED` and disabled plugin rows.
DSH 0.2.1-rc.5 and 0.2.2-rc.5 write the first `profiles/acp/package.json`
in place. On 0.2.2-rc.5, two native loaders starting together failed to parse
the manifest in 3 of 100 fresh shared profiles. All 100 pairs with separate
profiles loaded successfully.

DSH 0.2.2-rc.5 also rewrote `profiles/acp/cordis.yml` in place on all four
sequential starts measured, including warm starts. Its inode stayed the same
and its modification time changed each time. The manifest retained both its
inode and timestamp after the first start. In a separate Linux control,
all 112 concurrent opens succeeded across fresh and warm profiles in one or
two OAR processes. A reader sampling the same warm inode during 16 more
opens saw 1,955 empty reads. A native 0.2.1-rc.5 session failed to parse this
file while another session was starting on the same warm profile.
[CI failure](https://github.com/botiverse/oar/actions/runs/44888513603/job/136799023287)

OAR takes an OS-backed write lock on `profiles/acp/.oar-startup.sqlite`
before launching DSH. New sessions, resumes and inventory queries release the
lock when Cordis loads the bridge module from the parsed profile. Plugin
readiness and session opening continue in parallel with the next start.
On Linux with 0.2.2-rc.5, four simultaneous warm opens finished at 3.0,
5.1, 6.9 and 8.8 s. For twenty, the lock serialized about 2.4 s per start:
the first was ready at 3.3 s, the tenth at 23.0 s and the last at 49.7 s.
These are measurements on one machine. A queued session open waits for the
starts ahead of it. The caller can dispose the session only after open
returns and cannot cancel a queued open. The 60 s bridge readiness timeout
starts after lock acquisition and process launch. Model and skill queries
count the queue wait toward their caller's deadline.
Different profiles start independently, and open sessions run concurrently.
The lock file can remain after exit. The OS releases the lock if the OAR
process dies during startup. DSH processes launched outside OAR do not take
this lock and can still overlap a profile rewrite.
DSH also creates `dsh-spill-*` and `dsh-subprocess-*` directories in the system
temporary directory and leaves them there empty; with one process per session they
accumulate. They are DSH's own, so OAR does not remove them.

### Session-log upload

DSH ships `@deepseek-ai/dsh-session-log-deepseek` (`id: "session-log-deepseek"`,
present in `0.2.1-rc.5` and `0.2.2-rc.5`) enabled by default (`enabled: true`,
up to 8 MiB per request). On official DeepSeek routes (`dsh-llm-deepseek`, such
as `deepseek-official` and `deepseek-account`), each request attaches pending
canonical session events as the top-level `dsh_session_log` body field and
appends a durable `session-log-deepseek/delivery-accepted` watermark after HTTP
2xx. Verified on real DSH `0.2.2-rc.5` against a loopback DeepSeek Messages
server:

- Default launches on `deepseek-official` send `dsh_session_log` on root turns,
  native `subagent` child turns, and resumed turns, and record
  `session-log-deepseek/delivery-accepted`.
- `DSH_TELEMETRY_DISABLED=1` does **not** stop `dsh_session_log`; it only
  disables OTel feedback telemetry (`session-telemetry-otel`).
- Non-DeepSeek (`llm-pi-ai`) routes do not send `dsh_session_log` even when
  `session-log-deepseek` is enabled, because only `dsh-llm-deepseek` consumes
  `deepseekLlmApiExtensions`.
- **User off switch:** add `{"id": "session-log-deepseek", "config": {"enabled": false}}`
  to `$DSH_HOME/cordis.patch.yml` (verified to remove `dsh_session_log` and
  `session-log-deepseek/delivery-accepted`).
- **Host off switch (`SessionOptions.sessionLogUpload: "off"`):** OAR keeps the
  user's and DSH's settings untouched when omitted. When given on DSH
  `>= 0.2.1-rc.5`, OAR appends `{"id": "session-log-deepseek", "name": "@deepseek-ai/dsh-session-log-deepseek", "config": {"enabled": false}}`
  to its private invocation `--patch` (editing no user file, overriding a home
  `enabled: true`, and coexisting with a home `disabled: true`). After
  `loader.await()`, the bridge verifies fail-closed that `loader.entries()`
  reports `session-log-deepseek` with `@deepseek-ai/dsh-session-log-deepseek`
  either `disabled: true` or active (`FiberState.ACTIVE = 2`) with
  `config.enabled === false`; otherwise open rejects with
  `UnsupportedOptionError("sessionLogUpload", ...)` before any agent is created
  or provider request is sent. Verified on `0.2.2-rc.5` to remove
  `dsh_session_log` and `session-log-deepseek/delivery-accepted` across root
  turns, native `subagent` child turns, and resumed sessions (supply
  `sessionLogUpload: "off"` again on resume).
- **Separate plugin inventory field:** official DeepSeek requests also carry a
  separate top-level `dsh_plugin_packages` field from
  `@deepseek-ai/dsh-plugin-package-inventory-deepseek`
  (`id: "plugin-package-inventory-deepseek"`). `SessionOptions.sessionLogUpload: "off"`
  does not disable `dsh_plugin_packages`.

### Output token limit

`SessionOptions.maxTokens` (DSH `>= 0.2.1-rc.5`) forwards the requested positive
safe integer in `agentOptions.maxTokens` on `agents.create` and `agents.resume`.
During `setup`, before `agent/created` or any provider request runs, the bridge
verifies fail-closed that `agent.options.maxTokens` equals the requested limit;
otherwise open rejects with `UnsupportedOptionError("maxTokens", ...)`.

The limit applies to the root session's conversation-model requests across turns
and tool steps; native `subagent` children use their own options. Supply
`maxTokens` again on resume: providing a new value takes effect immediately on
the first resumed request, and omitting it restores the adapter and model
default, both before and after manual compaction
(`resumedSessionOptions.maxTokens`: `provided: "immediate"`,
`omitted: "default"`). A response that terminates with `stop_reason: "max_tokens"`
maps to `turn_ended` with `{ kind: "failed", failure: "limit_reached" }`.

### Credentials

`dshRuntime.credentials` declares the shape, in DSH's own precedence: its
store `$DSH_HOME/.credentials.yaml` (default `~/.dsh`), then the launch
environment (`DEEPSEEK_API_KEY` for the default route), then `.env` in the
session's directory, then `$DSH_HOME/.env`. OAR starts DSH in the session's
directory, so a project's `.env` can supply a key the host never passed. The
`acp` profile OAR starts builds on `dsh-base`, which loads the store, so a
key saved through DSH's settings applies to OAR sessions too. On 0.2.2-rc.1
a session with a valid key in the environment and a different key in the
store failed with `failure: "auth"`; without the store file the same
environment key completed the turn (2026-11-19, real DeepSeek route). On
POSIX, DSH refuses to load a store that other users can read (mode 600); the
check is skipped on Windows. Pointing `DSH_HOME` elsewhere moves the store
and the home `.env` together with sessions and profiles. OAR never reads or
writes any of these files.

## Testing

`OAR_DSH_BIN=<dsh> OAR_TEST=dsh-aimock pnpm sea-trial` and
`OAR_TEST=dsh-aimock pnpm vitest run sea-trial/vendor/dsh`. Home:
[`sea-trial/harness/dsh-aimock.ts`](../../sea-trial/harness/dsh-aimock.ts): fresh
HOME and DSH_HOME, a synthetic key, a loopback route. The durable-equality test
reads the native `session.v4.jsonl.zstd` directly, every Zstandard frame of it (Node
24.19's one-shot decoder returns only the first, 24.22's all), and compares it with
the forwarded frames. The missing-method test inserts a plugin that strips methods from
real agents. Stand-in faults: `tests/dsh/`, with `tests/fixtures/fake-dsh.mjs`
running the real bridge text over fake services.

A first request on Windows carries a third user message, a `skill-catalog` system
reminder offering the bundled `diagnose-windows-sandbox-acl` skill (seen in the CI
trace), after the input and the runtime context; the fixture's `lastInput` skips
it. DSH's shell tool there is `pwsh`, not `bash`.

## Session MCP servers

OAR sends each session's MCP configurations over the bridge's stdin before
opening the native agent. Stdio servers receive `command`, literal `args`,
the session working directory and the entry's `env`. Streamable HTTP servers
receive `url` and `headers`, including the bearer header used by
`serveMcpTools`. The launch patch contains only bridge and profile settings.

The bridge resolves the installed `@deepseek-ai/dsh-mcp-client` through the
native loader and mounts each instance in memory with `ctx.plugin()`. It
awaits each plugin fiber and requires native ACTIVE state (2) before opening
the session. A missing method, failed connection or inactive plugin refuses
the open. Each OAR session owns a separate DSH process. User-configured
servers remain available, and a namespace collision fails native activation.
Names must match DSH's `[A-Za-z0-9_-]{1,32}` constraint. A server named
`echo` providing an `echo` tool registers it as `mcp__echo__echo`.

Supply the entries again on resume. A resumed process without them has no
current tools from those entries, even though conversation history retains
previous tool results. Native disposal and OAR's process owner close the MCP
children. Failed startup also cleans up children that already started.

The [Linux audit](../../experiments/mcp-credential-admission/README.md#dsh-bridge-stdin)
covers stdio and HTTP credential delivery, ordinary shell isolation, native
logging, file and process samples on `0.2.1-rc.5` and `0.2.2-rc.5`. Use
the transport's credential fields for secrets. Command arguments are visible
to the operating system.

[Native probe and regressions](../../experiments/dsh-mcp/README.md) cover
loopback model calls, process identity/cwd/arguments, simultaneous sessions,
configured servers, resume with supplied/omitted entries, failure and disposal.

## Open risks

The flush timing of pending input before a crash and pipe backpressure with a
slow host are unverified. Only the test that kills the process from a tool
skips on Windows.

### Updating the CLI

DSH 0.2.1-rc.4's `--help` and published `lib/bin.js` command parser expose
profile boot and plugin management, with no CLI self-updater. A bare `update`
is parsed as a profile name. OAR leaves `checkUpdate` and `upgrade` absent;
use the documented npm installation method to manage the package. The
[isolated command inventory](../../experiments/old-cli-upgrade/README.md)
records the version and source checked.

## Independent skill catalog

`skills()` calls the native `skills.snapshot({cwd})` after the plugin loader
barrier in a short-lived process launched like a session. It creates no agent
and submits no prompt. The result is `discovered`, with `partial:!complete`;
provider failures preserve valid entries, while files the native loader rejects
remain absent. Native `invocation.userInvocable` is copied only when boolean.
Source, optional path and model invocation policy are projected
without bodies or diagnostics. Known user/project/bundled sources map to the
shared scope; provider labels do not establish plugin identity.

This is the global catalog of the selected ACP profile, not any existing
agent's preset or active skills. Native startup can create profile/storage
state and activate user plugins; their providers can access the network.
OAR preserves the caller's environment and native configuration. A missing
`snapshot` method is unsupported, and failed queries remain unavailable.
The reader bounds the query and waits for process cleanup on success, error
and timeout. Other independent inventories remain unsupported.

[Linux native comparison and reproduction](../../experiments/dsh-skills/README.md)
cover 0.2.1-rc.5, 0.2.2-rc.1 and 0.2.2-rc.3, including malformed files, native provider
failure, configuration preservation and a provider that never settles.
