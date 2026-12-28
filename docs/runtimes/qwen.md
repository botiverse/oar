# Qwen Code

Qwen owns a process, a persisted conversation UUID and a sequence of turns.
OAR sessions use the native CLI's bidirectional SDK channel:
`qwen --input-format stream-json --output-format stream-json --channel=SDK`.
The first stdin frame is a control `initialize` request. A user frame first
would select direct mode and disable the control dispatcher. Provider setup
uses separate, short-lived ACP processes described below.

Baseline: npm `@qwen-code/qwen-code` **0.26.0**, published source
[`ac97ce7a`](https://github.com/QwenLM/qwen-code/tree/ac97ce7a70d9b2ea5d62b357e3d9b0851423afc9),
observed on Linux with a local scripted OpenAI provider on 2026-10-23.
The source's `packages/cli/src/nonInteractive/session.ts` and
`control/controllers/systemController.ts` define this interface.

The 2026-11-18 Linux check used npm **0.28.0**. Qwen reported
measured context usage on fresh and resumed turns. OAR model listing returned
`unauthenticated` with no auth type selected and returned the native catalog
with a settings-backed provider. See the [context usage](../../experiments/qwen-native/context-usage-2026-11-18.md)
and [model listing](../../experiments/qwen-native/model-auth-2026-11-18.md) results.
The [0.27.4 check](../../experiments/runtime-version-checks/2026-11-15.md#qwen-0274)
passed 21 native vendor tests and 16 applicable behavior cases. It also covers
the snapshot-id and extension-store limits and fourteen provider-preset
credential variables.

## OAR mapping

Qwen applies a five-second default discovery deadline to HTTP MCP servers.
On Linux with 0.27.4 and 0.28.3, a `serveMcpTools` list held for three seconds
was reported connected in `system/init`, and the first model request offered
the tool. Holding the same list for 6.5 seconds produced `disconnected` and
a first request without the tool. A local served server normally responds
immediately; the long hold exceeded Qwen's
[native HTTP discovery budget](https://github.com/QwenLM/qwen-code/blob/f35dde84157f992bc324c0a3f59b1119344a683d/packages/core/src/tools/mcp-discovery-timeout.ts).

`qwenRuntime` is in `defaultRuntimes` and available separately from
`@botiverse/oar/runtimes/qwen`. Install the vendor executable with
`npm install -g @qwen-code/qwen-code`; `OAR_QWEN_BIN` selects another copy.
The npm CLI requires Node 22 or newer; the official standalone archive bundles
its runtime. OAR itself requires Node 24 or newer.

| Surface | Mapping and limits |
|---|---|
| Open / resume | New UUID via `--session-id`; existing UUID via `--resume`, never both. Native history is restored, but OAR starts a fresh record stream and does not replay old frames. Use the same HOME and project directory. |
| Prompt | Native user envelope on stdin; acceptance means OAR wrote it, not native execution. Each root `system/init` establishes activity; the native `result` ends that turn. |
| Queue / withdraw | OAR holds input until the active result, so pending input can be withdrawn. Native busy writes become an irreversible native queue; OAR does not use them. No `steer` member, `queue.durable: false`. |
| Abort | `interrupt` control request and its matched native reply; completion still comes from `result`. Abort fallback terminates an unresponsive process. |
| Dispose | Idle sessions close stdin and allow up to five seconds for native cleanup, then terminate the process tree. Active turns are terminated with their process tree. No synthetic completion is reported. |
| Model | Optional `--model`; readback is the model in each native `system/init`, never the requested selector echoed back. |
| Effort | Optional `initialize.effort`. Open requires `effort_status` to name the requested level with `applied: true`, `override: null`. Without a report it remains null. No model-name-based effort table. |
| Models | `initialize`, then `get_available_models`, without a prompt. Native ids, labels and explicit reasoning menus are projected. Native's missing-auth-type startup result maps to `unauthenticated`. Environment-only model configuration can produce an empty catalog; OAR does not invent an entry. |
| Instructions / directories | `--system-prompt`, `--append-system-prompt`, `--include-directories`. Additional directories are resolved against the session cwd. |
| Tool denial | Native `--exclude-tools`; matching and aliases are Qwen's. |
| Effective tools | Native `system/init.tools` through the shared stream-json init fold; a well-formed list of non-empty names becomes a `tools` event and `Session.tools()` folds the latest root report (`null` before any report, `[]` when none are offered; child reports do not change the root). |
| MCP | Per-session `initialize.mcpServers`: stdio command/args/env or streamable HTTP `httpUrl`/headers. Pass again on resume. Credentials do not enter the Qwen command line or OAR records. |
| Tool-call ids | Native ids as Qwen records them, which can differ from the provider's raw ids; see [Tool-call ids](#tool-call-ids). |
| Permissions | With approvals omitted, OAR uses native `--approval-mode yolo` and preserves its automatic allow behavior. `approvals: "host"` or `"decline"` uses Qwen's verified `--approval-mode default`. Host mode holds tool permissions for `Session.answerApproval`, while decline mode sends a native deny. Both policies deny unhandled `AskUserQuestion` callbacks immediately. These policies require Qwen 0.26.0 or later. |
| Images | Rejected before input submission; `images: false`. |
| Structured output | Refused with `UnsupportedOptionError`: native 0.26.0 explicitly disallows `--json-schema` with stream-json input. No adapter emulation. |
| Install | Official standalone installer on macOS/Linux, checksum verification by the vendor script, with `--method standalone --no-modify-path`. No npm fallback or shell-profile change. Windows returns unsupported with the official PowerShell instructions. |
| Login / provider setup | No runtime `login` member or browser flow; native `qwen auth` was removed. `createQwenProviderAuth` drives native ACP provider list/connect. Environment configuration also remains available. |
| Authentication status | Local user/system credential presence only. Configured or indeterminate sources return `unknown`; none in scope returns `logged_out` with setup guidance and a workspace caveat. No credential validation, native process, network request or write. |
| Native memory | `SessionOptions.nativeMemoryDefault: "off"` on `0.26.0+` lowers Qwen's system-defaults layer via a private `QWEN_CODE_SYSTEM_DEFAULTS_PATH` temp copy; user, workspace and system settings still override it. `Session.capabilities.nativeMemory` reads back the effective state ([details](#native-memory-default)). |
| Other surfaces | `fork`, `serviceTier`, `name`, `goals`, `endTurnProcessesOnAbort`, and the remaining options in `Runtime.refusedSessionOptions` are refused; `launchArgs` cannot override the protocol, session-identity, approval-mode (or `--allowed-tools` when `approvals` is set), model, system-prompt, output-schema or `--` flags OAR owns (including `--flag=value`, attached short flags and camelCase aliases; see [options.ts](../../packages/oar/src/runtimes/qwen/options.ts)). No account quota, command/MCP/tool inventory, updater, live configure or context breakdown mapping. Skill discovery uses the independent native query described below. |

On resume, pass `systemPrompt` and `appendSystemPrompt` again to retain or
replace them (`resumedSessionOptions`: provided `immediate`, omitted `default`).
Qwen 0.26.5 applies new values; omitting them does not restore the saved
conversation's previous overrides
([raw-request regression](../../sea-trial/vendor/resume-fresh-prompts.vendor.test.ts)).

The install plan checks writes to both the executable directory and the library
parent (the installer stages and replaces the library there). Discovery and
permission checks honor the vendor's `QWEN_INSTALL_ROOT`,
`QWEN_INSTALL_LIB_PARENT`, `QWEN_INSTALL_LIB_DIR` and `QWEN_INSTALL_BIN_DIR`.
Without overrides, installation uses `~/.local/lib/qwen-code` and
`~/.local/bin/qwen`. OAR discovers this executable immediately without editing
PATH. The vendor may print a PATH recommendation; OAR does not apply it.

Install evidence (Linux, 0.26.0, 2026-10-23): in a sandbox with an empty HOME
and no Qwen on PATH, OAR's actual `install()` ran the official installer,
`installation()` found the executable outside PATH, a sentinel `.bashrc`
remained byte-for-byte unchanged, and a second `install()` reported
`already_installed`. No authentication or model request was performed. The
same check passed with 0.26.1 ([2026-10-25](../../experiments/runtime-version-checks/2026-10-25.md#qwen-0261)).
This is Linux installation evidence, not a macOS or Windows installation claim.

Discovery uses one `--version` query, without a preceding `--help` process.
A timed-out executable remains a probe failure, never `not_found`.
The [installation probe](../../experiments/qwen-native/installation.ts) compared
both commands in three fresh homes and again in each same home (Linux, 0.26.0):

| Install | `--version` cold / warm | `--help` cold / warm |
|---|---|---|
| Standalone | 49 to 78 ms / 50 to 52 ms | 104 to 123 ms / 104 to 114 ms |
| npm | 100 to 186 ms / 65 to 162 ms | 119 to 263 ms / 102 to 142 ms |

The npm ranges overlap, but one version query avoids a second process
regardless. Neither command created `.qwen` in these homes. These measurements
do not establish startup times under concurrent CI load.

Qwen emits `stream_event`, assistant, tool-result user and result messages
without Claude's `command_lifecycle` acknowledgements. The shared stream-json
fold uses a separate no-lifecycle policy: native init starts the sole submitted
input, and no Claude acknowledgement sets are populated. It preserves native
frames and uses `parent_tool_use_id` for attributed child activity. This is
attribution within a conversation, not a graph of independent child sessions.

Qwen can append an auto-memory reminder to its provider request after a tool
result. In the observed 0.26.0 SDK output, that reminder is not emitted at all;
the native `user` frame contains only `tool_result`. OAR preserves this frame
and projects the tool result, with no `user_message` or host `inputId`. Text
alongside a tool result or in a separate non-replay runtime user frame is also
retained only in the native frame. The provider request is probe evidence,
not an additional OAR input or record.

### Native memory default

`SessionOptions.nativeMemoryDefault: "off"` lowers Qwen's lowest settings
layer (system defaults), so explicit user, workspace or system settings still
win. OAR never edits the real file. It launches Qwen against a private merged
copy with Qwen's memory features off, passed in
`QWEN_CODE_SYSTEM_DEFAULTS_PATH`, and removes that copy when the child ends.
The option is refused before launch below Qwen 0.26.0 or when the version
cannot be read. A malformed existing system-defaults file fails the open; it
is not ignored.

`Session.capabilities.nativeMemory` is computed at open from the same settings
layers, without waiting for Qwen. It is `"on"` while any memory feature stays
enabled. Absent means unknown, never `"off"`. OAR omits it below 0.26.0, and
whenever something it does not model could change the answer: an unreadable
settings layer, folder trust with workspace memory keys, sandbox settings, or
certain Qwen environment variables or `launchArgs` flags. The layer order,
keys, variables and flags are in
[native-memory.ts](../../packages/oar/src/runtimes/qwen/native-memory.ts); the
version gate is `qwenNativeMemoryRefusal` in
[options.ts](../../packages/oar/src/runtimes/qwen/options.ts).

Live scripted-provider evidence on Linux with Qwen 0.26.0 covers default-off
suppression of memory injection and background extraction, a user setting
overriding the default (reports `"on"`), an existing defaults path being
preserved, and cleanup of the temporary directory
([vendor test](../../sea-trial/vendor/qwen-native-memory.vendor.test.ts),
[unit tests](../../tests/qwen/native-memory.test.ts)).

### Held queue ownership

`queue()` records acceptance with `queued: "adapter"`; dispatch is a separate
prompt request with `carries: [originalInputId]` (the queue request id when no
input id exists) that keeps the original native input UUID and answers only
that new request (the original queue response stays unchanged), so views
show one logical input
([record contracts](../spec/record-stream.md#record-contracts)). Status stays
running until dispatch, including for synchronous terminal observers, so a new
prompt cannot overtake the FIFO; withdrawal works until dispatch begins. A
thrown transport write is not a native refusal: the input stays held and
withdrawable, without automatic retry
([record and replay tests](../../tests/adapter-held-queues.test.ts),
[transport boundary tests](../../tests/adapter-held-queue-boundaries.test.ts),
controlled processes with the runtime's actual projection dialect).

### Streamed block snapshots

With **0.26.3** through **0.26.5**, and again in **0.27.0** through **0.27.4**, a response
containing thinking followed by text emits one `message_start`, reuses
content-block index 0, and follows each `content_block_stop` with a
single-block `assistant` snapshot. The text
deltas still carry the initial message identity, but the text snapshot gets
a different `message.id`. Requiring equal ids therefore repeats the answer.
OAR identifies these snapshots by the stopped block's position and type in
the same agent's current stream, consumes that boundary once, and emits no
second copy of already streamed text or thinking. Text equality does not
establish identity. A new block or message and the turn result invalidate
the pending boundary; unstreamed final content is still projected. Native
frames and their original ids remain unchanged in the record stream.

The [dated investigation](../../experiments/qwen-native/reply-text-2026-10-29.md)
records the native sequence, real Token Plan observations, regressions and
an upstream issue draft. This handles the observed SDK-channel sequence;
it does not assert that every provider emits thinking or rewrite Qwen's ids.

[Upstream PR #16586](https://github.com/QwenLM/qwen-code/pull/16586) proposes
one message id and continuous thinking/text block indices. It is still
unmerged as of November 15 and is not present in the verified 0.27.4 sequence
([upstream watch](../../experiments/runtime-version-checks/2026-11-15.md#upstream-watch)).
Its review flags tool blocks that may reuse indices under the proposed
shared id; that is an upstream review finding, not a released-version result.
After a stable release includes the final fix, verify thinking, text and
tool-call transitions together, including repeated indices and snapshot
association. The compatibility rule remains for older versions.

### Tool-call ids

Qwen normalizes provider tool-call ids (`normalizeModelToolCallIds` in the
published 0.26.1 through 0.26.5 bundles). An id already in session history becomes `<id>__qwen_dup_N`; a missing id becomes a generated
`call_qwen_N`. Recorded tool-call ids can therefore differ from the model's
raw ids. OAR preserves each native id and result.

Separately, replay protection (`isReplayOfHandledToolCall`) compares the
original provider id, tool name and arguments with handled calls. Reusing a
provider id with the same tool name and arguments means the tool is not
executed and an error tool result is emitted, even if the turn later
succeeds. Compatible endpoints that reuse ids such as `call_0` can therefore
suppress a legitimate later repeat, such as reading the same file again.
Reused ids with different arguments can execute under the renamed id.

Same-response duplicate ids depend on the incoming OpenAI stream. Qwen merges
argument buffers by id when two streamed calls reuse that id. If the
arguments arrive as separate fragments, Qwen fails the turn with a native
`malformed tool call` before any tool lifecycle and executes no tools. Only
arguments complete in one delta reach deduplication, which drops the
duplicate and leaves one lifecycle per retained call.

Evidence (Linux, 0.26.5, 2026-11-01): the
[tool-id vendor controls](../../sea-trial/vendor/qwen-tool-ids.vendor.test.ts)
cover a reused id across resume with different and identical arguments, and
both same-response layouts; CI also runs them on macOS and Windows. They
deliberately inject duplicate ids but assert the actual outgoing fragment
layout against the [OpenAI streaming format](https://developers.openai.com/api/docs/guides/function-calling#streaming):
each call has its own index, id/name appear only in its first delta, and
later deltas carry that index and argument fragments. Both outcomes are
asserted separately; the fragmented failure is not evidence of successful
deduplication. Failure artifacts retain the outgoing SSE alongside provider
requests and OAR records. The
[daily evidence](../../experiments/runtime-version-checks/2026-11-01.md#qwen-0265)
retains the initial fixture failures, corrected controls and a correction
to the October 25 MCP observations. Both mechanisms predate 0.26.5.

## Provider setup

`createQwenProviderAuth(installation, { cwd?, env?, timeoutMs? })` is an async
factory exported by the root and `@botiverse/oar/runtimes/qwen`. It returns
`listProviders()` and `connect(options)`, not the Pi facade's OAuth, logout
or credential-status methods: Qwen's native extensions expose none of those.
For each operation OAR starts `qwen --acp`, initializes it, sends one ACP
provider request, then terminates its process tree and awaits exit. No conversation or
prompt is created. The default 30-second total budget covers initialization
and the request; bounded process cleanup follows. The factory itself starts
no process. `cwd` defaults to the host's directory; `env` has the same overlay
semantics as sessions. Calls are not serialized; hosts own concurrent writes.

`listProviders()` forwards `qwen/providers/list`. Its ids, labels, protocol and
additional native UI metadata are retained. `existingConfig` is **Qwen's own
settings-file configuration**, including its original fields. It excludes
process environment variables, `.env` and `security.auth.apiKey`, and depends
on the launch directory. It can exist with model entries and no key; even
`hasApiKey: true` says only that settings contain a key, not that a provider
accepts it. Absence is not logout. Use `qwenRuntime.authStatus` for the broader
local credential observation, which is also not a remote authentication test.
The ACP process may perform Qwen's ordinary startup work; this reader is not
the `localOnly` auth-status implementation.

`connect({ providerId, apiKey?, baseUrl?, protocol?, wireApi?, modelIds?,
scope? })` forwards `qwen/providers/connect`. Protocols are `openai`,
`anthropic` or `gemini`; OpenAI wire choices are `chat-completions` or
`responses`. Qwen validates whether a preset accepts each choice. Omitting
`apiKey` lets Qwen reuse its stored key when possible. Scope is `user` or
`workspace`; omitting it leaves the destination to Qwen. **0.26.2 probes wrote
to user settings when scope was omitted**; that is not an OAR default.
Qwen owns validation and writes through its native install plan. OAR never
edits settings files or clears credentials before connecting.

**A successful connect confirms configuration only.** OAR passes a supplied
key to Qwen on ACP stdin and keeps it out of argv and added environment
variables. Qwen stores the key in native settings. Workspace scope therefore
writes a credential into the workspace. OAR suppresses stderr even with
`OAR_CHILD_STDERR=inherit` and creates no record stream for these calls.

**Qwen itself can send authenticated HTTP requests before any prompt.**
In the Linux loopback [comparison](../../experiments/runtime-version-checks/2026-12-15.md#qwen-local-provider-requests),
0.30.1 made zero HTTP requests during setup, model listing and session open.
With the same custom OpenAI-compatible provider, 0.30.2 and 0.30.3 sent
`GET /v1/models` and `GET /props`, both with an `Authorization` header.
0.31.0 still does; its source limits the reads to a provider on a private
host, where it looks for the model's context window.
The endpoint returned 401 to every GET. Both initial configuration and
reconnection still succeeded, so neither result establishes key validity.
The probes also ran during `listProviders()`, `listModels()` and session open.
Among these checks, only `qwenRuntime.authStatus` guarantees
a local check. It reports user and system credential presence without
contacting the provider.

Failures throw `QwenProviderAuthError`. `kind: "native"` preserves Qwen's
numeric ACP `code` (observed `-32602` for invalid parameters and `-32603` for
a failed settings write). Raw native messages, data and causes are omitted
because they can contain a supplied or previously stored key. Transport
failures have `timeout`, `process_exited` or `launch_failed`; malformed result
payloads have `invalid_response`. Unsolicited or invalid envelopes are
discarded before the SDK can log them; without a valid response the request
times out. A timeout or lost reply can leave an unknown write outcome. OAR
neither retries connect nor promises to roll back Qwen's writes.

Evidence: [source and isolated probes](../../experiments/qwen-provider-auth/README.md)
on Qwen **0.26.2**, Linux, 2026-10-28; three native facade regressions also
cover metadata scope, user/workspace writes and key reuse across processes.
No real account or model tokens were used in those 0.26.2 probes.

Real-account check (Linux, **0.26.3**, 2026-10-29): with a Model Studio
Singapore Token Plan key, two runs passed provider discovery, configuration,
configuration readback, model listing and a completed model turn. The native
provider is `token-plan`, region `ap-southeast-1`, endpoint
`https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`,
model `qwen3.7-plus`. The connect reply omitted `baseUrl`; a second
`listProviders()` confirmed the persisted address. `authStatus` moved from
`logged_out` to `unknown`, as designed for local credential presence.
Those two runs exposed the duplicated answer described above; a third run
with OAR's snapshot handling passed end to end: the reply was exactly the
expected 22-character marker, without duplication, and reasoning remained
separate. That run used 21,971 input and
230 output tokens; processes and the private HOME were cleaned up. The
[portable probe](../../experiments/qwen-native/token-plan-real.ts) keeps the
key on the executing machine and reports only fixed configuration labels,
status, usage numbers and content-free text checks.

## Usage and failures

`result.usage` is cumulative over the entire native conversation, including
restored history and auxiliary model work. Cache reads are already included
in input. For a fresh conversation OAR exposes that cumulative total without
assigning all of it to the root agent. On resume, **`usage().total` remains
null for the entire resumed session**, even after new turns complete: 0.26.0
exposes no pre-resume session-total baseline to subtract from cumulative
`result.usage`. `get_usage_info` is a global daily dashboard, and
`get_context_usage` measures context occupancy; neither is a baseline. The raw
native totals remain in the record stream. The first resumed result is not
subtracted as a baseline, because that would lose the first new turn's spend.

### Current context

When initialization advertises `can_get_context_usage`, OAR sends
`get_context_usage` with `show_details: false` after each non-aborted root
`result`, before emitting `turn_ended` or writing the next queued prompt.
The native request and correlated response are recorded. The response supplies
`usage.context`, folded by `contextUsage()`, on fresh and resumed sessions.
It is separate from the cumulative session total above.

`totalTokens` is used only when native `isEstimated` is false;
`contextWindowSize` supplies the window and their ratio supplies percent.
A native estimated or missing count becomes `tokens: null`, with a known
window preserved. In particular, native zero with `isEstimated: true`
before the first model response is unknown, not an empty context.
OAR does not sum Qwen's estimated category breakdown or cumulative input.

The optional readback is bounded at one second. A missing capability,
refusal, malformed reply, timeout, abort or process exit supplies no new
context count. `contextUsage()` retains its last recorded reading, or null
if none exists; late replies are retained as raw frames without updating
context for a later turn. A timed-out readback can leave the previous turn's
value, so the reading is last known and can lag a turn. Disposal resolves a
pending readback.

Qwen 0.28.0 returned measured last-prompt counts on two fresh turns and one
resumed turn. Each measured post-turn query took 2 to 15 ms with no provider
request observed during its window. Its source reads local chat/telemetry
state. Native managed-memory extraction can independently overlap a readback;
the cost regression disables that background feature only in its isolated
fixture and requires exactly one provider request per root turn. The same
adapter control passed on 0.27.4. CI now pins 0.30.1 after the
[three-platform candidate run](https://github.com/botiverse/oar/actions/runs/49481007152).
On 0.30.2 and 0.30.3, the same three turns across two processes produced
eight additional startup GETs. All three `get_context_usage` windows still
had zero provider requests in the [local control](../../experiments/runtime-version-checks/2026-12-15.md#qwen-local-provider-requests).
See [native frames, cost and reproduction](../../experiments/qwen-native/context-usage-2026-11-18.md).

### Turn work and failures

With Qwen 0.26.5 and a scripted provider, each completed ordinary turn also
made a managed-memory extraction request carrying conversation history,
after the main reply but before the native `result`. Empty sessions and a
resume with no new input made no such call; repeating `dispose()` added none.
This is extra model work within the turn, not a request triggered by disposal:
`promptAndWait` waits for it, and the turn's duration and cumulative native
usage include it. Fresh-session OAR usage includes that total; resumed
sessions retain the raw total under the limitation above.

Receiving all reply text therefore does not mean the turn has ended. Disposing
during memory extraction interrupts it through the ordinary active-turn
shutdown path: there is no native `result` or complete OAR usage for that turn,
and a raw assistant frame's partial usage is not the full turn's spend. These
are Linux observations with synthetic replies, not claims about every memory
configuration or provider ([timing and usage controls](../../experiments/qwen-native/memory-2026-11-02.md)).
On 0.27.4, extraction can start after native `result` and overlap context
readback. The 0.26.5 completion and usage timing above is version-specific;
current native results must not be treated as proof that all background
memory work has settled ([current controls](../../experiments/qwen-native/context-usage-2026-11-18.md#background-request-attribution)).

A native result error retains its original message. Unclassified execution
failures remain `unknown`; `error_max_turns` is `limit_reached`, and a result
following an OAR abort is `aborted`. No authentication or quota cause is inferred
from arbitrary text.

Qwen 0.26.5 stream-json exposes manual compression status as assistant text,
so it also appears in OAR's `text_delta`. There is no structural origin field
to distinguish that status from identical model-authored text. Automatic
compression supplies no compression frame on this transport. OAR preserves
the native frames and emits no Qwen `compaction_started` or `compaction_ended`
events; it infers neither from text nor from a submitted command. A user
`compress.toml` can override `/compress` and produce real model output without
compressing, so `manualCompaction` is declared `unsupported`. See the [manual, automatic and overridden-command controls](../../experiments/qwen-compaction-attribution/README.md).

### Extension-store contention

**Finishing one warmup turn does not make shared-HOME concurrency safe.**
Qwen 0.26.0 can return `Extension store is busy` after a successful warmup:
[Windows evidence](https://github.com/botiverse/oar/actions/runs/40012665488/job/120616724695)
and [Linux evidence](https://github.com/botiverse/oar/actions/runs/40017461632/job/120633110675)
include failed first turns from later sessions. Each job ran 19 behavior cases
concurrently, including session and model-list processes, against a shared
HOME. The Linux runner used Ubuntu 24.04.5 with Node 24.21.0; the Windows
runner used Windows Server 2025 with Node 24.22.1. OAR does not retry this
failure. The earlier [cold-start observation](../../experiments/qwen-native/evidence.json)
remains valid but does not establish a warmup workaround. The native vendor
test holds the on-disk lock to reproduce the error deterministically.

Native `initialize` replies before extension initialization finishes, and
its control queries do not establish readiness either. A
[warm-HOME lock probe](../../experiments/qwen-native/lock-lifetime.ts) holds
the lock externally: `initialize` completes (1.65 seconds on 0.26.0, 1.859
seconds on 0.26.5) while the first prompt reaches no provider until the lock
is released. An ordinary later prompt completes with the lock held, which does
not establish that extension refresh operations never acquire it again. The
probe reproduces this on every checked release through 0.27.4 (1,534 ms
`initialize`, [2026-11-15](../../experiments/runtime-version-checks/2026-11-15.md#qwen-0274)).
Upstream's [source analysis](https://github.com/QwenLM/qwen-code/issues/15796#issuecomment-6469876861)
confirms that initialization readiness follows the SDK initialize reply;
it is not a released fix.

On 0.30.2 and 0.30.3 the [lock probe](../../experiments/runtime-version-checks/2026-12-15.md#qwen-local-provider-requests)
counted four metadata GETs by initialization and failed its zero-request
assertion. The vendor case still reported `Extension store is busy` before
any chat POST.

Serializing launches only through the initialize response is insufficient.
Therefore this failure can arrive at the **first prompt**, as
`result/error_during_execution`, after OAR has returned the Session. It ends
that turn as `failed/unknown` with the native message; it is not an
authentication/model classification or a silent wait. The adapter cannot
honestly move it to open without a native readiness signal.

The shared behavior runner disposes every session opened by a case, including
failed cases, before removing fixture directories; without that, the Windows
job above hit `EBUSY` on sessions that had no exit records. That cleanup does
not hide or retry the original extension-lock failure.

Closing an idle process uses EOF so initialization can release its lock; an
immediate hard termination during initialization can leave a stale lock.

### Process startup under concurrent load

On macOS, concurrent cold starts also exceeded the 30-second initialization
bound after each session received a separate HOME. The
[retained macOS job](https://github.com/botiverse/oar/actions/runs/40027351971/job/120666756618)
scheduled 19 behavior cases together; 16 cases reported an `initialize`
timeout. No session opened, so these are timeout observations, not measured
successful startup durations. Separate HOMEs prevent those sessions sharing
the extension store, but do not guarantee timely initialization under load.
The cause is not established: the trace cannot distinguish native startup
work from CI CPU or I/O contention. Hosts should stagger cold starts.

In CI, the Qwen behavior backend runs at most two cases concurrently on
Linux, macOS and Windows. Before those cases, it opens one session in a new
HOME, records initialization and first-turn durations separately, and closes
it. The later cases use different new HOMEs; this is a timing sample, not a
shared-HOME warmup or a retry. Its result and every later session's open time
are retained in the `qwen-aimock/trace.jsonl` artifact. A failed sample fails
the job. Product deadlines, assertions and retries are unchanged. Reproduce
the CI setup with `CI=1 OAR_TEST=qwen-aimock pnpm sea-trial`; outside CI the
suite keeps its normal concurrency unless `OAR_TEST_CONCURRENCY` is supplied.

Model listing uses the same 30-second control-request default as session
opening, since both launch the full native CLI. On 2026-10-23, GitHub Actions
`windows-latest` (Windows Server 2025, `windows-2025-vs2026` image
20261021.278.1, Node 24.22.1) ran 19 behavior cases concurrently against
Qwen 0.26.0 after one warmup turn in that HOME. Most newly launched sessions
opened about 15 to 17 seconds after their cases started; the separate
model-list process failed to answer `initialize` within its former 15-second
default. All other cases passed. These are case-to-open times under
concurrent CI load, not isolated startup benchmarks; the trace does not
identify a lock, CPU or I/O cause.
[First failing job and retained artifact](https://github.com/botiverse/oar/actions/runs/39978507452/job/120499331029).
The Qwen bound accommodates observed native startup instead of making the
test fixture more permissive than the product. For comparison, OAR's CLI
model readers use 15 seconds for Claude and Codex, 10 for Grok, and 30 for
Kimi, Antigravity and OpenCode. Hosts can still pass `listModels(installation, { timeoutMs })` to change the
whole-query deadline (default 30 seconds, covering launch, `initialize`, and
`get_available_models`, with each control request capped by the same bound).
When the deadline expires, OAR aborts the query, kills the owned process tree,
and closes stdin in cleanup; it never retries.
A session open gives `initialize` the same 30 seconds;
`SessionOptions.openReadbackTimeoutMs` replaces that limit
([opening readback budget](../spec/runtime-matrix.md#opening-readback-budget)).

When no authentication type is selected, native Qwen emits a structured
zero-turn error result before answering `initialize`, then exits. Model listing
recognizes that exact root startup refusal and returns `unauthenticated` with
setup guidance. The exact English refusal was checked on 0.26.0, 0.27.4 and
0.28.0; a changed message remains an error until verified. Other startup
failures are not relabeled, and a successful
empty catalog remains `ok`. This is an authentication boundary, not a version
floor: configured catalogs work on 0.26.0, 0.27.4 and 0.28.0
([native controls](../../experiments/qwen-native/model-auth-2026-11-18.md)).

## Evidence and verification

- [Direct native probe](../../experiments/qwen-native/README.md): initialization,
  two prompts, resume, cumulative usage, actual MCP call, permission reply and
  interrupt. New and resumed MCP calls use different ids, and both actual echo
  results are asserted. Uses a temporary HOME, local provider and synthetic
  credentials.
- [Native vendor tests](../../sea-trial/vendor/qwen.vendor.test.ts): fresh/resume
  counts, model menu and effort, MCP stdio/HTTP credential delivery, instructions,
  tool denial, missing resume and native extension-lock failure. The persisted
  credential audit scans all fixture files after both native processes exit;
  a completed turn alone does not stop background model-registry writes.
- [Approval vendor tests](../../sea-trial/vendor/qwen-approvals.vendor.test.ts):
  Qwen default mode holds a real `can_use_tool` request for host approval and
  decline mode denies the request without exposing an answer control.
- [Tool-id vendor controls](../../sea-trial/vendor/qwen-tool-ids.vendor.test.ts):
  see [Tool-call ids](#tool-call-ids).
- [No-lifecycle regression](../../tests/qwen/session.test.ts): busy checks before
  the next init, queue drain, withdrawal, abort, later prompts and disposal.
  [Pure fold tests](../../tests/qwen/projection.test.ts) assert empty acknowledgement
  sets, usage and confirmed settings. Claude's 26 original recording baselines
  remain unchanged.
- `OAR_TEST=qwen-aimock pnpm sea-trial` runs the shared contract suite against the
  real CLI. New sessions use separate temporary HOMEs so one native process cannot
  poison another test's extension-store lock. Resume reuses that session's
  original HOME and cwd. The shared-HOME limitation remains covered by the
  separate native lock probe, rerun whenever the Qwen version changes. There
  is no adapter retry, altered assertion or test-only product timeout.

These tests do not establish real provider authentication, billing, live nested
subagent interleavings, or runtime MCP list-change notification behavior. The
latter retains the conservative default declaration. Real-account validation
is left to the consuming host; none was used to develop this adapter.

## User configuration

`userConfiguration: "exclude"` is declared refused with
`UnsupportedOptionError` before opening a session. This adapter has no
verified separation of user configuration from native login and session
history. Omission and `"include"` retain existing behavior. See the
[shared contract](../spec/runtime-matrix.md#user-configuration).

## Authentication status

[source, 0.26.2; re-checked on 0.27.2, 2026-11-11] Native `qwen auth` was
removed; OAR exposes no login or logout flow. 0.27.2 still runs an
unadvertised ACP `authenticate {methodId: "qwen-oauth"}` device flow, but it
deletes the cached OAuth credential before it starts, and its token poll was
refused (HTTP 401, then -32603 "Device code expired or invalid") in both
tries; OAR does not drive it. Qwen says its OAuth free tier ended on **2026-04-15**. Configure
a provider externally: `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `OPENAI_MODEL`,
a Bailian plan key and its regional plan endpoint, or an OpenRouter/Requesty
key and provider endpoint. These are configuration instructions, not proof
that an account or endpoint works.

`authStatus()` is a local presence observation with the same inherited
environment and explicit `env` overlay as a session. It reads system defaults,
user settings and system settings (`security.auth`, `settings.env`, and variables
referenced by `modelProviders[].envKey`), native provider-key variables, and the user-level
`.env` files Qwen reads independently of a workspace walk: the global Qwen
configuration directory, legacy `~/.qwen`, and the home directory. It honors
`QWEN_HOME`, including its user `.env` bootstrap. `QWEN_CODE_SYSTEM_SETTINGS_PATH`
overrides the system settings file. The reader looks for `system-defaults.json`
beside that file unless `QWEN_CODE_SYSTEM_DEFAULTS_PATH` names another path.
JSONC and dotenv are parsed without running Qwen's settings loader, migrations
or provider setup. Existing files are not modified.

Project settings, workspace `.env` files and launch arguments such as
`--openai-api-key` are outside this machine/user observation. `AuthStatusOptions`
does not add `cwd` or `launchArgs`. Any configured source in scope gives
`unknown`, including a source shadowed by another setting. The reader does not
choose an effective provider or test a key. Its nonempty `configured` list
and human-readable detail name source kinds, environment variable names or a
known `selectedType`, never values. A selected API-key protocol or a model
entry with an unset key alone is not a credential.

Vertex ADC and legacy Qwen OAuth files are checked for existence only, without
reading their tokens. A missing explicit ADC file, external authentication,
or a Vertex configuration that might use metadata credentials remains
`unknown`; offline evidence cannot establish their usability. The ADC locations
follow [Google's documented lookup](https://docs.cloud.google.com/docs/authentication/application-default-credentials).
Malformed, unreadable, oversized or unrecognized-version configuration and a
query timeout also produce `unknown` with generic detail and no `configured`
field. The missing field does not establish that configuration is absent. No
key helper, Google credential client, token refresh or network request runs.
The reader therefore declares `localOnly: true`.

Only when no source is found in scope does it return `logged_out`. Its detail
includes provider setup guidance and says that project settings, workspace
`.env` or launch arguments may still supply credentials. This is not a claim
that every workspace session will fail. `orient()` uses the existing
logged-out skip rule for account/model reads; hosts that need a particular
workspace's catalog can call `listModels()` directly.

Evidence: the pinned [0.26.2 source](https://github.com/QwenLM/qwen-code/tree/402911146f6b2a80cb97423309faf1956f6defe4)
(`commands/auth.ts`, `config/auth.ts`, `config/environment.ts`,
`config/storage-paths-lite.ts`, `core/models/modelConfigResolver.ts` and the
provider presets) supplies the source inventory. The
[isolated reader regressions](../../tests/qwen/auth-status.test.ts) cover
system/user settings, JSONC, dotenv bootstrap, custom keys, overlay removal,
metadata-only token checks, excluded workspaces, privacy, deadlines and local
orientation. They establish local observation, not remote authentication.

## Orientation query costs

`listModels()` starts Qwen in the selected workspace, initializes its
stream-JSON control channel, reads `get_available_models`, and closes it. Native
configuration and provider setup can run during that process, so catalog reads
are explicit `models`-depth work, not a cheap local metadata promise. No model
prompt is submitted. The local auth-status reader observes configuration only;
it cannot confirm a usable provider login.

## Reader environment

Installation, authentication status and model listing accept `env` using the
session overlay rules.
Discovery evaluates the QWEN installation directory variables and home
fallback from that map on each call; the model query uses it too. See
[reader environments](../spec/orientation.md#environment).

## Native task control

In 0.28.4 scripted foreground and background agent runs, the only frame
under the spawning call's path was a `user` frame. The root assistant
messages reported the configured model. Qwen's output adapter reads that
field from the process configuration even when formatting an assistant
message with a parent call ID. Child model selection remains unknown.
[Qwen output adapter](https://github.com/QwenLM/qwen-code/blob/e8424c88ddd463c56602063efde57c328b917cd4/packages/cli/src/nonInteractive/io/BaseJsonOutputAdapter.ts#L270-L285)

Qwen 0.26.8 emits structured task lifecycle in stream-json:
`system/task_started` and `system/task_notification`, with fields under
`data`. OAR maps `system/task_started` (with a nonempty string `data.task_id`)
to `task_started`, where `subagent_type` identifies an agent and otherwise the
type is `other`. For `system/task_notification`, only terminal statuses
(`completed`, `failed`, `stopped`) emit `task_ended`; non-terminal task
notifications (and notifications missing a nonempty `data.task_id`) remain raw
frames and produce no task event. Task token statistics stay native;
OAR does not infer child sessions or background flags. The local native
control observed a background agent start and completion. Upstream source at
`6fb74164` wires these notifications in `nonInteractiveCli.ts` and persistent
`nonInteractive/session.ts`.

There is no verified host control for stopping one task; the model-facing
`task_stop` tool is insufficient evidence, so the session has no `stopTask`
member.

[Native evidence and reproducible probes](../../experiments/task-controls/README.md).

## Independent skills

`skills()` starts a short-lived `qwen --acp`, sends `initialize` and
`qwen/status/workspace/skills`, then terminates its owned process tree. It does
not create a session, authenticate, connect a provider or send a prompt. This
works unsigned on 0.27.4 and reads Qwen's structured workspace catalog, including
hidden and disabled skills, rather than the filtered slash-command menu.

The result is `view: "discovered"`. Native `level` remains `source`; bundled,
user and project map to the corresponding shared scopes. Extensions map to
`other`, with native `extensionName` in `plugin`; unknown levels leave scope
absent. Paths, enabled state and model-invocation flags come from native
metadata. Native `userInvocable` is copied only when boolean: 0.27.4 reports
false for hidden entries but omits the field for both default and explicit true
frontmatter. OAR preserves that absence. Bodies are never returned. Uninitialized, malformed or failed queries
are unavailable; a missing native method is unsupported. Only native discovery
errors make an otherwise initialized catalog partial.

The query has a 30-second default deadline and private diagnostics. Native ACP
startup can migrate user settings and write installation, language and
extension-store metadata. It is not filesystem-read-only or guaranteed to avoid
network access. Explicit orientation customization has this same native-startup
cost. [Evidence and repeatable native parity test](../../experiments/qwen-skills/README.md)
cover user/project compatibility directories, precedence, hidden/disabled skills,
bundled metadata and zero model calls.
