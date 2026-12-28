# Grok runtime

Independent inventories (2026-09-16): `grok inspect --json` gives skills and
configured or compatibility MCP entries, with no ACP session; independent
tools queries are unsupported. On timeout the reader stops its owned process
tree (including a Windows npm launcher's children) and waits for the exit
([query contract](../spec/inventory.md), [native probe evidence](inventory.md)).

On Linux 1.0.77, `inspect` includes cached bundled skills with native
`source: {type: "bundled", path}`. OAR preserves that type as `source` and
the native path as `path`; string sources are also retained. A clean home can
return no skills before the bundled cache exists, and untrusted project
skills can be excluded by Grok. The discovered list is not a promise that a
running session loaded every entry.
[Bundled-skill observations and provenance regression](../../experiments/runtime-skills-2026-11-16/README.md#grok-cached-bundled-skills-were-present-provenance-was-lost).

Evidence baseline: native source
[`grok-build` `bc7f02e`](https://github.com/xai-org/grok-build/tree/bc7f02e)
(Grok 1.0.12); the [wire snapshot](../../tests/replay/fixtures/grok-acp-v1.vendor.json)
is Grok 1.0.5 (`5115b46bc9`, 2026-08-26), the binary the
[adapter experiment](../../experiments/acp-runtime.ts) ran on (2026-08-27).
Live observations come from **grok 1.0.25 (`f7e67d6988e2`)**, darwin arm64,
runtime default model, 2026-09-11, through
[`experiments/live-contract.ts grok`](../../experiments/live-contract.ts)
(scenarios cited as `live-contract/<id>`) and the raw
[`experiments/grok-wire-tap.ts`](../../experiments/grok-wire-tap.ts) below the
SDK ([experiments index](../../experiments/README.md)); facts from later
binaries name their version. Versions are evidence baselines, not a support
range; source-supported claims are not a live check of a newer binary. The
[spec](../spec/README.md) is not current OAR behavior. See the
[runtime index](README.md) for evidence and status conventions.

The last real-model check passed conversation, tool detail and resume on
**1.0.50** (Linux x64, `grok-4.7`,
[2026-10-09](../../experiments/runtime-version-checks/2026-10-09.md)): focused
validation, not a repeat of the full live battery. The
[accepted Grok pin](../../.github/runtime-versions.json) passed the shared
behavior and vendor suites on Linux, macOS and Windows in the
[December 13 candidate run](https://github.com/botiverse/oar/actions/runs/49077404797).
The [Linux prompt-options probe](../../experiments/grok-prompt-options.ts)
confirmed that 1.0.112 still ignores append-only changes on resume.

Earlier measurements used **1.0.70** for the
[October 24 scripted-provider suites and prompt-options probe](../../experiments/runtime-version-checks/2026-10-24.md#grok-1070)
and **1.0.77** for the Linux steer, login, failure-class, abort-cleanup and
[task-control](#native-task-control) observations in the
[November 15 inventory](../../experiments/runtime-version-checks/2026-11-15.md).

## Shared launch, ownership and cleanup

Grok product sharing is refused, including 1.0.70: `grokRuntime` always opens
an independent process under `auto`, and explicit `shared` rejects with
`UnsupportedOptionError`, option `placement`
([admission](../../packages/oar/src/runtimes/grok/sharing-admission.ts)).
Explicit `isolated` is unchanged.
[Native cwd controls](../../experiments/sharing/execution-environment-2026-10-31.md)
show stdio MCP servers starting in the shared process HOME rather than the
session directory. The user-configuration control also reproduces it with an
empty `SessionOptions.mcpServers`; native configuration is not limited to
those session entries. OAR does not try to predict that native configuration,
so HTTP-only session options cannot establish eligibility either. Default
pull-request CI retains synthetic regressions and public placement refusal
tests; it does not exercise candidate sharing.

### Experimental shared adapter

The rest of this section describes the **experimental adapter**
(`createGrokSharedSession`), used only by manual controls: the
[candidate](../../experiments/sharing/grok-candidate.ts) and the manual
`grok-sharing-experiment.yml` workflow. None of it overrides the production
refusal.

Its installation gate accepts exact stable 1.0.70, both npm's
`grok 1.0.70 (<commit>)` and the installer's optional `[stable]` suffix. Other
channel suffixes are refused. Each process independently reports
`initialize._meta.agentVersion: "1.0.70"` before session open. Experimental
platforms are Linux x64, macOS arm64 and Windows x64.

With omitted `approvals`, the shared process starts in effective `HOME`
(`USERPROFILE` on Windows, otherwise Node's home fallback) with
`agent --always-approve --no-leader stdio`. Explicit `approvals` uses the
non-bypass permission mode described under [Tools, MCP, and
permissions](#tools-mcp-and-permissions).
Its pool key includes executable, complete captured environment, arguments,
process cwd and initialize metadata. System prompt and appended rules are
initialize metadata, so different values use different processes. Session cwd,
MCP registrations, model and effort still travel in each native session's
operations. The adapter adds no directory, trust, hook or MCP cache.

Nonempty `launchArgs`, a relative executable containing a path separator,
a relative session cwd, nonempty relative HOME/USERPROFILE/GROK_HOME or XDG
config/data/state/cache paths, and relative or empty PATH entries lack this
neutral-home launch evidence. They fall back under `auto` and refuse explicit
`shared`. `GROK_BIN_DIR` only participates in executable discovery; the selected
command still passes the executable-path guard. OpenCode-specific configuration
variables and its lifetime directory reservation do not apply to Grok.
On Windows, every absolute path must include a drive (`C:\...`) or a UNC
server/share; root-relative `\tools\grok.exe`, drive-relative `C:grok.exe`
and `HOME=\Users\x` are refused. A pnpm-injected `./node_modules/.bin`
PATH entry also prevents sharing. All stdio MCP session entries are refused
under explicit `shared` and fall back under `auto`, even if command and
arguments are absolute. Script behavior can depend on cwd without a relative
argument. Its HTTP controls remain possible in disposable configuration only.

In the experimental controls, concurrent roots may use the **same
directory**, including after another root releases it. Observations include
same-directory MCP and release controls in runs 41149607090 and 41157633349,
plus the latter's external `grok --trust` grant and cross-directory
user/project hook controls. Later sessions match a new isolated process's
configuration. Existing A retains its old user hook in both cohorts. These are
exact-version/platform conclusions, not sufficient for admission after the
stdio MCP cwd counterexample. See the
[admission report](../../experiments/sharing/admission-2026-10-31.md).

Only `_x.ai/session_notification` with `subagent_spawned` and explicit
`parent_session_id`/`child_session_id` establishes a shared child. The parent
must already belong to the root carrying that frame. Completion's
`rawOutput.subagent_id` only checks the established parent/child pair; a
mismatch produces a redacted conflict diagnostic and never changes ownership.
There is no observed explicit spawn-to-tool-call-id link, so OAR does not
invent a pairing between concurrent sibling tool calls. Connection-wide
`_x.ai/sessions/changed` remains a diagnostic rather than being broadcast
into every session's record stream.

Unknown child notifications wait at most 1 second when no session/new is in
flight, bounded to 256 frames and 1 MiB per connection. Opening-session
buffering follows the [ACP ownership spec](../spec/acp-shared-connection.md).
Permission and terminal requests have a separate absolute 1-second wait for
ownership, unaffected by any in-flight `session/new`. Expiry sends ACP invalid
params and a redacted diagnostic; no host handler runs. With omitted
`approvals`, the existing fixed allow policy and `--always-approve` parameter
are unchanged for owned requests. A terminal operation must match both its native session and terminal
id. [Timing evidence](../../experiments/sharing/grok-child-order-2026-10-31.md)
shows spawn preceding every first child frame in 12 Linux trials, including
5-second child model delays. The window allows reordering, not task completion.

`dispose()` stops accepting host requests, then attempts native
`session/close` (2-second deadline) and that root's hosted-terminal cleanup
independently, each within the shared cleanup bound of 4 seconds. Native
close alone does not stop Grok's hosted tools. Failed cleanup is recorded.
With peers present, disposal records `released` and relinquishes only its
lease. Abort fallback records release before cleanup and retains its lease
until disposal; ordinary successful native cancellation retains the session.
The last lease stops the native process through the common asynchronous
process-table preparation, fresh identity observations and shutdown budgets.
It records one `exited` after cleanup; it does not claim unverified descendants
were killed. A native crash reaches every attached session once.

The manual workflow exercises the candidate adapter with real 1.0.70 and a
local model: same-directory behavior, shared/isolated lifecycle controls,
model/MCP separation, child arrival timing, cancellation, both roots' live
terminal trees, directory reuse, final-lease exit and resume. The native
lifecycle control asserts that routing emits no `conflict` or `expired`
diagnostics.

## Native concepts and calling interfaces

Grok is a coding-agent harness. Its process owns sessions; each session owns
model context, configuration, incoming prompts, tool execution, and persistent
state. The ACP update log, model chat history, metadata, rewind points, and
compaction checkpoints serve different purposes
([native session description](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/README.md#session-persistence)).

The interactive TUI, headless `grok -p`, and `grok agent stdio` are calling
modes for that harness. OAR uses the last: ACP JSON-RPC over stdio, including
vendor extensions. ACP is bidirectional: Grok can ask its client to execute a
terminal command or decide a permission request while a prompt is running.

A native session ID identifies conversation continuity; a `promptId`, native
turn number, and JSON-RPC request ID have separate roles. Ordinary prompts
enter a delivery queue; `_meta.sendNow` selects immediate dispatch (cancelling
the running turn), and `x.ai/interject` adds input to the running turn without
cancelling it. A client may name its prompt with `_meta.promptId`. Subagents
are independent child sessions with their own context, which may inherit
history/configuration, run in the background, and wake a parent.

## High-level mapping to OAR

OAR exposes one ordered record stream per Session
([contract](../../packages/oar/src/contracts/session.ts)). Every ACP frame is
recorded verbatim as a frame's `native`, except credential configuration
values are redacted before recording; the cross-runtime `events` are what
OAR read out of it. Control calls are request/response record pairs. The
profile declares `capabilities` `{ queue: { durable: false }, attribution:
"nested", images: true }`, its steer request (`_x.ai/interject`), so the
session has `steer`, and its native turns (Grok's own turns are turns).

| Native concept or owner | Current OAR mapping |
| --- | --- |
| Grok executable/process | One `grok agent --always-approve --no-leader stdio` subprocess per OAR Session; explicit `approvals` replaces `--always-approve` with top-level `--permission-mode default` (`"host"`) or `--permission-mode dontAsk` (`"decline"`). Its exit is an `exited` response record (answering `dispose` when OAR caused it, `requestId ""` when Grok died on its own). |
| Persistent native session | `Session.id` is the native ID; `SessionOptions.resume` attaches by that ID. OAR retains the frames Grok sends during attachment in the new stream described by the [record-stream spec](../spec/record-stream.md#placement-and-release). |
| Handshake answers | `initialize`, `authenticate`, `session/new`/`resume`/`load`, `session/set_model`, `session/set_config_option` answers are frame records; the model and `reasoning_effort` level they report are `model` and `effort` events, so `Session.model()` and `effort()` are folds. |
| Prompt delivery and native execution | Controls are `toRuntime` requests answered accepted or rejected; each `session/prompt` RPC answer is a frame, the one closing the turn carrying `usage` before `turn_ended`. Each prompt carries OAR's `_meta.promptId`; Grok's `_x.ai/queue/changed` gives `input_queued`/`turn_active` with its input id. A steer is `_x.ai/interject`, not another prompt. A turn Grok runs under any other prompt id is its own: `turn_active` and `turn_ended` from its queue and `turn_completed` reports. No `spanId`. |
| `session/update` notifications | One frame per notification delivered by the ACP SDK, under its session id. Recognized updates can carry events. The SDK validates standard updates before delivery. |
| `_x.ai/*` vendor notifications | Subscribed by name (`GROK_EXTENSION_NOTIFICATIONS`), each recorded under the session id its envelope names, with MCP credential values redacted; the first frame naming a parent/child pair in this stream carries `session_linked { parent, child, via: "tool_call" }`. Later frames do not repeat the edge event. Other vendor facts stay native-only. The live and replay graph are both `graphOf(records)`. |
| Native child sessions | A frame for another session id is a derived child-session record (its own `sessionId` on the envelope, `agentPath []`, a graph node). Attribution tier `nested`. |
| Client-side terminal and permission duties | Every reverse request is a `toApp` request record (verbatim, under the runtime's JSON-RPC id) and OAR's automatic answer the matching `answered` response; terminals are hosted. With omitted `approvals`, permissions follow the fixed allow policy; `approvals: "host"` holds `session/request_permission` until `Session.answerApproval`, while `"decline"` answers a unique reject choice. `events()` reads the pair as `app_request` (method as `type`) and `app_answered`. |

The implementation is divided between the [Grok profile](../../packages/oar/src/runtimes/grok/session.ts),
[ACP opening path](../../packages/oar/src/shared/acp/profile.ts),
[session controller](../../packages/oar/src/shared/acp/session.ts),
[record placement](../../packages/oar/src/shared/acp/records.ts),
[turn machinery](../../packages/oar/src/shared/acp/turns.ts),
[event projection](../../packages/oar/src/shared/acp/projection.ts), and
[client app](../../packages/oar/src/shared/acp/client-app.ts).

ACP `tool_call_update` reports `status: "completed" | "failed"` ([src]
ACP schema `ToolCallStatus`); OAR maps those to `tool_call_ended.result:
"ok" | "failed"`, and a non-terminal or missing status leaves the field
absent. "[sym]" below means the name exists in the binary's symbol table but
has never been seen on a live wire.

## Capability details

### Starting, authenticating, and creating a session

Native ACP starts with `initialize { protocolVersion, clientCapabilities,
clientInfo, _meta? }`, followed by `authenticate { methodId }` when needed.
`session/new { cwd, mcpServers, _meta? }` returns a new `sessionId`, model
state, and metadata. Credentials must be available in the runtime environment.

**Mapped:** OAR selects the advertised default auth method
(`_meta.defaultAuthMethodId`) or `cached_token`, and sends noninteractive
startup hints in the `initialize` `_meta` (`clientIdentifier: "oar"`,
`clientType: "generic"`, `startupHints: { nonInteractive, skipGitStatus,
skipProjectLayout }`). It advertises terminal support, disables client
filesystem methods, and gives initialize 60 seconds, `session/load` 60
seconds, and other bounded opening requests 30 seconds
([shared deadlines](../spec/runtime-matrix.md#acp-opening-deadlines)). The
session request supplies the session's `mcpServers` (`[]` without them; see
[session MCP servers](#session-mcp-servers)) and, with omitted `approvals`,
`_meta: { yoloMode: true }` (explicit `approvals` sends no yolo flag).
The `authenticate` answer's `_meta` carries the account email and
`subscription_tier`; the `session/new` answer names the model
(`models.currentModelId`). Spawn, auth, and creation errors reject
`grokRuntime.session(...)`; a failed open kills the process before rejecting.

The shared ACP transport retains protocol failures in the thrown error's
`cause` as `{ method, native }`, including native `code`, `message`
and `data`. The SDK error class and existing auth/model classification are
preserved. MCP credential values are removed from both `data` and the
cause before the error reaches the host, as for Kimi, OpenCode and
Antigravity opens.
Spawn errors keep their safe diagnostic fields, never Node's original
error containing the command's arguments.

### Resuming, loading, and forking

Native `session/resume { sessionId, cwd, mcpServers, _meta? }` returns
configuration/model state and metadata for the existing ID, with **no
transcript replay and no code restoration**. Extra directories and chat-kind
sessions are rejected in the baseline source version. `session/load` accepts
the same identity/workspace fields but delivers history notifications before
its response. Its `_meta.cursor` can restrict replay; configuration or
`_meta['x.ai/restore_code']` can request checking out the persisted HEAD.
See the [attach policy](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/mvp_agent/session_setup.rs#L120-L153)
and [resume handler](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/mvp_agent/session_setup.rs#L1552-L1575).

With a previously probed available installation, callers use:

```ts
const resumed = await grokRuntime.session(installation, {
  cwd,
  resume: previousSessionId, // Exact earlier Session.id, not a prompt/turn ID.
});
const next = resumed.prompt("Continue");
```

**Mapped:** OAR chooses `session/resume` when
`agentCapabilities.sessionCapabilities.resume` is `true` or an object,
otherwise `session/load` when `loadSession === true`, otherwise rejects
(`ACP runtime does not support session resume`). This is capability
selection, not a retry after a failed resume. An optional model is applied
afterward with `session/set_model`. The `session/resume` answer carries
`models.currentModelId` (a `model` event), preceded by `background_tasks` and
`model_changed` vendor pushes; the resumed session keeps the ID and recalls the earlier transcript (`live-contract/resume`). Grok
itself refuses a resume naming another directory than the session's own:
`session()` rejects with its `Path not found.` (1.0.46, 2026-10-03,
[resume in another directory](resume-cwd.md)). Native
persistence errors carry [stable error data](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/session/persistence.rs#L2496-L2516):
a resume/load failure with `data.code === "FS_NOT_FOUND"` becomes
`SessionNotFoundError`, retaining the requested `sessionId` and method/native
error in `cause`. This is absence for the supplied cwd, not a claim about
other directories; reuse the cwd stored with the id. Other opening failures
keep their original errors
([missing targets](../spec/runtime-matrix.md#missing-resume-targets)).
The 1.0.5 snapshot establishes advertised resume support, not all
newer-source details.

Native resident attachment can report
[`_meta['x.ai/runningPromptId']`](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/mvp_agent/session_setup.rs#L1456-L1522).
OAR starts a fresh process, ignores that field, and creates no handle for
previous execution. The new stream retains frames delivered during load,
including replayed history. A replayed terminal report stays native-only
for usage accounting. OAR does not restore the previous stream's cursor. Successful attachment does not establish that an interrupted tool
restarted or an old turn completed. Concurrent same-ID controllers,
cross-process live attachment, and load-fallback code effects remain
**unverified** through OAR.

Native [session fork](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/extensions/session_admin.rs#L994-L1007)
exists as `x.ai/session/fork`. The Grok adapter refuses
`SessionOptions.fork` because it has no verified mapping for copying a saved
session through a chosen turn.

### Interrupted input

An abort clears every interjection Grok has buffered but not yet taken
(`session/cancel`: "Clear, don't flush", run_loop.rs): on 1.0.77 a steer sent
while a command ran, then an abort, never reached the provider and started no
turn afterwards ([probe](../../experiments/grok-interject/README.md), case C).
Grok reports neither taking an interjection nor clearing it, so OAR cannot
tell an input the turn already took from one the abort cleared. It records no
`input_dropped`: treating every steer before an abort as unread would return
already-read input for duplicate delivery. Inputs remain placed at request, as
for other ACP runtimes.

OAR does not steer with `_meta.sendNow`, which cancels the running prompt and
starts another: on 1.0.46 an immediate abort could cancel that replacement
before its input was read
([comparison, source and probe](../../experiments/input-interruption-2026-10-08.md)).

### Prompting, steering, queuing, and cancellation

Native `session/prompt { sessionId, prompt: [{ type: "text", text }] }`
streams updates and eventually answers the prompt request. Attachment itself
submits no prompt. Native [prompt identity](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/mvp_agent/acp_agent.rs#L1074-L1119)
and [queue/send-now dispatch](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/mvp_agent/acp_agent.rs#L1288-L1343)
are vendor-specific semantics beyond standard ACP.

**Images (mapped, against the advertisement):** grok's `initialize` answers
`promptCapabilities.image: false`, yet an ACP `image` block reaches its model
(grok 1.0.44, 2026-09-29: with `initialize` rewritten to advertise images,
a plain green PNG named `probe.png`, asked what color fills it with no tools,
was answered "Green. The image is a solid bright green fill.", and the same
prompt without the image "NO IMAGE"; allowed tools, grok instead saved the image under
`~/.grok/sessions/` and decoded its pixels in Python). Hence
`capabilities.images: true`; if a later grok refuses image
blocks, the prompt fails with grok's own error and this override goes
([test](../../tests/acp/acp-session-images.test.ts)).

For image-only input OAR sends ACP image blocks without a text block.
Grok 1.0.46 adds its own image-file description and empty-query wrapper
inside a nonempty text part, beside the provider's image URL. It drops
images smaller than 8×8 pixels before sending and writes an
`image_dropped_notice` instead ([recorded probe and normalizer source](../../experiments/image-only-2026-10-08.md)). The [image-only provider test](../../sea-trial/vendor/image-only.vendor.test.ts) uses a 32×32 PNG and confirms
image delivery without an empty text block, using a local scripted model.

**Prompt (mapped):** `prompt()` records a prompt request and answers it
`accepted` when OAR starts the turn and schedules the RPC. It can reject
with `busy` while a turn, queued input or manual compaction owns the session.
After process exit it returns `runtime_exited`. The
`session/prompt` RPC runs asynchronously and cancellation bounds its lifetime. The RPC answer is Grok's own turn end: a frame
`session/prompt` with `native` = the answer, a `usage` event from `_meta`
followed by `turn_ended` (`stopReason: "cancelled"` → aborted, else completed).
An RPC error answer is a frame `session/prompt/error` with a
failed `turn_ended`. Grok answers every HTTP 429 with -32003 and the
provider's words in `data` (`API error (status 429 …): <error type>:
<message>`): the outcome is `quota` or `billing` when Grok's
`subscription:free-usage-exhausted` code or that error type names one
(`insufficient_quota` is `quota`), else `rate_limited`, with `status` 429.
A -32603's class is the `error_type` of the `retry_state` update that ended
Grok's retries; Grok's generic `api` yields to the provider status it keeps
in `data.http_status`, so a 402 is `billing` (1.0.77, sampling/error.rs
`map_sampling_err_to_acp`), and the outcome carries that `status`
([failures](#failures)). A process exit instead
is an `exited` response, classified by the folds as described below. Around each prompt Grok pushes `_x.ai/sessions/changed`
(`working`, then `idle`) and, after `turn_completed`,
`_x.ai/session/prompt_complete` (`promptId`, `stopReason`,
`cancellationCategory`); all are frames with no events.
[Turn machinery](../../packages/oar/src/shared/acp/turns.ts),
[test](../../tests/acp/acp-session.test.ts).

**Steer (mapped; joins the running turn):** `steer()` sends
`_x.ai/interject {sessionId, text, interjectionId: inputId}` (with `content`
blocks when images travel) and answers `accepted` on a successful native RPC reply.
Grok reported `{result: {status: "queued"}}` in the control. OAR does not
require that status value. A 30-second timeout rejects with `error` and
leaves delivery unconfirmed. The successful reply is a frame `_x.ai/interject` with
`responseTo` the steer request. An RPC error is a frame
`_x.ai/interject/error` and the steer is rejected `runtime_refused`. With no
active turn, OAR's or Grok's own, it is rejected `no_active_turn` (reason
`not_steerable: no active turn`) and nothing is sent. Grok echoes
`_x.ai/session/interjection` at once, buffers the input, and the running turn
takes it at its next safe point (after a tool batch, at the top of the loop,
before the turn returns): live on 1.0.77, a steer sent while a 4-second
command ran reached the next provider request and the original prompt
answered once with `end_turn`, nothing cancelled. Grok sends no live signal
when it takes the input (it only writes it to its own session file), so OAR
reports no consumption. An interjection that misses the turn's last safe point,
or arrives while Grok is idle, is not lost: Grok runs it as its own turn
(`interject-fallback-<uuid>`, below). The turn's `outputSchema` is the
prompt's; an interjection carries none.
([probe](../../experiments/grok-interject/README.md),
[test](../../tests/acp/grok-interject.test.ts),
[live](../../sea-trial/vendor/grok-interject.vendor.test.ts).)

**Grok's own turns (mapped):** Grok also runs turns no prompt started: a
finished sub-agent wakes its parent (`subagent-completed-*`), a late
interjection (`interject-fallback-*`), a background command's completion and
more (`bash-completed-*`, `goal-summary-*`, ...). OAR does not read those
prefixes. It names every prompt it sends (`_meta.promptId: oar-<uuid>`, which
Grok uses verbatim, acp_agent.rs `prompt`), and any root prompt id it did not
name is Grok's own. Grok's `_x.ai/queue/changed` lists held prompt ids
(`entries`) and the running one (`runningPromptId`): an OAR prompt listed as
held is `input_queued { inputId }`, its start `turn_active { inputId }`; a
foreign running id is `turn_active` without an input id, and its root
`turn_completed` bills its `usage` ledger once before emitting that turn's
`turn_ended` (`stop_reason` `cancelled` is aborted, `error` failed with
`agent_result` as reason, else completed). A later wake of the same child reuses its
prompt id; each run is its own turn, and repeated delivery of one end report
is recognised by its native `_meta.eventId`. OAR's turn driver adopts Grok's
turn as the active turn: `prompt()` is rejected `busy`, held input waits,
`steer()` interjects into it, and `abort()` sends `session/cancel` (Grok ends
it `cancelled`, so `aborted`) with the same ten-second fallback as a prompted
turn. Replayed frames (`_meta.isReplay`) and frames before the session opened
are history and start or end nothing. Grok runs one turn at a time, so its
next turn can begin before OAR records the previous prompt's answer (OAR
waits for the SDK's notification flush first). A Grok turn that starts while
an OAR prompt's turn is still open is reported when that turn closes: the
prompt's closing frame carries its `turn_ended`, then the Grok turn's
`turn_active`, so a host waiting on the prompt gets the prompt's end and the
session stays busy until Grok's own end. A Grok run that also ends before
then stays inside the prompt's turn.
([test](../../tests/acp/grok-interject.test.ts): late-drain, race, overlap and stop cases.)

Unified Grok 2.0.21 (public 1.0.112) can start a background shell wake
with `runningPromptId: "remote-turn-<turnId>"` and report its completion
with `prompt_id: "task-completed-<taskId>#<turnId>"`. OAR matches the
suffix after the last `#` to the full turn id and releases the adopted
turn on that completion. An idle queue alone cannot end a turn.
See the [tracker cases](../../tests/grok/grok-native-turns.test.ts)
and the [next-prompt regression](../../tests/acp/grok-interject.test.ts).

**Queue (mapped):** `queue()` is a host-memory FIFO
(`capabilities.queue.durable: false`), drained one message per turn end; a
drained input gets a `prompt` request whose `carries` names the input id
(or the original queue request id), followed by its control response and
the native prompt reply. Held input is dropped when the runtime becomes
unreachable (`live-contract/queue`). `withdraw(inputId)` takes an input out
of this FIFO before it is prompted (`accepted`) and answers `not_queued`
after; grok's own `x.ai/queue/remove` is a different queue and stays
unmapped ([input cancellation](input-cancellation.md),
[test](../../tests/acp/acp-session-withdraw.test.ts)).

**Abort (mapped):** `abort()` sends `session/cancel` and answers `accepted`;
the turn's end is still the cancelled prompt answer, which Grok delivers
within about a second (`turn_completed stop_reason: cancelled`,
`prompt_complete cancellationCategory: MidTurnAbort`, then the
`session/prompt` answer with `turn_ended: aborted`). If no answer arrives
within ten seconds, OAR kills the process and the `exited` response is the
turn's end, read as `aborted` by the folds because the abort was accepted.
The exit code stays on the exit response. A late abort is rejected with
`no_active_turn`. For hosted terminal processes, see
[ending a turn’s processes on abort](#ending-a-turns-processes-on-abort). (`live-contract/abort`,
`live-contract/busy-and-late-control`.)

**Unreachable runtime:** a `dispose` mid-turn cancels first, so the stream
holds the cancelled answer (`turn_ended: aborted`) before `request dispose`,
`response exited` (code 143 from OAR's SIGTERM after `session/close`). If
there is no native turn end before exit, the dispose request makes that exit
an `aborted` outcome in the folds. When
Grok dies on its own (SIGKILL), the stream gets `response exited` with
`requestId ""` and code `null` and no turn end from the runtime
(`runtime_exited` for `awaitTurnEnd`); every later
prompt/steer/queue/withdraw/abort is rejected `runtime_exited` by the
kernel's reachability gate (read off the
stream, not an adapter flag) and a later `dispose` is answered `accepted`.
(`live-contract/dispose-mid-turn`, `live-contract/kill-runtime`;
[test](../../tests/acp/acp-session.test.ts).)

### Login

OAR drives Grok Build's own sign-in, reads its status and signs it out
(1.0.77, Linux, 2026-11-11; OAR never reads or writes the credential).

- `login` runs `grok login --device-auth` over pipes. Grok prints
  `https://accounts.x.ai/oauth2/device?user_code=<CODE>` and the code, then
  waits for the person to confirm it in a browser; nothing is pasted back.
  OAR relays one `device_code` event (`userCode` from the URL's `user_code`,
  `verificationUri` the URL). After exit 0, `grok models` decides: a login
  without a sign-in is `not_logged_in`. A failing exit is `rejected` with
  Grok's last line. Default deadline 15 minutes.
- Grok starts a browser itself, also in device mode: `BROWSER` when set
  (that command, given the URL), otherwise the desktop's launcher (`gio
  open` was called here). `openBrowser: false` sets `BROWSER=true` for the
  login child, so nothing opens (verified on Linux; macOS is not run). Whether
  Grok honours `BROWSER` on Windows is not verified, so there `openBrowser: false` is `unsupported`
  (`browser_suppression_unavailable`) before anything runs.
- `authStatus` runs `grok models`. Without a sign-in it prints `You are not
  authenticated.` (exit 0): `logged_out`. With one, its first line is `You
  are logged in with grok.com.` (seen on a real 1.0.77 login): `logged_in`,
  with `account.method` taken from that line. Neither line, or a failing
  command, is `unknown`. With an expired login on 1.0.89, the read-only ACP
  `_x.ai/auth/info` reply still named the previous email. OAR returns it in
  `lastAccount` on signed-out status and reauthentication-required usage.
  Explicit logout cleared it from both. [Account controls](../../experiments/remembered-accounts/README.md).
- `logout` runs `grok logout` (`No cached session to log out of.` and exit 0
  when there is none), then `grok models` decides; a sign-in that stays is
  `still_logged_in`.

Evidence: device flow and browser launch in an empty HOME (no account), and
a [read-only status probe](../../experiments/grok-login/status-probe.mjs) on a
real login: `grok models` and ACP `_x.ai/auth/info` (`methodId:
cached_token`, an email present) agree. ACP `authenticate` was not used for
status: with no sign-in it starts one and waits. A full device sign-in
through OAR has not been run.
[Tests](../../tests/login/grok-login.test.ts).

### Ending a turn's processes on abort

**What native leaves:** Grok runs its commands in terminals it asks OAR to
host (`terminal/create`). Native `session/cancel` ends the turn but leaves
those terminals running (1.0.70, [measured](../spec/runtime-matrix.md#what-abort-stops); 1.0.77 in the vendor test
below), so a command keeps going after the turn is aborted until `dispose()`.

**Mapped (opt-in):** With `endTurnProcessesOnAbort: true`, OAR associates a
root session's `terminal/create` with the turn active when the request
arrived. A native `turn_ended` with outcome `aborted` and an accepted
abort authorize cleanup of that turn's terminals. OAR stops each running
terminal's process group (process tree on Windows) and records one
`cleanup` response per accepted abort with the number signalled. Grok can
still read and release the terminals. A native completion racing an accepted
abort records zero signalled. Dedicated compaction cancellation, earlier
turns and child sessions retain their terminals.

In the shared-placement experiment, the abort fallback closes the native
session. When this option is enabled and the native turn's end is
unconfirmed, its one cleanup response reports failure. Hosted terminals
remain owned until explicit disposal or process exit. The production
adapter uses isolated placement.

Limits: a command that leaves its terminal's process group (`setsid`) is not
reached; a command Grok runs without asking OAR for a terminal is not
either; the cleanup is recorded after the turn's end frame, so a host that
needs the commands gone waits for that response. Windows uses the
process-tree kill and has not been run.

**Verified:** Linux x64, Grok 1.0.77, scripted provider
([vendor test](../../sea-trial/vendor/grok-abort-terminals.vendor.test.ts)):
with the option the aborted turn's `sleep 3; touch <marker>` is stopped
(`signalled: 1`), the marker never appears, and the next prompt completes;
without it the marker appears and no cleanup is recorded. The turn
attribution, an earlier turn's surviving terminal and the record shape are
also covered against a fixture ([test](../../tests/acp/grok-turn-terminals.test.ts)).

### Events, history, and child sessions

**Mapped:** a basic one-word turn is 50 records: the handshake answers
`initialize`, `authenticate`, `session/new` (model event); then per prompt
`_x.ai/sessions/changed` (working), several `available_commands_update`
pushes, `session_summary_generated` + `session_info_update` (Grok titles the
session), token-level `agent_thought_chunk` and `agent_message_chunk` (each
with `_meta.eventId`, `promptId`, `totalTokens`, `chunkId`),
`response_completed`, `turn_completed`, `sessions/changed` (idle),
`prompt_complete`, and the `session/prompt` answer (`usage`, then `turn_ended`).
`native` is present on every event and seqs are dense
(`live-contract/basic`). Views preserve text, reasoning, tool wire IDs, tool
boundaries, context snapshots, and model reports; detail strings truncate at
10,000 characters but `native` never does. A non-terminal `tool_call_update`
for a known call that carries `rawOutput` is a `tool_call_progress` event
(its `content` is never read as progress). A tool the runtime never ended
gets no synthetic end; the turn's `turn_ended` event is the only closure.
Grok's vendor `retry_state` updates stay native-only (read only to classify a
failed prompt, above), so `retry` never appears.
[Projection](../../packages/oar/src/shared/acp/projection.ts).

**Two notification methods.** On the wire `session/update` carries only
standard kinds including `config_option_update`, `available_commands_update`, `session_info_update`,
`agent_thought_chunk`, `agent_message_chunk`, `user_message_chunk`,
`tool_call` and `tool_call_update`, for the root and each child id alike.
`_x.ai/session_notification` is its vendor twin (same envelope
`{sessionId, update: {sessionUpdate: <kind>, …}}`) and carries every
non-standard kind: `model_changed`, `session_summary_generated`,
`tool_call_delta_chunk`, `pending_interaction`, `interaction_resolved`,
`response_completed` (per model call, snake_case usage), `turn_completed`
(per prompt, camelCase usage with `modelCalls` and `costUsdTicks`),
`last_turn_summary`, `background_tasks` (pushed by `session/resume`), and the
sub-agent lifecycle. The split matters because the ACP SDK (1.4.0) client
validates every `session/update` against a closed union of the standard kinds
*before* any handler runs; a vendor kind on that method would be dropped
with an "Error handling notification" line on OAR's stderr. Grok does not do
that; the hazard is latent, not observed. The SDK also routes only
registered notification methods and silently discards the rest, so the
profile subscribes by name to every vendor method Grok is known to emit
(`GROK_EXTENSION_NOTIFICATIONS`): `_x.ai/session_notification`,
`_x.ai/sessions/changed` (the resident session table, `activity:
working|idle`, `removed` on close), `_x.ai/session/prompt_complete`, and the
per-session-start connection housekeeping `_x.ai/queue/changed` (the delivery
queue, with the prompt text), `_x.ai/models/update`, `_x.ai/settings/update`,
`_x.ai/announcements/update`, `_x.ai/mcp/servers_updated`,
`_x.ai/mcp/init_progress`, `_x.ai/mcp/server_status`, `_x.ai/mcp_initialized`,
and `_x.ai/session/interjection` (the echo of an accepted interjection), plus
`_x.ai/task_backgrounded` and `_x.ai/task_completed` (background shell and
monitor lifecycle, observed live on Grok 1.0.100 in
[grok-background-tasks.vendor.test.ts](../../sea-trial/vendor/grok-background-tasks.vendor.test.ts)).
Still [sym]-only on live turns (`_x.ai/session/update` appears on
`session/load` replay) and kept registered: `_x.ai/session/update`,
`_x.ai/session/usage`.
An unlisted method is a frame OAR never sees (`grok-wire-tap.ts` shows wire
versus stream; [wire-shape test](../../tests/acp/acp-grok-wire-shapes.test.ts)).

**Children (nested attribution):** native child
[spawn events](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/subagent/handle_request.rs#L609-L634)
identify parent/child sessions and parent prompt; [completion events](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/subagent/spawn.rs#L318-L368)
report status, usage, and whether the parent will wake. On the wire, the
root's `spawn_subagent` tool call produces `subagent_spawned` and
`subagent_progress` frames carrying `update.parent_session_id` /
`update.child_session_id` (snake_case, nested under `update`; also
`subagent_id`, `attempt_id`, `parent_prompt_id`, `subagent_type`, `model`),
while `subagent_finished` names only `child_session_id` (plus `status`,
`output`, `will_wake`), the parent being the envelope's `sessionId`. In
between, the child's own `session/update` frames (`user_message_chunk` with
the delegated prompt, thoughts, `tool_call`, `tool_call_update`, text) arrive
under the child id, and the child's own `response_completed`,
`turn_completed`, `pending_interaction`/`interaction_resolved`,
`tool_call_delta_chunk`, and per-child `_x.ai/queue/changed` /
`_x.ai/mcp_initialized` are vendor frames whose envelope `sessionId` is the
child's. The root's `tool_call_ended` content embeds the child's report plus a
`<subagent_meta>` block.

OAR records `session/update` and vendor frames alike under the session id
their envelope names, so the child's ledgers land under the child and the
parent's `subagent_*` lifecycle under the parent. A vendor frame naming a
parent/child pair, in either spelling (`parent_session_id`/`parentSessionId`)
at either depth (`acpLineageOf`, [records.ts](../../packages/oar/src/shared/acp/records.ts)),
links the graph `via: "tool_call"`; one child spawn yields two nodes and one
edge. A child whose lineage notification was not observed stays a node
without an edge; OAR never fabricates one. There is no child control handle.
(`live-contract/subagent`; [wire-shape
test](../../tests/acp/acp-grok-wire-shapes.test.ts) with fixture
[`fake-acp-grok.mjs`](../../tests/fixtures/fake-acp-grok.mjs).)

**Unsolicited response:** Grok has been seen sending, once per session, a
JSON-RPC *response* with `id: "skills-reload"` matching no request of OAR's
(the SDK logs "Got response to unknown request skills-reload"). It does not
reproduce under the wire tap, so its params are unrecorded; it does not reach
the stream.

**History:** the retained stream backs `rawEvents(observer, cursor)` for the
life of the process; a mid-turn subscribe with `afterSeq` replays exactly the
retained records and continues live; a full replay equals `records()`
(`live-contract/cursor`). There is no native-history enumeration and no
rebuild after the process died.

### Service tiers

`SessionOptions.serviceTier` is explicitly refused with
`UnsupportedOptionError`, declared in `Runtime.refusedSessionOptions`.
No per-session native setting plus applied-state readback has been verified
for this adapter; `listModels` therefore advertises no service tiers. OAR
does not silently ignore a requested tier or alter a global default.

### Models and instructions

Native model discovery uses `_x.ai/models/list`; model selection uses
`session/set_model`. [OAR listing](../../packages/oar/src/runtimes/grok/list-models.ts)
handles the extra result envelope and filters hidden/unselectable entries
([`grok-list-models.ts`](../../experiments/grok-list-models.ts)). **Mapped:**
open-time model selection applies `session/set_model` after the session
opens, and `model()` folds the runtime's reports: `models.currentModelId`
from `session/new`/`resume`, then the `set_model` answer's `_meta.model` (the
applied id, never the request). A non-existent id is rejected `Invalid
params`, so `session()` throws at open (`live-contract/bad-model`). The
runtime default model is not stable across sessions: with no request from
OAR, `session/new` has reported both `grok-4.6` and `grok-4.5`; a
`model_changed` vendor push precedes the answer and names the same id.
[Model read-back](../../packages/oar/src/shared/acp/model.ts),
[test](../../tests/acp/acp-session-model-usage.test.ts).

**Effort (mapped).** The effort menu is per model. `_x.ai/models/list`
entries carry it under `_meta` ([env] 1.0.41: `supportsReasoningEffort`,
`reasoningEffort` (the default), `reasoningEfforts: [{id, value, label,
description, default}]`; grok-4.7 offers xhigh/high/medium/low, grok-4.5
high/medium/low), and the lister reads it there. The session channel is the
ACP config option `reasoning_effort` in the `thought_level` category, which
`session/new` and `session/resume` advertise. `SessionOptions.effort` is
`session/set_config_option {configId: "reasoning_effort", value}`, sent
after any `set_model` (a model switch re-derives the option's menu for the
new model). grok answers with every option's current value, then pushes
`_x.ai/session_notification {update: {sessionUpdate: "model_changed",
model_id, reasoning_effort}}` and a `config_option_update`; the answer and
the update carry the `effort` event, and a `currentValue` other than the
request refuses the open. An unknown level is refused `-32602 Invalid
params` ("unknown reasoning_effort value"), so the open rejects with that
message. The `--reasoning-effort` flag of `grok agent` does not reach ACP
sessions: with it, `session/new` still reported `high`. grok persists the
level with the session: a resume answers the level last set (live
2026-09-29: `low`), and a resume that asks for none keeps it. The
`_x.ai/sessions/changed` upserts carry `reasoningEffort` too (`low` while
the turn is `working`), recorded verbatim with no event. Live changes are
exposed through `Session.configure` when the opening response has a model
readback. OAR sends `session/set_model`, then the optional
`session/set_config_option { configId: "reasoning_effort" }`, and waits for
the matching native readback before answering. A mismatched model or effort
is `runtime_refused`, and `effort: null` remains unsupported because Grok has
no verified clear value. The adapter-held queue drains after the configure
response ([contract](../spec/configure.md#grok-acp-mapping),
[unit](../../tests/acp/acp-grok-configure.test.ts)).
[ACP effort channel](../../packages/oar/src/shared/acp/effort.ts),
[test](../../tests/acp/acp-session-effort.test.ts).

System instructions use Grok initialize extensions, not standard ACP
fields: `systemPrompt` is `_meta.systemPromptOverride` and
`appendSystemPrompt` is `_meta.rules`, sent as separate fields. Grok 1.0.52
keeps both on creation and resume, placing the rules after the replacement in its
native `<human_rules>` section. Without a replacement, new-session rules
retain native instructions.

**Conditional refusal:** resuming with only `appendSystemPrompt` throws
`UnsupportedOptionError` naming that option before launch: Grok 1.0.52 does
not reapply `rules` on resume without an override, and the
[1.0.70 compaction control](../../experiments/resume-prompts-2026-11-02.md#grok-control)
confirmed that a native append-only change is ignored even after compaction.
A resumed `systemPrompt` is supported and replaces the saved system
instructions; both options together replace both values. Omitting both
preserves the saved instructions.

**Host rule:** if a session was configured with append only, omit
`appendSystemPrompt` on every resume; the saved append remains effective,
including after native compaction. Repeating even unchanged text is refused,
because OAR cannot compare it with the saved value. To change the append,
also supply `systemPrompt`. This is the exception to resupplying prompts on
each open; OAR does not invent a replacement or silently drop an option.

An empty or whitespace-only `systemPrompt` is also refused before launch,
naming `systemPrompt`, with or without an append and on both creation and
resume. Native Grok treats it as omitted: a new session keeps its built-in
instructions, while a resumed session keeps its saved instructions.

Evidence: the [native request probe](../../experiments/grok-prompt-options.ts)
(**1.0.52 `0920c8169e27`**, 2026-10-13; passed again on 1.0.62,
[2026-10-17](../../experiments/runtime-version-checks/2026-10-17.md#claude-and-grok))
captures the actual system message at a local provider, from an isolated
native home and custom model, for each case above, including changed values
on resume. The provider deliberately stops after capture, so these are
request assertions, not model-obedience claims. The
[vendor regression](../../sea-trial/vendor/grok-prompts.vendor.test.ts)
also checks successful new and resumed turns with a scripted provider.

Grok 1.0.46 and 1.0.50 ignored rules alongside an override, so OAR sent the
two strings as one combined override; from 1.0.52 the appended text arrives
in Grok's own `<human_rules>` section instead, an instruction-format change
for hosts ([October 13 report](../../experiments/runtime-version-checks/2026-10-13.md#grok-1052)).

| Session option | Native channel and result |
| --- | --- |
| `cwd` | ACP new/resume directory; native rejects a resume in a different directory. |
| `resume` | ACP resume when advertised, otherwise load; native session identity. |
| `model` | ACP `session/set_model`, with native read-back. |
| `effort` | ACP `thought_level` config option; the similarly named CLI flag does not configure ACP sessions. |
| `systemPrompt` | Initialize override, on both new and resumed sessions; a blank value is refused. |
| `appendSystemPrompt` | Native initialize rules, alongside the separate override when `systemPrompt` is supplied; append-only resume is refused. |
| `env` | Child-process environment, including tools. |
| `mcpServers` | ACP `mcpServers` on `session/new`, `session/resume` and fallback `session/load` ([session MCP servers](#session-mcp-servers)). |
| `name` | Declared refused: no verified native session name setting ([session name](../spec/runtime-matrix.md#session-name)). |
| `goals: true` | Declared refused: no structured native goal controls. |
| `endTurnProcessesOnAbort: true` | An aborted turn's terminals are stopped when it closes ([ending a turn's processes](#ending-a-turns-processes-on-abort)). |

Grok's host settings form (model and reasoning effort) ships in
`@botiverse/oar/forms` ([config form](../spec/config-form.md)).

Launcher/config audit: `grok agent --help` also exposes agent profiles,
plugin directories, model and reasoning flags. None is needed to replace the
verified ACP channels above. OAR does not write a user's native configuration
or redirect their session storage to inject an option.

### Context usage, billing, and compaction

**Context (partial):** `Session.contextUsage()` reads the prompt answer's
`_meta.totalTokens` (or `contextTokens`), Grok's running context count
(about 16.8k after a one-word turn). No answer carries a window, so
`contextWindow`/`percent` are `null` even though `session/new` advertises
`totalContextTokens: 500000` per model. The count rides the answer itself
(Grok's `response_completed`/`turn_completed` precede it), so the profile
configures no post-answer wait (`usageUpdateAfterPrompt` unset).
[Usage reader](../../packages/oar/src/runtimes/grok/session.ts).

**Billing (partial):** `Session.usage()` sums the root's `session/prompt`
`_meta.usage` ledgers and its independent automatic follow-up ledgers
(`inputTokens` including cached reads, `outputTokens`;
a ledger missing either side is ignored rather than half-counted). The
ledger's `cachedReadTokens` sums as `cacheRead` and its `cacheCreationTokens`
as `cacheWrite`, each only from ledgers that carry it (live 1.0.25 basic
answer: 1280 and 0; whether `inputTokens` holds a nonzero cache write is
unverified; [spec](../spec/attribution.md#cache-reads-and-writes)). Each
ledger covers one native prompt's model calls, not the session's lifetime:
repeated one-word turns bill about 16.8k input each, and OAR accumulates them
into a running total. An interjected turn's single answer sums all its model
calls (1.0.77 probe: two calls, 3970/22). Each ledger's
optional `reasoningTokens`, already part of `outputTokens`, also accumulates
as `TokenTotals.reasoning`, including the independent root follow-up below;
output is unchanged. Missing reasoning counters stay absent, and the same
ledger deduplication applies to every token part.

A turn Grok runs on its own (a root `turn_completed` whose `prompt_id` OAR
did not name, such as `subagent-completed-<child>` or
`interject-fallback-<uuid>`) reports its own `turn_completed.usage`, without
a `session/prompt` response. OAR adds that root ledger to the same running
total. Repeated deliveries of its native `_meta.eventId` are counted once;
the original frames remain in the stream. The `turn_completed` of a prompt
OAR named stays native-only because its RPC answer already supplies the
ledger. A report needs
both token sides, a native event id and an explicit root session id.
Reports arriving before the `session/new`, `session/resume` or `session/load`
answer stay native-only; their identities are remembered so a later duplicate
cannot bill them. Native `isReplay: true` reports are also excluded. The
boundary holds for `session/resume`, which Grok advertises and OAR prefers,
and for `session/load`
([attach selection](#resuming-loading-and-forking)), so historical
follow-ups are not charged again.

**Child accounting gap:** a foreground child's spend is included
in the parent's prompt ledger in the verified runs. A background child,
the default for `spawn_subagent`, can also be included if it finishes before
the parent prompt closes. If it finishes afterwards, its spend is absent
from that prompt's ledger and later root prompts do not recover it in the
verified run. Thus `usage().total` can still undercount child spend.

The child's `response_completed` and `turn_completed`, and the parent's
`subagent_progress` / `subagent_finished`, remain in native frames. They
are not additional `usage` events, and `withChildren` stays absent: adding
a child's ledger without knowing whether the parent already counted it can
double-count. `session_linked` makes lineage replayable, not accounting
inclusion. Neither the model's `background` tool argument nor native
`subagent_finished.will_wake` settles that inclusion; `will_wake` describes
automatic follow-up delivery. Nor does the order of completion
notifications prove inclusion: Grok can apply child usage before scheduling
the child's completion notification on another worker.

The [Grok 1.0.50 probe and evidence](../../experiments/grok-background-usage-2026-10-10.md)
compare foreground, background child-first and background parent-first
completion without account use. Both background runs reported
`will_wake: true`, while the parent ledgers were respectively 2800/30
(including the child's 700/7) and 2100/23 (excluding it). OAR counts the
automatic follow-up's 10/1 in both. The late child's 700/7 stays missing;
no child-accounting correction is inferred from notification order. Grok
1.0.52 reproduces all three totals
([October 13 report](../../experiments/runtime-version-checks/2026-10-13.md#grok-1052)).
The earlier foreground-style 1.0.25 recording (root 53321/355, child
19280/96) establishes overlap, not coverage of every execution mode
(`live-contract/subagent`; [wire-shape test](../../tests/acp/acp-grok-wire-shapes.test.ts)).

**Manual compaction (mapped):** native
[explicit compaction dispatch](https://github.com/xai-org/grok-build/blob/bc7f02e/crates/codegen/xai-grok-shell/src/agent/mvp_agent/acp_agent.rs#L2561-L2563)
is `_x.ai/compact_conversation` on the wire. OAR's idle-only `compact()` sends
it and reads the dedicated response
([source](../../packages/oar/src/runtimes/grok/compaction.ts)):

| Native answer | OAR outcome |
| --- | --- |
| Object result | `completed` |
| `RequestError.data.kind` `compact_failed` | `failed / native_failed` |
| `RequestError.data.kind` `compact_cancelled` | `aborted` |
| Any other `RequestError` (method-not-found, invalid parameters, missing session) | `rejected / runtime_refused`, not a compaction failure |
| Null or other non-object result | `unconfirmed` |
| Transport loss without a native answer | Unconfirmed and reserved |

The correlated answer frame carries `responseTo`; its publication releases
both the gate and compacting status. Only proven completion, failure or
cancellation projects `compaction_ended.requestId` for the OAR request it
answers, without inventing a start. The native `auto_compact_completed`
notification also occurs after a manual request, so neither trigger nor
request ownership is inferred from its name. Empty history returns a native
successful no-op. Queued input waits behind this operation; abort uses native
`session/cancel`.
[1.0.70 controls and limits](../../experiments/manual-compaction-followup-2026-11-02.md).

### Tools, MCP, and permissions

Native ACP supports terminal and permission reverse requests; vendor tools
and configured MCP integrations execute within the harness. **Mapped:** OAR's
[terminal host](../../packages/oar/src/shared/acp/terminal.ts) hosts
terminals, including Grok's full shell-line `command` compatibility. A tool
turn opens with `tool_call` `title: "run_terminal_command"` and `rawInput`
`{command, description}` (the shell line and the agent's account of it;
`classifyTool` reads it as `run_command` with both; the next update's
`rawInput` adds `is_background` and `variant`, a `tool_call_input` with the
whole input), runs through
`terminal/create|wait_for_exit|output|release` reverse requests (four
`toApp` records with `answered` responses, terminal output payloads
verbatim), and closes with a `tool_call_update` whose
`rawOutput` is `{type: "Bash", output: [<bytes>], output_for_prompt:
"exit: 0\n…", exit_code: 0, signal: null}` and whose `content` is an ACP
content block holding the same output as text. The `tool_call_ended` event
carries the content block's text as a text part of `content` (the byte array
stays in `native`) and `exit_code` as `exitCode` (`null` for a signal exit);
when `content` is absent, Grok MCP results (`rawOutput` `{type: "MCP",
output: {OkayOutput} | {Error}}` on `completed`/`failed`, observed on `1.0.92`
where normal MCP completions and `isError` failures omit `content`) project a
non-empty string into a `text` part subject to the 10,000-character cut
(`native` keeps it whole) and session credential redaction, while empty strings,
mismatched statuses, and any other `rawOutput` without `content` fall back to
`rawOutput` as one `other` part. Under `--always-approve` no
`session/request_permission` arrives, though Grok still pushes
`pending_interaction`/`interaction_resolved` pairs; if one did, the
[client app](../../packages/oar/src/shared/acp/client-app.ts) selects
`allow_always`, then `allow_once`, otherwise `cancelled`, alongside the
launch/session yolo settings.

<a id="approvals"></a>
`SessionOptions.approvals: "host"` launches with top-level
`--permission-mode default` and no `--always-approve` or `_meta.yoloMode`,
then holds `session/request_permission` for `Session.answerApproval`.
`"decline"` launches with `--permission-mode dontAsk`, answers each request
immediately with its unique `reject_once` choice or `cancelled`, and exposes
no `answerApproval`. Omitted `approvals` keeps the existing
`--always-approve` launch. `launchArgs` containing `--always-approve`, `--yolo` or `--permission-mode`
are refused with `UnsupportedOptionError` when `approvals` is set,
and `nativePermissions` remains refused.

Grok emits a permission request only for actions its permission rules ask
about (on 1.0.112 a `run_terminal_command` writing `.git/hooks/probe-hook`
emits it, while safe commands are auto-approved): explicit approvals govern
the requests Grok emits, not every tool call. Native options are `always-allow`
(`allow_always`), `allow-once` (`allow_once`), `reject-once` (`reject_once`)
and `reject-always` (`reject_always`); `allow_once` selects `allow-once`,
`reject` selects `reject-once` (Grok aborts the turn), `cancel` returns ACP's
`cancelled` outcome and `option` accepts one exact option ID. The request's
`rawInput` (command/description) and options are preserved verbatim through
`approvalOf`. Verified on Grok 1.0.112 with a scripted provider
([vendor](../../sea-trial/vendor/grok-approvals.vendor.test.ts),
[unit](../../tests/grok/grok-approvals.test.ts)).

Grok's `search_replace` names its file with `file_path`, and `use_tool`
wraps MCP arguments in `tool_input`
([shared activity mappings](../spec/record-stream.md#the-rules)). ACP input
preserves the entire JSON object, including tagged `variant` fields and nested
`tool_input`; output text keeps the existing preview limit
([recorded inputs and regression](../../experiments/tool-activity-audit/README.md#follow-up-decisions-and-input-fix)).

Host approval handling uses `SessionOptions.approvals` and
`Session.answerApproval` ([above](#approvals)); there is no generic client-tool
callback (**unexposed**), and per-session MCP servers are
[below](#session-mcp-servers). Passing no MCP servers and disabling client
filesystem methods does not disable every vendor-configured tool.

### Session MCP servers

When a host attaches a `serveMcpTools` entry, OAR waits during open for both
`_x.ai/mcp_initialized` and a `_x.ai/mcp/server_status` report with
`status: "ready"` for every served server on that session. Grok emits
`_x.ai/mcp/server_status` asynchronously (either before or after
`_x.ai/mcp_initialized`, observed on 1.0.70 and 1.0.92 for both `session/new`
and `session/resume`, including empty-tool servers), so waiting for both
prevents a fast-failing server from slipping past `_x.ai/mcp_initialized`. Discovery
shares the opening method's deadline (30 seconds on `session/new` and
`session/resume`, 60 seconds on `session/load`). A named non-ready terminal
status for a served server (`unavailable`, `needsauth`/`needs_auth`;
`initializing` is non-terminal) rejects the open with Grok's reason (for
example, `handshake_failed`). An unavailable optional server can coexist with
a working served server.

Grok 1.0.70 and 1.0.92 reported a server `ready` when its HTTP handshake
finished, before its catalog arrived. In a local provider control that held
`tools/list` for 6.5 seconds, an immediate first-turn `use_tool` on 1.0.70
missed the host handler. After the session-wide completion the handler ran
and its result reached the provider. A working in-process server normally
answers immediately. The session-wide signal covers every server together
and cannot certify an individual catalog: when a test server injected a
list error after its handshake, the aggregate still counted a second server's
tool. OAR's [served server](../../packages/oar/src/mcp/serve-tools.ts)
always answers an authenticated `tools/list` from its current in-memory
catalog, including the empty catalog.

`SessionOptions.mcpServers` is ACP's `mcpServers` on `session/new`,
`session/resume` and fallback `session/load`, in ACP's `McpServer` shape (stdio `{name, command, args,
env}`, http `{type: "http", name, url, headers}`, `env` and `headers` as
`{name, value}` lists; `args`, `env` and `headers` always sent;
[mapping](../../packages/oar/src/shared/acp/mcp-servers.ts),
[test](../../tests/acp/acp-session-mcp-servers.test.ts)). grok declares
`mcpCapabilities` http and sse, so http entries are sent (to an agent that
declares no http, OAR refuses one with `UnsupportedOptionError`). An empty
or repeated name fails the open before grok starts, and the five reserved
names (`__proto__` and the like), which grok never announces, are an
`UnsupportedOptionError` on `mcpServers`
([refused session options](../spec/runtime-matrix.md#refused-session-options)).
`Runtime.mcpToolsListChanged` is `none`: a running session keeps the tools a
server offered at open, and `use_tool` answers "Tool not found" for one
added later (grok 1.0.52,
[host-served tools](../spec/runtime-matrix.md#host-served-tools)).
Measured on grok 1.0.46 (attachment and resume pass again on 1.0.62,
[2026-10-17](../../experiments/runtime-version-checks/2026-10-17.md#claude-and-grok))
against a scripted provider: fresh `HOME` and `GROK_HOME`, a `config.toml`
custom model `[model.aimock-model]` (`api_backend = "chat_completions"`,
dummy `api_key`) and a dummy `XAI_API_KEY`; `initialize` then offers
`xai.api_key` (the default, which OAR picks) and `grok.com`, so no grok.com
login is involved
([vendor test](../../sea-trial/vendor/mcp-servers-acp.vendor.test.ts),
[harness](../../sea-trial/harness/aimock-acp.ts)):

- grok declares no MCP tool to the model. The model calls a server's tool
  through grok's `use_tool` meta-tool, `{tool_name: "<server>__<tool>",
  tool_input: {...}}` (`search_tool` is offered beside it), so the ACP
  `tool_call` title of every MCP call is `use_tool`. The tool result reached
  the provider as the server wrote it, so the server ran with the entry's
  `env` (stdio) or `headers` (http).
- A resume remembers none: `session/resume` given them spawns the servers
  again and the model called the stdio one; probed, resumed with none,
  nothing is attached.
- On a name clash the session's `echo` wins over the user's `config.toml`
  `[mcp_servers.echo]` (probed: the user's is never spawned), and the user's
  `userecho` is still called. `_x.ai/mcp/list` and
  `_x.ai/mcp/servers_updated` still describe the user's `echo` definition,
  not the one running (probe).
- grok's per-process `--plugin-dir <DIR>` flag (before `stdio`;
  `<DIR>/.grok-plugin/plugin.json` and `<DIR>/.mcp.json`) also attached
  servers in a probe. OAR does not use it, since the ACP param works; a
  host can pass it as a [launch argument](#launch-arguments) (#171).

The credentials reach grok only in the open request's params, which OAR does
not record; a failed open's error is redacted (`[redacted]`). A probe found
the session's values in no notification or answer and not on disk, and the
vendor test asserts no record holds one. grok's MCP notifications carry:
`_x.ai/mcp/servers_updated` the config-file servers only (`[]` with session
servers only), `_x.ai/mcp/init_progress` and `_x.ai/mcp_initialized`
counts, `_x.ai/mcp/server_status` a name, source and status.

**Credential values do not enter records.** Grok 1.0.46 sends the user's
`config.toml` stdio `env` values in `_x.ai/mcp/servers_updated`, even without
session servers. OAR recursively replaces the values of `env`, `headers`, `http_headers` entries and
`bearer_token` / `bearerToken` fields with `[redacted]`, preserving names,
array/map shape and all other fields. The same rule applies to these fields
at any depth in the other registered MCP notifications, independent of container names. It runs before startup buffering
and kernel recording, so `records()`, live `rawEvents()` and replay all see
the redacted form. Grok's configuration and the credentials its servers
receive are unchanged. This credential exception is the only change to
verbatim notification recording; free-form text and fields with other names are unchanged.
Before 0.32.1 OAR recorded these values in plain text; a host that kept such
records rewrites them with `redactRecord`, which applies the same rule
([record stream](../spec/record-stream.md)).

Audit of the public source at `2bdd1d6a`: the
[MCP catalog](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/extensions/mcp.rs)
copies stdio `env` and omits HTTP headers. `server_status` carries state,
reason and optional detail; `init_progress` and `mcp_initialized` carry
counts and timing. `initialize` starts with an empty MCP catalog. No other
registered notification in this audit declares server credential fields.
The source revision is not asserted to match the installed binary. The
[Grok vendor test](../../sea-trial/vendor/grok-mcp-redaction.vendor.test.ts)
reproduces the 1.0.46 leak with a dummy credential, then checks the entire
record stream, live/replayed observations, unchanged config and the MCP
server's credential fingerprint. The
[fixture regression](../../tests/grok/grok-mcp-redaction.test.ts) also covers
HTTP credential shapes and notifications before and after session opening.

### Process ownership, release, installation, and account usage

Native ACP advertises session close. **Mapped:** OAR owns the spawned
process; product sessions are always isolated
([shared launch](#shared-launch-ownership-and-cleanup)). Disposal cancels
active work, attempts `session/close` when advertised (2-second deadline), kills its process, and disposes hosted
terminals. On POSIX the process and each hosted terminal command lead their
own process groups, so OAR's signals reach what they started (a shell line's
children too). The runtime gets SIGTERM, then SIGKILL if it is still running
after a grace period (10 s, or `OAR_KILL_GRACE_MS`), so disposal settles even
when Grok ignores SIGTERM ([test](../../tests/session-dispose.test.ts)); the
SIGKILL, or Grok's exit if that comes first, also takes its descendants that
left its group, read from the process table when the kill begins and before
the SIGKILL (as for [claude](claude.md#process-ownership-environment-installation-and-account-usage));
hosted terminals are SIGKILLed at release and disposal. A terminal still
pending `terminal/wait_for_exit` at disposal is answered `{exitCode: null,
signal: "SIGKILL"}` *after* the `exited` response (the spec keeps late
facts). Disposal does not delete the persistent native session and supplies
resource release, not detached execution or a lease against other
controllers. The environment overlay applies to the child process and to
hosted terminals. A `null` entry removes an inherited variable from both
([environment contract](../spec/runtime-matrix.md#session-environment)).

On Windows, OAR's common ACP session code uses `taskkill /T /F` for disposal and
the abort fallback, so termination reaches the runtime behind its launcher
and its descendants ([test](../../tests/session-dispose.test.ts)).
See [host-exit cleanup and limits](../spec/record-stream.md#the-rules).

Installation uses `OAR_GROK_BIN` alone when non-empty; otherwise it checks PATH and the official script/npm layouts
(`$GROK_BIN_DIR`, `$GROK_HOME/bin`, `~/.grok/bin`), probing with
`grok agent stdio --help`. When none is found, `install` runs xAI's script,
`curl -fsSL https://x.ai/cli/install.sh | bash`
([Grok Build docs](https://docs.x.ai/build/overview); macOS and Linux;
[runtime install](../spec/install.md), [sandbox run](install.md)). OAR uses
that method because its copy is the one `grok update` updates: `grok update
--check --json` reports installer `internal`, where an npm install would be
a second copy. [Account usage](../../packages/oar/src/runtimes/grok/account-usage.ts)
separately opens a connection and queries `_x.ai/billing` (plus
`_x.ai/auth/info` for the email). Identity is optional: its query ends 100 ms
before the overall usage deadline and is skipped if that margin is already
reached; failure or timeout returns billing without email while the owned
process stops in the background. No billing `config` is `unsupported`
`quota_unavailable`; a config that carries none of `creditUsagePercent`,
`used` and `monthlyLimit` reads as zero usage, as grok's own `/usage` shows it
(1.0.46, an unused account; [account usage](../spec/account-usage.md),
[test](../../tests/grok/grok-account-usage-reader.test.ts)). Account quota,
prompt billing, and context occupancy are distinct APIs and measurements.
[Installation](../../packages/oar/src/runtimes/grok/installation.ts),
[install](../../packages/oar/src/runtimes/grok/install.ts).

Grok updates itself by default. Launched from `~/.grok/bin`, as the script
install puts it, `grok agent stdio` (OAR's own launch) checks for a release
and silently repoints the link (a sandboxed 1.0.44 became 1.0.46 within 40
seconds of an idle launch, 2026-10-01), so a grok session can start on a
different version than `installation()` reported. `GROK_DISABLE_AUTOUPDATER=1`
or `[cli] auto_update = false` stop it; an explicit `grok update` ignores
both. **Not mapped:** OAR passes neither, so the user's setting decides.
`checkUpdate` reads `grok update --check --json` and `upgrade` runs
`grok update` ([runtime updates](../spec/update.md)).

## Verification and open gaps

[`experiments/live-contract.ts grok`](../../experiments/live-contract.ts)
runs thirteen scenarios on a real SuperGrok login through the public
Session API, from a scratch cwd under `/tmp` (yolo mode edits files); the
claims cited as `live-contract/<id>` come from it. [`grok-wire-tap.ts`](../../experiments/grok-wire-tap.ts)
compares the raw wire with the stream (which frames reach records; two
notification methods; lineage shape; per-prompt ledgers). The battery's
voyage recorder can write a late record (the post-`exited` terminal answer
above) into the next scenario's log: a recorder hazard, not a stream one.

[ACP session tests](../../tests/acp/acp-session.test.ts) and
[model/usage tests](../../tests/acp/acp-session-model-usage.test.ts) use a fake
agent for the record skeleton of a tool turn, busy/queue behavior, toApp
permission records, prompt-error versus process-exit
ends, resume identity, child-session records, extension-notification graph
edges, and model readback. [Grok wire-shape tests](../../tests/acp/acp-grok-wire-shapes.test.ts)
replay the 1.0.25 frames (fixture [`fake-acp-grok.mjs`](../../tests/fixtures/fake-acp-grok.mjs)):
nested snake_case lineage → graph edge, the envelope-parent
`subagent_finished`, never-fabricated lineage, listed versus unlisted vendor
methods, and per-prompt ledgers accumulating into `usage()`. [Terminal tests](../../tests/acp/acp-terminal.test.ts)
cover shell compatibility, truncation, and cleanup. [Login tests](../../tests/login/grok-login.test.ts)
cover device-code auth, status, and logout against a fake CLI, and
[app-request tests](../../tests/app-requests.test.ts) classify the recorded
1.0.5 prompt requests. The [CI behavior matrix](../../.github/workflows/ci.yml)
also runs Grok against a local scripted provider on Linux, and daily
[platform-matrix.yml](../../.github/workflows/platform-matrix.yml) runs it on
macOS. Windows runs in
the separate [main-push observation workflow](../../.github/workflows/acp-windows.yml):
intermittent startup or MCP timeouts remain unexplained and do not gate PRs.

Open gaps: grok 1.0.41 pushes `_x.ai/session/setup {method: "session/new",
phase: "model_switch", sessionId}` while opening (seen 2026-09-29 below the
SDK), a vendor method not in `GROK_EXTENSION_NOTIFICATIONS`, so the SDK
drops it before the stream; concurrent children; cancellation with
background children (`will_wake`, `task_backgrounded`, `task_completed`);
usage across compaction; concurrent same-ID controllers, cross-process live
attachment and load-fallback code effects; the `skills-reload` response's
payload; the [sym]-only vendor methods; [session MCP
servers](#session-mcp-servers) on a real login and model (measured against
a scripted provider only; their vendor test and the shared behavior suite
run in CI with `OAR_TEST=grok-aimock`, using the [accepted Grok pin](../../.github/runtime-versions.json);
[scope and evidence](../../experiments/acp-ci-2026-10-29.md)). Design should distinguish restoring
context, replaying observations, and adopting live execution; the Session
OAR returns does not imply all three.

## Disallowed tools

`SessionOptions.disallowedTools` is refused before launch and declared in
`refusedSessionOptions`. Grok 1.0.46's top-level CLI offers
`--disallowed-tools`, but `Command::Agent` / `run_agent_command` does not
forward those overrides into `agent stdio`; `grok agent --help` on 1.0.52
lists no tool-denylist argument
([October 13 report](../../experiments/runtime-version-checks/2026-10-13.md#grok-1052)).
Its `--agent-profile` and ACP
`_meta.agentProfile` can replace the selected native agent definition;
OAR does not replace the user's harness merely to change tool selection.

Evidence and verification limits: [tool-denial audit](../../experiments/disallowed-tools-2026-10-08.md).

## Launch arguments

`SessionOptions.launchArgs` go before `stdio`: `grok agent [OPTIONS] stdio [OPTIONS]` takes the agent's options (`--model`, `--agent-profile`, `--plugin-dir`) before `stdio`, which itself takes only `--debug` and `--leader-socket`. Except for `--always-approve`, `--yolo` and `--permission-mode` when `SessionOptions.approvals` is set, OAR passes them unchecked and never records them; give them again on resume. See [launch arguments](../spec/runtime-matrix.md#launch-arguments).

## Additional directories

A non-empty `SessionOptions.additionalDirectories` is declared refused and
fails before launch. Grok 1.0.50 advertises no ACP additional-directory
capability; its source ignores imported Claude `additionalDirectories`,
and its resume path rejects the ACP field. OAR does not invent workspace
scope by appending paths to the prompt.

[Evidence and verification limits](../../experiments/additional-directories-2026-10-11.md).

## Structured output

`SessionOptions.outputSchema` supplies the native ACP extension
`session/prompt._meta.outputSchema`. OAR includes it on every prompt, held
queue drain and beside its own `_meta.promptId`; a steer (`_x.ai/interject`)
has no schema field and joins the running turn under that turn's schema. Pass
it again on resume. It is a request setting, with no guarantee for autonomous work
that runs without an OAR prompt request.

Grok 1.0.50 validates the output natively. A successful prompt answer carries
`_meta.structuredOutput`, which OAR passes unchanged to the completed
`TurnOutcome.structuredOutput`. Invalid values or schemas instead carry
`_meta.structuredOutputError`, even with `stopReason: "end_turn"`; OAR records
a failed turn (`failure: "output_schema"`) with that native reason and no
structured value ([failure classes](../spec/runtime-matrix.md#the-mapping)). A cancelled answer remains aborted. OAR neither validates the result
nor parses message text into a value. Raw prompt answers are retained, and
`promptAndWait`, status and SessionView preserve the same outcome on replay.

Verified with the native binary (1.0.50; the regression passes again on
1.0.52, [October 13 report](../../experiments/runtime-version-checks/2026-10-13.md#grok-1052))
and a local scripted provider: new and cold resumed sessions, steer, queued
input, wrong-typed output and malformed schema.
[Evidence and regressions](../../experiments/structured-output-2026-10-11.md).

## User configuration

`userConfiguration: "exclude"` is declared refused with
`UnsupportedOptionError` before opening a session. This adapter has no
verified separation of user configuration from native login and session
history. Omission and `"include"` retain existing behavior. See the
[shared contract](../spec/runtime-matrix.md#user-configuration).

## Orientation query costs

`listModels()` starts an ACP process, initializes and authenticates it,
and calls the native `_x.ai/models/list` extension. Authentication and catalog
reads can use the network; workspace configuration is loaded, but no model
prompt is submitted. `authStatus` runs `grok models` and can start a
read-only ACP identity query after a signed-out result. Local-depth
orientation skips this account read ([login](#login)).

## Reader environment

Installation, model listing, auth status, login, logout, usage and inventory
queries accept the session-style `env` overlay. Discovery uses its installation directory
variables and home fallback; native ACP queries use the same environment.
See [reader environments](../spec/orientation.md#environment).

## Native task control

In a scripted Grok 1.0.92 foreground spawn, the parent
`_x.ai/session_notification` carried `subagent_spawned.model` and
`child_session_id`. OAR exposes the selected model as `task_started.model`
on that parent frame. The child's text and usage frames in this run supplied
no separate model selection. [Native effective model at spawn](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/agent/subagent/handle_request.rs#L1049-L1063)

The parent's `_x.ai/session_notification` stream reports
`subagent_spawned` and `subagent_finished`; OAR maps these to `task_started`
(type agent) and `task_ended` (completed, failed or stopped), keyed by
`subagent_id`, without moving them onto the child envelope. A start retains
explicit `child_session_id`, native type and description. Graph and token
ownership rules are unchanged. Grok 1.0.77 continued a child model call after
a `session/cancel` notification named that child, so `stopTask` is absent;
parent cancellation is a different operation and is not used as a substitute.

On Grok 1.0.100, background shell commands (`run_terminal_command`) and
monitors (`monitor`) report lifecycle transitions on `_x.ai/task_backgrounded`
(`update.sessionUpdate: "task_backgrounded"`) and `_x.ai/task_completed`
(`update.sessionUpdate: "task_completed"`). OAR maps `task_backgrounded` to
`task_started` (`taskType: "shell"`, `nativeType: "monitor"` when
`monitor_description` is present and `"bash"` otherwise, `background: true`,
plus `description` and `toolCallId`) and `task_completed` (keyed by
`task_snapshot.task_id`) to `task_ended` (`stopped` when `explicitly_killed`
is true, `completed` when `exit_code === 0`, otherwise `failed`, plus
`outputFile` when present). Replayed frames (`_meta.isReplay: true`) and
`background_tasks` snapshots are ignored. Verified live against Grok 1.0.100
with a scripted provider in
[grok-background-tasks.vendor.test.ts](../../sea-trial/vendor/grok-background-tasks.vendor.test.ts).

[Native evidence and reproducible probes](../../experiments/task-controls/README.md).

### Independent skill provenance

Skill `scope` maps bundled → builtin, user/project unchanged and
server/plugin/configToml → other. Tagged plugin `plugin_name` is retained as
`plugin`; raw source type and path remain unchanged. Unknown source types do
not gain a scope. Native `userInvocable` booleans are preserved, including false;
missing flags remain absent. See [skill provenance](../spec/inventory.md#skill-provenance).

## Failures

Measured on Grok **1.0.46** and **1.0.77** against a scripted OpenAI provider
([failure evidence](../spec/runtime-matrix.md#failure-evidence),
[classifier](../../packages/oar/src/runtimes/grok/failure.ts)).

| cause | what Grok reports | oar |
|---|---|---|
| missing login | open `-32000` "Authentication required", `data` "no auth method id provided" | `RuntimeFailureError` (`auth`) |
| invalid key | `retry_state {type: failed, error_type: auth}`, `turn_completed.stop_reason: error`, prompt `-32603` | `auth` |
| unknown model | open `-32602` "Invalid params", `data` "unknown model id" | `RuntimeFailureError` (`model_unavailable`) |
| unentitled model (404) | `retry_state {failed, api}`, prompt `-32603` | `provider` |
| rate limited, usage limit (429) | `retry_state {retrying, rate_limited}` then `{exhausted, is_rate_limited: true}`, `stop_reason: rate_limit`, prompt `-32003` "Rate limited", `data` "API error (status 429 ...): ..." | `quota` or `billing` when Grok's free-usage code or provider error type names one (`insufficient_quota`, `credit_balance_exhausted`), else `rate_limited`, status 429 |
| billing (402, 1.0.77) | `retry_state {failed, api}`, prompt `-32603` with `data {message: "API error (status 402 Payment Required): ...", http_status: 402}` | `billing`, status 402 |
| server error, overloaded | `retry_state {retrying, api}` up to `max_retries: 15`: no turn end within 150 s | none within 150 s (`api` -> `provider` once exhausted) |
| oversized context | `retry_state {failed, context_length}`, prompt `-32603` | `input_too_large` |

No `resetsAt` is reported.
