# Kimi

Shared-process admission: Kimi 2.4.1 is isolated, and explicit shared
placement is refused. The blocker is hooks: a later session on an existing
ACP connection keeps the old user hooks after the file changes (also after a
three-second delay, in another directory, or with the prior session closed),
while a newly opened isolated process reads the updated hooks. Project
instructions were old when B opened immediately after editing and new when B
opened after three seconds, whether A was live or closed; this establishes no
refresh-delay bound. Same-directory MCP invocation passed, which does not
establish configuration freshness. See the [native comparison and follow-up](../../experiments/sharing/same-directory-2026-10-30.md).

Independent inventories: `skills()` reads the native Web workspace catalog
without a session or prompt. Commands, MCP servers and tools remain unsupported
on the selected interfaces. See [skill discovery](#independent-skill-discovery),
the [query contract](../spec/inventory.md) and [native probe evidence](inventory.md).

Evidence baseline: native source
[`kimi-code` `f9ca33376`](https://github.com/MoonshotAI/kimi-code/tree/f9ca33376)
(0.41.0, reviewed 2026-09-08). The
[wire snapshot](../../tests/replay/fixtures/kimi-acp-v1.vendor.json) is
**0.38.0** (2026-08-26; `acp-runtime.ts kimi` ran on it 2026-08-27). Live
observations come from **kimi 0.42.0** (`agentInfo.name` "Kimi Code CLI",
darwin arm64, default model `kimi-code/k3`, no `--model`), 2026-09-11, through
[`experiments/live-contract.ts kimi`](../../experiments/live-contract.ts)
(scenario names in parentheses below) and the kimi probes in the
[experiments index](../../experiments/README.md): `kimi-wire-tap.ts`,
`kimi-usage-update-order.ts live`, `kimi-steer-or-queue.ts`. All of them pass
on **kimi 2.0.0** (2026-09-18, live-contract 13/13; its `thinking` values are
under [Effort](#models-instructions-and-context)). The November 13 check is
**kimi 2.6.2** (2026-11-13, Linux): all 15 shared behavior cases and five
local OAuth/login regressions pass; one of fourteen native vendor cases fails:
a fresh-process resume without MCP configuration still advertises the
initial stdio and HTTP tool declarations
([session MCP servers](#session-mcp-servers)). That case passes on 2.4.1.
See the [results and limits](../../experiments/runtime-version-checks/2026-11-13.md#kimi-262).
CI now pins `kimi-aimock` and `kimi-login` to 2.11.0, while the separate
`kimi-skills` control stays on 2.6.2
([accepted versions](../../.github/runtime-versions.json)). The
[upstream #5036](https://github.com/MoonshotAI/kimi-code/issues/5036)
declaration defect remains tracked by versioned observations.
A November 17 direct native comparison confirms the same declaration/execution
mismatch on **2.6.2 and 2.6.3**, with current connections and stale advertised
tools. Workspace registration returns a fresh ID on both; OAR preserves the
user registration and cleans up its own new ID
([source and controls](../../experiments/kimi-mcp-resume/2026-11-17.md)).
Facts from later binaries name their version. Versions are
evidence baselines, not a support range. The [spec](../spec/README.md) is the
contract the adapter implements, not evidence of this adapter's behavior; see
the [runtime index](README.md) for status conventions.

## Native concepts and calling interfaces

This page concerns the TypeScript **MoonshotAI/kimi-code** harness. The
separate [Python kimi-cli](https://github.com/MoonshotAI/kimi-cli) is not
interchangeable evidence despite overlapping command and product names.

A native session is a persistent workspace/conversation container. Inside it,
agents have their own context, turns, tool calls, and event scopes. Session
identity, agent identity, numeric turn IDs, and prompt IDs have distinct
roles. Children are native agents with their own lifecycle, including
background execution.

Kimi offers a terminal application and several programmatic surfaces: the
Node SDK (`KimiHarness`/`Session`), native KAP (`kimi web --json`) REST and
WebSocket services, and `kimi acp` for ACP JSON-RPC over stdio. These interfaces
expose different subsets.
The [Node Session](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/node-sdk/src/session.ts#L140-L200)
has prompt/steer methods and approval/question handlers. Native
[agent services](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/klient/src/contract/agent/services.ts#L28-L55)
separate submission from cancellation. ACP instead binds
[`klient.session(sessionId).agent('main')`](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/acp-server/src/session.ts#L249-L344)
and translates that agent's event stream, so one ACP session does not expose
every agent in the native session. OAR selects **KAP** (`kimi web --json`)
when the executable reports version `>= 2.7.2-botiverse.1` or `>= 2.7.3` and
`/api/v1/meta` advertises all required KAP capabilities, and falls back to
`kimi acp` on earlier builds or missing capabilities.

KAP reports a child's model on its subscribed WebSocket `type: "agent"`
metadata frame. Model changes use the child's path within the parent
session. The live 2.7.2 foreground task had distinct `task_id` and
`child_agent_id`, and its `parent_tool_call_id` matched the spawning tool
item. The child's subscribed `agent` frame reported the model `fixture`.
The child path ends in the spawning tool call ID. When KAP omits it and no
tool-item reference established the call, OAR uses the task ID. The child
agent ID selects the subscription. [Recorded KAP frames](../../experiments/kimi-kap-wire/wire-samples.jsonl)

## Independent skill discovery

`skills()` starts `kimi web --no-open --host 127.0.0.1 --port 0` with the
reader's directory and environment. It lists existing workspace IDs before
registering the requested root, reads `/api/v1/workspaces/{id}/skills` and
unregisters the returned ID only if it was absent from that list. A reused
registration is retained. It then requests native shutdown and waits for exit.
It creates no session and submits no prompt. The default read deadline is
15 seconds; a timeout returns immediately while owned cleanup continues. The reader never forwards native stdout/stderr, follows redirects
or returns the private startup bearer token.

The result preserves native name, description, source, path and
`disable_model_invocation` as `disableModelInvocation`. Its view is `discovered`
and a complete native catalog has `partial:false`. Native built-in switches,
plugins and precedence remain Kimi's decisions. A malformed-frontmatter file
can be skipped by Kimi without a response diagnostic, so a successful catalog
does not guarantee every disk file parsed. Malformed payloads or failed
queries become `unavailable`, not empty success.

This read starts a Web service and writes native state. Kimi can create
`projects.json`, locks, logs, query/session indexes, a device ID and a persistent
`server.token` (0600 on first creation, reused thereafter). First creation is
coordinated with account-usage startup as described below. OAR removes only
its own workspace registration, not these native files; an interrupted read
can leave its registration behind. It does not change trust settings or
observe an existing agent's context. On Linux Kimi 2.6.2, startup took about
1.9 to 2.0 seconds; the paired fixture reads left config bytes unchanged and
created no sessions.

The 2.6.2 CLI and ACP routes have no independent skill-list operation. The
Node SDK's session method requires a session; `visibleBuiltinSkills` is an
internal built-in filter, not a public full-catalog SDK query. Web already
resolves built-ins and file/plugin catalogs together, so OAR uses that native
interface instead of reproducing its resolver. Native cleanup tests pass on
2.6.2 and the former CI pin 2.4.1, including a user registration at the same
root: 2.4.1 reuses and preserves that ID; 2.6.2 creates a fresh ID that OAR
removes while preserving the user's registration. This is decided by the
native ID, without a version threshold. An invalid workspace list fails
before registration. The 2.6.3 native workspace route explicitly gives a fresh
ID per registration; only an explicit idempotency key requests reuse
([native source](https://github.com/MoonshotAI/kimi-code/blob/b0de2fbd2de04d87689225aafd3912e5d193b62d/packages/agent-core-v2/src/app/workspace/workspaceService.ts#L133)).
The native test selects the expectation from the installed version while
retaining both user-preservation assertions.
[Interface comparison, probes and limits](../../experiments/runtime-skills-2026-11-16/README.md).

## High-level mapping to OAR

OAR exposes one ordered record stream per Session
([contract](../../packages/oar/src/contracts/session.ts)). On the opened
`Session`, **KAP** builds (`>= 2.7.2-botiverse.1` or `>= 2.7.3` with required
`/api/v1/meta` capabilities) report `{ queue: { durable: false },
attribution: "attributed", images: true }`, while **ACP fallback** reports
`{ queue: { durable: false }, attribution: "opaque" }` with `images` read
from `initialize`. Before open, `kimiRuntime.sessionCapabilities(installation)`
([declaration](../../packages/oar/src/runtimes/kimi/options.ts)) branches on
version:

- **`>= 2.7.2-botiverse.1` (fork KAP builds):** declares
  `refusedSessionOptions: { resumeCwdPageTimeoutMs }`,
  `taskEventTypes: ["agent", "shell"]`,
  `subagentResults: { foreground: "parent_tool_result", background: "child_text" }`,
  `steer: true`, `images: true`, `stopTask: true`,
  `contextUsage: { tokens: true, contextWindow: true }`,
  `mcpTransports: ["stdio", "http"]`,
  `manualCompaction: { kind: "supported", activeTurn: "reject" }`, and
  `compactionEvents: { started: true, ended: true }` (with no
  `appendSystemPrompt` refusal). `SessionOptions.additionalDirectories` is
  supported on create and refused on resume.
- **`>= 2.7.3` (official upstream candidates):** declares only
  `{ refusedSessionOptions: { resumeCwdPageTimeoutMs }, subagentResults: { foreground: "parent_tool_result" }, contextUsage: { tokens: true, contextWindow: true }, mcpTransports: ["stdio", "http"] }`,
  leaving KAP-only capabilities (`steer`, `stopTask`, `taskEventTypes`,
  `manualCompaction`, `compactionEvents`, and `appendSystemPrompt` refusal)
  unknown until open-time `/api/v1/meta` negotiation succeeds or falls back to
  ACP.
- **Non-KAP builds (`<= 2.7.2-botiverse.0`):**
  declares `taskEventTypes: []`, `steer: false`, `stopTask: false`,
  `contextUsage: { tokens: true, contextWindow: true }`,
  `subagentResults: { foreground: "parent_tool_result" }` (`>= 2.6.3`),
  `mcpTransports: ["stdio", "http"]` (`>= 2.1.1`),
  `manualCompaction: { kind: "unsupported" }`, and refuses
  `appendSystemPrompt`. (Unpatched `>= 2.7.3` binaries that fall back to ACP at
  open keep the unknown pre-open declaration above and expose ACP session
  members after open.)

### KAP transport selection and session mapping (2.7.2-botiverse.1+)

1. **Negotiation and fallback:** `kimiRuntime.session()` tries `kimi web
   --json --host 127.0.0.1 --port 0` when the installed version meets the KAP
   threshold, registers the ephemeral startup bearer token with
   `SessionCredentials` so errors and raw records redact it, checks
   `GET /api/v1/meta` for `websocket`, `tasks`, `session_ephemeral_mcp`,
   `session_append_system_prompt`, and `steer_parent_correlation`, and checks
   `GET /api/v1/auth` (`models_ready`). Earlier binaries, unknown `--json`, or
   missing capability bits fall back cleanly to `kimi acp`.
2. **Open boundary and option confirmation:** After workspace registration
   (`additionalDirectories` on create; non-empty on resume refused before boot),
   cold resume pre-checks (`GET /api/v1/sessions/{id}` and `:resume` mapping
   `SessionNotFoundError`, archived/in-use `SessionUnavailableError`, and
   `ResumeCwdError`), OAR connects the bearer-authenticated WebSocket, sends
   `subscribe` for `main`, and waits for both the initial `agent` snapshot and
   the initial `turns` boundary before admitting any control (`turns.failed`
   rejects opening). Explicit `options.model` and `options.effort` both require
   positive readback on `agent.model` and `agent.thinking`. Ended root turns
   present in the initial snapshot are marked historical without re-emitting
   replay frames.
3. **Controls, steers, and compaction:** `prompt`, mid-turn `steer`, `queue`,
   `withdraw`, `abort` (`:cancel` with kill fallback), and WS `task.stop`
   (`stopTask`) map to native KAP routes, and `abort()` returns `no_active_turn`
   (disarming its kill fallback) when KAP replies `{ cancelled: false }`.
   Accepted `steer` holds the adapter
   queue across parent turn completion until the linked continuation turn
   starts (`steered_from_turn_id` and `steered_from_prompt_id` reference the
   parent turn, while `user_message.prompt_ids` carries the steer prompt ID) or
   the turn aborts or fails. Manual `compact()` delegates to shared
   `manualCompaction`, driving queue admission from `compaction.busy()`, draining
   held input from its `released` hook, rejecting compaction with `busy` while
   manual compaction or a turn, awaiting prompt, steer, or queued input is
   active, and rejecting `steer()` with `busy` while manual compaction is
   unresolved (an active root turn is required for `steer()`).
4. **Unexpected WS closure and shutdown:** When the event WebSocket drops
   unexpectedly, controls (`prompt`, `steer`, `queue`, `abort`, `stopTask`,
   `compact`, `configure`, `answerApproval`) immediately reject with `runtime_exited`, held input is dropped,
   and OAR terminates the owned subprocess to settle the kernel cleanly. Normal
   disposal closes the WebSocket before `POST /api/v1/shutdown` and preserves
   persisted workspaces and sessions.
5. **Ephemeral MCP and failures:** KAP sessions forward per-session
   `mcpServers` (including explicit `{}` clears on `:resume`) and
   `appendSystemPrompt` on both create and `:resume`. The [official 2.7.2
   probe](../../experiments/kimi-kap-wire/README.md) and [early fork
   probe](../../experiments/kimi-kap-wire/patched/README.md) predate the
   adapter's KAP threshold. The early fork could still advertise a cleared
   tool. On [2.7.2-botiverse.1](https://github.com/botiverse/oar/pull/1137),
   the first prompt reached a delayed HTTP tool and, in a separate control,
   a stdio tool. The provider saw
   no removed tools after a cold resume without servers or an explicit clear.
   Structured `turn.ended` errors map through `kapFailedTurn` to `auth` (with
   401 `credential: "rejected"`), `rate_limited`, `overloaded`,
   `model_unavailable`, `model_refused`, `input_too_large`, and `limit_reached`.

Below is the **ACP fallback** mapping (`kimi acp`):

| Native concept or owner | Current OAR mapping |
| --- | --- |
| `kimi-code` executable | One `kimi acp` subprocess per OAR Session, spawned in the session `cwd` with the env overlay; its exit is an `exited` response record (answering `dispose` when OAR caused it, `requestId ""` when the process died on its own). |
| Persistent native session | `Session.id` is the native `sessionId`; `SessionOptions.resume` attaches through ACP `session/resume` in the session's own directory. The [record-stream spec](../spec/record-stream.md#placement-and-release) covers the new stream. It retains frames Kimi delivers during attachment. |
| Handshake answers and opening pushes | `initialize`, `authenticate`, `session/new`/`resume`/`load`, `session/set_model`, `session/set_config_option` answers are frame records with `model` and `effort` events where they report one (the `thinking` option's current value is the effort); pushes arriving while opening (`available_commands_update`, `current_mode_update`, `config_option_update`) are recorded in arrival order, so `Session.model()` and `effort()` are folds over the stream. |
| Native agent and turn | Only ACP's `main` agent reaches this transport; every `session/update` is one frame with `native` verbatim. No `spanId` (ACP updates carry no turn id). |
| Prompt, steer, queue, and cancel | `prompt()` is a `toRuntime` request whose `session/prompt` answer carries `turn_ended`. The session has no `steer` (no ACP method); `queue()` is a host-memory FIFO; `abort()` is `session/cancel` with a kill fallback. |
| Typed events, history, and child graph | Events for message/thought/tool/usage/model updates; unknown kinds recorded with no events. No child session arrives on this transport, so the graph holds the root only. |
| Client execution and interaction duties | Every reverse request (`session/request_permission`, `terminal/*`) is a `toApp` request record (verbatim, under the runtime's JSON-RPC id). Omitted approvals retain yolo's automatic policy. `approvals: "host"` holds permission requests for `Session.answerApproval`, while `approvals: "decline"` selects Kimi's one-shot reject option. `events()` reads the request and answer records as `app_request` and `app_answered`. |

See the [Kimi profile](../../packages/oar/src/runtimes/kimi/session.ts),
[ACP opening path](../../packages/oar/src/shared/acp/profile.ts),
[session controller](../../packages/oar/src/shared/acp/session.ts),
[record placement](../../packages/oar/src/shared/acp/records.ts),
[turn machinery](../../packages/oar/src/shared/acp/turns.ts),
[event projection](../../packages/oar/src/shared/acp/projection.ts), and
[client app](../../packages/oar/src/shared/acp/client-app.ts), alongside
the [native ACP reference](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/docs/en/reference/kimi-acp.md).

ACP `tool_call_update` reports `status: "completed" | "failed"` ([src]
ACP schema `ToolCallStatus`); OAR maps those to `tool_call_ended.result:
"ok" | "failed"`, and a non-terminal or missing status leaves the field
absent. "Transport-limited" below means the selected native boundary already
loses the capability.

## Capability details

### Session creation and resume

Native ACP requires `initialize` with the protocol version and client
capabilities. `authenticate { methodId: "login" }` validates readiness rather
than starting login: the
[auth gate](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/acp-server/src/server.ts#L626-L645)
accepts engine-ready credentials, with an OAuth-summary fallback.
`session/new { cwd, mcpServers, additionalDirectories? }` returns an
engine-generated `sessionId`, `configOptions`, and `modes`.

**What the runtime advertises (0.42.0):** `initialize` answers `loadSession:
true`, `sessionCapabilities` `list`/`resume`/`close`/`delete`/`fork`/
`additionalDirectories`, `promptCapabilities` image + embeddedContext (no
audio), `mcpCapabilities` http + sse, and one auth method `login`
(`type: "terminal"`, a device-code flow OAR never starts during session creation). `session/new`
answers `sessionId`, `configOptions` (`model`, `thinking`, `mode` with
`default`/`plan`/`auto`/`yolo`) and `modes` (the same four); the model
catalog and `thinking` values are under
[Models](#models-instructions-and-context).

**Mapped:** OAR launches `kimi acp` (initialize declares `fs` read/write
`false`, `terminal: true`, `clientInfo` `oar`), selects the advertised `login`
method, passes the session's `mcpServers` (`[]` without them; see
[session MCP servers](#session-mcp-servers)), applies a requested model through
`session/set_model`, then selects yolo through `session/set_mode` when the
answer advertises it (in `modes` or the `mode` config option). `session/new`
and `session/resume` each have a 630-second deadline to allow SessionStart
hooks. Initialize has its own 60-second deadline, and `session/load` retains
the shared 60-second default independent of Kimi's 630-second hook allowance
([shared deadlines](../spec/runtime-matrix.md#acp-opening-deadlines)). Other
opening and configuration requests retain 30 seconds, including authentication,
session/list, model and mode configuration. `session/close`
has a separate two-second deadline; spawn, auth, and creation failures reject
session construction with the process killed. The measured Kimi handshake returned `initialize`, `authenticate` (`{}`), `session/new` (model event),
then three pushes: `available_commands_update` (the slash commands, `compact`
first) right after the `session/new` answer, and `current_mode_update`
(`yolo`) plus `config_option_update` (model event again) between the
`session/set_mode` request and its `{}` answer. Opening takes about 1.9 s
(`basic`). Credentials and persisted sessions must be accessible in the
subprocess's configured data root.

**SessionStart hooks (2.2.0, 2026-10-20):** new and cold-resumed sessions
both await configured hooks, but ACP forwards no hook-start or hook-finish
notification. The server awaits session creation or restoration before
wiring the session event subscriptions. Direct ACP and OAR tests used a
2.4-second real hook in a temporary home: both opens waited for it, sent no
model request, and exposed no hook progress. The native
[regression](../../sea-trial/vendor/kimi-open-hooks.vendor.test.ts) also
checks process-tree cleanup when the bound expires.

The 2.2.0 hook configuration accepts integer timeouts from 1 to 600 seconds;
the default is 30. Hooks matching the same event run concurrently through
`Promise.all`, not one after another. OAR's fixed 630 seconds leave the full
600-second hook allowance plus the usual 30 seconds for startup. Without
progress frames OAR cannot distinguish a hook from a genuine hang, so a
stuck new/resume request also waits up to ten minutes and thirty seconds
before failing. This is a bound on the entire request, not a fresh allowance
per hook: any total opening work exceeding it is refused.
[Configuration schema](https://github.com/MoonshotAI/kimi-code/blob/472192c34c1efad89a369870eff0da0b708ce9bb/packages/agent-core-v2/src/features/externalHooks/configSection.ts),
[hook dispatcher](https://github.com/MoonshotAI/kimi-code/blob/472192c34c1efad89a369870eff0da0b708ce9bb/packages/agent-core-v2/src/features/externalHooks/internal/matchHooks.ts),
[ACP server](https://github.com/MoonshotAI/kimi-code/blob/472192c34c1efad89a369870eff0da0b708ce9bb/packages/acp-server/src/server.ts),
[deadline regressions](../../tests/acp/acp-open-timeouts.test.ts).

**Resume (mapped):** native `session/resume { sessionId, cwd, mcpServers,
additionalDirectories? }` restores the existing session and returns
`configOptions` and `modes` **without history replay**; `session/load` has the
same request shape but awaits ordered history `session/update` notifications
before responding (history is not a response messages array). The
[handlers](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/acp-server/src/server.ts#L296-L322)
ignore `cwd`, warn and ignore `additionalDirectories`, and pass MCP settings
to restore; [cold restore](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/acp-server/src/server.ts#L533-L570)
can apply those ephemeral servers, already-live sessions pass through.
Unknown IDs return `invalid_params` (`-32602`); missing authentication returns
`auth_required` (`-32000`). Neither creates a substitute session.

Because the handlers ignore `cwd`, a resume that names another directory runs
in the session's own: live (2.1.1, 2026-10-03), a resume naming B ran its
shell as `cd <A> && pwd`. OAR therefore (profile flag
`resumeKeepsSessionCwd`) pages through the advertised `session/list` before
resuming, without recording it, and when the session is listed under another
directory `session()` rejects with `ResumeCwdError` (`reason: "other_cwd"`),
an `UnsupportedOptionError` on `cwd` whose
message names both directories ([resume in another directory](resume-cwd.md),
[test](../../tests/acp/acp-resume-cwd.test.ts)). A missing list capability,
an unlisted id, a listed session without a cwd, or an incomplete listing also
refuses `cwd` before any resume. Authentication, process-exit and other RPC
errors from the listing keep their usual classification, and no resume
follows them. Absence from the list cannot prove a missing session, so it
does not produce `SessionNotFoundError`; failures after a confirmed cwd keep
their native classification ([missing targets](../spec/runtime-matrix.md#missing-resume-targets)).

```ts
const resumed = await kimiRuntime.session(installation, {
  cwd,
  resume: previousSessionId, // Exact earlier Session.id, not an agent/turn ID.
});
const next = resumed.prompt("Continue");
```

OAR selects `session/resume` when `sessionCapabilities.resume` is `true` or
an object, otherwise `session/load` when `loadSession === true`, otherwise
rejects; it does not retry a failed resume as load. The resume answer carries
`configOptions` + `modes` only (no `sessionId`, nothing replayed on the wire);
`Session.id` is the supplied earlier ID. The next prompt recalls what was taught before disposal (`resume`
scenario: a codeword). No Turn handle or transcript is restored. Native
history frames pushed during a `session/load` opening are buffered and then
retained in arrival order in the new session's record stream when it binds
([recorder](../../packages/oar/src/shared/acp/records.ts)). Concurrent same-ID
controllers and continuing in-flight work across OAR subprocesses are
**unverified**.

The Node SDK separately offers
[`harness.resumeSession({ id, includeSubagents?, replayTurnLimit?, ... })`](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/node-sdk/src/types.ts#L222-L237),
which returns a native Session and [reuses/coalesces facades](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/node-sdk/src/kimi-harness.ts#L166-L225)
for active or identical concurrent resumes inside that harness; ACP uses
`klient.session(id).restore()` and rebuilds its main-agent wrapper. OAR
neither exposes the SDK replay options nor inherits its coalescing guarantee
(source facts, not observed on the 0.38.0 snapshot). Native ACP also
implements session list, delete, and fork; OAR exposes **none** of those (it
reads `session/list` only for the directory check above): resume is neither a
session browser nor a fork API.

### Prompt, steering, queueing, and abort

Native `session/prompt { sessionId, prompt: [{ type: "text", text }] }`
streams updates and returns a `stopReason`. Attachment submits no prompt.
The native ACP driver buffers events arriving before the launch returns a
turn ID and can bind a `session/cancel` notification to that eventual ID. Native
ACP accepts image and resource blocks. OAR sends `InputOptions.images` as
`image` blocks (`data`, `mimeType`, the file as `uri`) before the text block,
because `initialize` advertises `promptCapabilities.image`
(`capabilities.images` is read from it). Live (kimi 2.0.0, model
`kimi-code/k3`, 2026-09-29), asked the color of a plain green PNG, it
answered `green`.

For image-only input OAR sends ACP image blocks without a text block, and
kimi forwards only an `image_url` content part to a scripted chat
completions provider (kimi 2.2.0, [image-only provider test](../../sea-trial/vendor/image-only.vendor.test.ts),
which declares the model's `image_in` capability).

**Prompt (mapped):** `prompt(string)` records a prompt request answered
`accepted` when OAR starts the turn and schedules the RPC, or `rejected`
when busy or when the transport is gone (see `busy-and-late-control`). The
RPC answer is recorded as frame `session/prompt` with the `turn_ended`
event. An RPC error becomes `session/prompt/error`, with an aborted outcome
after cancellation and a failed outcome otherwise. If the process has
exited, its exit response settles the turn
([test](../../tests/acp/acp-session.test.ts)).

**Steer (KAP vs ACP):** native KAP provides `POST /sessions/{id}/steer`, so
opened KAP sessions run `session.steer()` mid-turn without tearing down the
active session (`sessionCapabilities(installation).steer` is pre-declared `true`
on `>= 2.7.2-botiverse.1` and omitted before open on `>= 2.7.3`). ACP fallback
(`kimi acp`) exposes no steer RPC, so on ACP builds the
session has no `steer` member and `steerOrQueue()` / default `deliver()` queue
until the active turn ends (`kimi-steer-or-queue.ts` on kimi 0.42.0 and 2.0.0).
Idle delivery prompts immediately. `deliver(input, { when: "interrupt", ... })`
uses the shared interruption path: it withdraws held inputs, aborts the active
turn if needed, and merges the inputs into a new prompt after the native turn
ends ([delivery contract](../spec/conversation.md)).

**Queue (mapped):** `queue()` is a host-memory FIFO
(`capabilities.queue.durable: false`, no claim about native queue
durability), drained one input per turn end. Each dispatch records an adapter
`prompt` request whose `carries` preserves the queued input identity, followed
by its response and native `session/prompt` answer
([queue control](../../tests/acp/acp-session.test.ts)). Held input is dropped
once the runtime is unreachable.
`withdraw(inputId)` takes an input out of the FIFO before it is prompted
(`accepted`) and answers `not_queued` after; kimi's `session/cancel` targets
the running turn, not held input ([input cancellation](input-cancellation.md),
[test](../../tests/acp/acp-session-withdraw.test.ts)).

**Abort (mapped):** `abort()` sends `session/cancel` (a notification, so
the `accepted` answer carries no `native`) and is rejected with `no_active_turn` after the turn. Kimi then asks the client to `terminal/kill` the running
command, `wait_for_exit` answers `SIGTERM`, the tool ends `status: "failed"`,
and the prompt answers `stopReason: "cancelled"` about one second later,
recorded as `turn_ended: aborted` (`abort`). If the cancelled prompt is not
answered within ten seconds OAR kills the process and the `exited` response
is the turn's end, read as `aborted` after the accepted cancel. The exit
code is retained; the fallback has not been needed live. Kimi still pushes
the turn's `usage_update` after a cancelled answer (about 1 ms later); the
usage gate does not wait while aborting, so on an aborted turn that record
lands after the turn end. Effects on background children are **unverified**.

**Outcomes:** native ACP [maps most non-auth failures to `end_turn`](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/acp-server/src/events-map.ts#L59-L74);
blocked/filtered cases become `refusal`, while auth failures use the RPC
error channel. OAR's `turn_ended` event maps `cancelled` to aborted and every
other stop reason to completed; the answer itself is in the event's `native`,
so a consumer can still read `refusal` or any other stop reason. This
separates loss before OAR receives a response (native) from OAR's reading
(the event). Opening with an unknown model makes `session/set_model` answer a
JSON-RPC error `-32603 "Internal error"` with `data.details` `Model "<id>" is
not configured in config.toml.`; session construction rejects with the SDK's
`RequestError` (the details as its message, the native error as its `cause`)
and no OAR session or log exists (`bad-model`).

**Unreachable runtime:** `dispose()` mid-turn runs the cancel path, then
`session/close` (advertised; answered `{}`), then the kill; the dispose
request is answered by the `exited` response (`dispose-mid-turn`). If no
native turn end came first, the folds read this exit as `aborted`. The exit
code is `null` (signal), except when the process exits `0` on `session/close`
before the kill (seen once, `subagent`). When `kimi acp` dies on its own
(SIGKILL mid-turn), the stream gets an `exited` response with `requestId ""`
and `code: null`, which is the turn's end (read as failed /
`runtime_exited`); a later `prompt()` is rejected and a later `dispose()` is a
request answered `accepted` without further work (`kill-runtime`;
[test](../../tests/acp/acp-kimi-wire-shapes.test.ts)).

### Observation, children, and history

**Mapped:** every update is a frame with `native` verbatim; events carry
text (`agent_message_chunk` → `text_delta`), reasoning, tool boundaries,
context snapshots, and model reports. Reasoning arrives as
`agent_thought_chunk` text deltas ending with an empty chunk (`reasoning:
empty`); `session_info_update` (the session title) is recorded with no events
after each first prompt. Native `${turnId}:${toolCallId}` wire IDs survive as
call IDs. Detail strings truncate at 10,000 characters (`native` does not);
tool progress/status distinctions are in `native` only; a tool the runtime
never ended gets no synthetic end. Kimi reports no retry through ACP, so
`retry` never appears. `Session.usage().total` stays `null`: no frame carries
token totals, only `usage_update` context, so there is no `cacheRead` or
`cacheWrite` either.

**Known gap: a failed turn looks completed.** Against a scripted provider
(2.1.1, [failure evidence](../spec/runtime-matrix.md#failure-evidence); the
auth and rate-limit cases again on 2.2.0,
[vendor test](../../sea-trial/vendor/failure-classes-acp.vendor.test.ts)), only
an authentication failure reaches ACP (`session/prompt` error -32000
"Authentication required: 401 …"). A rate limit, usage limit, billing error,
server error, overload, a model the provider refuses, or an oversized context
ends the prompt `stopReason: end_turn` with no message, after kimi's own
retries (about 9 s for a 429, 140 s for a 5xx), so OAR records the turn
`completed`. kimi's own session file records `turn.ended` `reason: failed`
with a structured error, but that file is kimi's storage, not an interface,
and OAR reads only ACP. Upstream: [MoonshotAI/kimi-code#1865](https://github.com/MoonshotAI/kimi-code/issues/1865)
(reported on 0.26.0; the ACP adapter logs a failed turn and answers
`end_turn`, as ACP's `StopReason` has no failure value), still so on 2.2.0.
The gap is ACP's: from 2.7.3 OAR opens over KAP, whose `turn.ended` carries
the error, and the same scripted 429 ends the turn `rate_limited` (2.9.1,
2026-12-10).

Kimi's `Edit` names its file in the native `path` field; `classifyTool`
reads recorded tools by the
[shared activity mappings](../spec/record-stream.md#the-rules). ACP tool
inputs keep their complete JSON, so MCP arguments such as `{text: "ACTUAL"}`
stay an object in the input string (kimi 2.5.2,
[tool audit](../../experiments/tool-activity-audit/README.md#follow-up-decisions-and-input-fix)).

**Tool frames:** the opening `tool_call` carries `title`, `kind`
(`execute` for `Bash`, `other` for `Agent`), `status: "pending"`, an empty
`content` text block, and no `rawInput`, so `tool_call_started` has no
`input`. The arguments then stream as partial-JSON `content` text over a
dozen `tool_call_update` frames with no event (OAR does not read those
chunks: `content` while `in_progress` is input, not output, so it is never
`tool_call_progress`; only an update carrying `rawOutput` would be), and one
more update carries the full `rawInput` (`{"command": …}`) with `title`
"Running: …", read as a `tool_call_input` holding that whole input. The
session view's tool part takes it, so `classifyTool` reads `Bash` as
`run_command` with its `command`
([test](../../tests/replay/tool-activity.test.ts)). The command runs
through `terminal/create` (`/bin/bash -c "cd '<cwd>' && …"`, env `NO_COLOR`,
`TERM=dumb`, …), `wait_for_exit`, `output`, `release`, each a `toApp` request
with OAR's answer; the captured output is in the `terminal/output` answer.
The completed frame's `content` is a terminal reference
(`{type: "terminal", terminalId}`) with no `rawOutput`, so
`tool_call_ended.content` is that reference as an `other` part, not the command's text
(`tool-detail`). The `tool` label is the opening `tool_call` frame's `title`
rather than the ACP `kind` category; for the two tools observed live (`Bash`,
`Agent`) that title is the tool's name; whether every kimi tool opens with its
name as `title` is **unverified**. A call first seen on a `tool_call_update`
(whose `title` is progress text) is labelled by `kind`; an explicit
`name`/`toolName` always wins
([test](../../tests/acp/acp-kimi-wire-shapes.test.ts)).

**Children (transport-limited, `opaque`):** the
[native child schema](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/protocol/src/events.ts#L878-L927)
contains `subagentId`, `parentToolCallId`, optional `parentAgentId`, and
`runInBackground`; completion can carry usage and context tokens. ACP
subscribes to `main`, so children never reach OAR and the adapter fabricates
nothing. Asked to delegate one shell command, the root runs an `Agent` tool
call whose arguments stream as `content` text (`prompt`, `description`,
`subagent_type: "coder"`); the child's own Bash call surfaces ONLY as the
root session's `terminal/create` → `wait_for_exit` → `output` → `release`
reverse requests, under the root `sessionId`: no `session/update` for the
child, no `tool_call` frame for its Bash. The Agent call's completed frame
carries the child's report as `rawOutput` (`agent_id: agent-0`,
`actual_subagent_type: coder`, `status: completed`, a `resume_hint` naming
`Agent(resume="agent-0")`). Every record carries the root `sessionId`,
`agentPath` is `[]` throughout, and the graph has one node (`subagent`). A
root `Agent` tool card is not a child trajectory. OAR does not filter by
session id: should a future `kimi acp` emit updates for other session ids,
they would be recorded as child-session records. (The `isFromMainAgent`
guard lives in the older `acp-adapter` package; this baseline uses
`acp-server` with scoped subscriptions; see the
[runtime matrix](../spec/runtime-matrix.md).)

**History:** the retained stream backs `rawEvents(observer, cursor)` for the
life of the process (`cursor`); there is no native-history enumeration and
no rebuild after the process died.

### Service tiers

`SessionOptions.serviceTier` is explicitly refused with
`UnsupportedOptionError`, declared in `Runtime.refusedSessionOptions`.
No per-session native setting plus applied-state readback has been verified
for this adapter; `listModels` therefore advertises no service tiers. OAR
does not silently ignore a requested tier or alter a global default.

### Models, instructions, and context

Native ACP config options cover model, thinking, and mode, with
`session/set_model` retained as an extension. Every switch pushes
`config_option_update` before the switch request is answered, and the
`set_model` answer is `{}`.

**Mapped:** open-time model selection (`SessionOptions.model` →
`session/set_model`) and early config-update readback: `Session.model()` is
the latest `model` event, read from `configOptions` id `model` on the open
answer and from every `config_option_update`, never from the request
parameter. The
[model lister](../../packages/oar/src/runtimes/kimi/list-models.ts) starts
`kimi acp` and creates a temporary authenticated session (`terminal: false`),
both in `ListModelsOptions.cwd` (default the host's cwd), reads the `model`
config option, closes and kills it. The current model is the entry marked
`default`; the `thinking` option (found by its
`thought_level` category, as the session finds it) is emitted only for the
current model, so effort levels attach to that entry only (`off` is a
toggle and dropped). A `-32601` error reads as unsupported, `-32000` or an
auth message as unauthenticated. On this account the 0.42.0 catalog is
`kimi-k2.5`, `kimi-code/kimi-for-coding`, `kimi-code/kimi-for-coding-highspeed`,
`kimi-code/k3` (current, thinking `high`), `kimi-code/k3-256k`.

**Effort (mapped).** kimi's effort is the `thinking` config option in
ACP's `thought_level` category ([env] 2.0.0: low/high/max on k3, while
kimi-k2.5 offers off/on/low). `SessionOptions.effort` is
`session/set_config_option {configId: "thinking", value}`, sent after
`session/set_model`, which re-derives the option's menu for the new model
and keeps a level the new menu still has. kimi pushes a
`config_option_update`, then answers with every option's current value;
both carry the `effort` event, and a `currentValue` other than the request
refuses the open. An unknown value is refused `-32602 "Invalid params:
Unknown thinking value: bogus"`, so the open rejects with that message.
The level persists with the session: a resume answers the level last set
(live 2026-09-29: `low`), and a resume that asks for none keeps it
(`high` after a `high` run). The native record is the agent's wire log
(`~/.kimi-code/sessions/…/agents/main/wire.jsonl`): `config.update
{thinkingEffort}`, then each `llm.request` carries `thinkingEffort` (live:
`low` on the first turn, `high` after the resume).
[ACP effort channel](../../packages/oar/src/shared/acp/effort.ts),
[test](../../tests/acp/acp-session-effort.test.ts).

**Live configuration (mapped).** On the ACP fallback, `Session.configure`
is present whenever the opening response reports the `model` selector
(`configOptions` id `model`), including sessions opened on a model with no
`thinking` option; on KAP (`>= 2.7.2-botiverse.1` or `>= 2.7.3`) it is always
present. On ACP, a model change uses `session/set_model`, and an effort
change checks the active (or newly switched) model's `thinking` selector
(`category: "thought_level"`) before sending
`session/set_config_option {configId: "thinking"}`. OAR waits for the
matching `config_option_update` or response read-back before accepting the
control, records each native answer, rolls back the model (and prior effort
when supported) if a combined `{ model, effort }` call fails on effort, and
refuses `configure` while a turn or held input is pending (`effort: null` is
refused `unsupported`; adapter-held `queue` inputs submitted during
`configure` drain once it settles). KAP sends `POST /sessions/{id}/profile`
with `agent_config.model` and/or `agent_config.thinking` and validates the HTTP
`data.agent` readback, while only the real WebSocket
`agent` frame enters the record stream. OAR waits for a matching WebSocket
frame after a change, including when the response omits it. A mismatched
readback rejects the control. `effort: null` remains unsupported on both transports
([ACP contract](../spec/configure.md#kimi-acp-mapping),
[KAP contract](../spec/configure.md#kimi-kap-mapping),
[unit](../../tests/acp/acp-kimi-configure.test.ts),
[vendor](../../sea-trial/vendor/kimi-configure.vendor.test.ts),
[KAP unit](../../tests/kimi/kimi-kap-controls.test.ts),
[KAP wire evidence](../../experiments/kimi-kap-wire/wire-samples.jsonl)).

On **ACP fallback** builds (`<= 2.7.2-botiverse.0` or missing KAP
capabilities), `session()` refuses `systemPrompt` and `appendSystemPrompt`
with an `UnsupportedOptionError` (`systemPrompt` is declared in
`kimiRuntime.refusedSessionOptions`, and `appendSystemPrompt` in
`sessionCapabilities(installation).refusedSessionOptions` on
`<= 2.7.2-botiverse.0`;
[options](../../packages/oar/src/runtimes/kimi/options.ts)),
because `kimi acp` has no per-session
instruction input through its protocol or launcher
([refused session options](../spec/runtime-matrix.md#refused-session-options)).
On **KAP** builds (`>= 2.7.2-botiverse.1` or `>= 2.7.3`), `appendSystemPrompt`
is accepted on create and `:resume` (`append_system_prompt`), while
`systemPrompt` remains refused.
The first-party launch audit (kimi **2.1.1**, 2026-10-07; 2.2.0 changes
neither the `acp` command nor the ACP server source) checked `kimi --help`,
`kimi acp --help` and the matching release source. The top-level CLI accepts
`--agent-file` and `--agent`, but the
[`acp` command](https://github.com/MoonshotAI/kimi-code/blob/f67e6398fb3210ad8ace970e2dfd5bcc984ed61f/apps/kimi-code/src/cli/sub/acp.ts)
passes neither to `runAcpServer`: it supplies only the data root, agent
identity and terminal-auth metadata. The
[`session/new` handler](https://github.com/MoonshotAI/kimi-code/blob/f67e6398fb3210ad8ace970e2dfd5bcc984ed61f/packages/acp-server/src/server.ts)
also supplies no agent-profile or prompt input to the engine.

The native harness can load agent profiles. Its
[`extraAgentDirs` configuration section](https://github.com/MoonshotAI/kimi-code/blob/f67e6398fb3210ad8ace970e2dfd5bcc984ed61f/packages/agent-core-v2/src/workspace/workspaceAgentProfileLoader/configSection.ts)
has no environment binding, and the ACP launcher exposes no separate config
path. Redirecting `KIMI_CODE_HOME` would also redirect credentials and saved
sessions; OAR does not use that as a prompt override or modify user config.

| Session option | Channel used by OAR |
| --- | --- |
| `cwd` | ACP `session/new` (or KAP `workspaces` + `sessions`); resume in another directory is refused. |
| `resume` | ACP `session/resume` / `session/load`, or KAP `GET /sessions/{id}` + `:resume`. |
| `model` | ACP `session/set_model` with config-update readback, or KAP `agent_config.model` with `agent.model` readback. |
| `effort` | ACP `session/set_config_option` on `thinking`, or KAP `agent_config.thinking` with required positive `agent.thinking` readback. |
| `env` | Environment of this session's subprocess and tool subprocesses; `null` removes an inherited variable ([contract](../spec/runtime-matrix.md#session-environment)). |
| `mcpServers` | ACP `mcpServers` on `session/new` and `session/resume`, or KAP `mcp_servers` on create/`:resume` (explicit `{}` clears on KAP resume). |
| `systemPrompt` | Refused on both transports. |
| `appendSystemPrompt` | Supported on KAP (`append_system_prompt` on create/`:resume`); refused on ACP fallback. |
| `name` | Refused: kimi has no verified session name setting ([session name](../spec/runtime-matrix.md#session-name)). |
| `fork`, `goals`, `endTurnProcessesOnAbort` | Refused ([refused session options](../spec/runtime-matrix.md#refused-session-options)). |

**Context (partial):** native ACP
[emits context usage after the prompt response](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/acp-server/src/session.ts#L907-L947)
from an un-awaited task. `sessionCapabilities().contextUsage` declares
`{ tokens: true, contextWindow: true }`, with one native exception: when Kimi's
model catalog has no size for the active model, native ACP omits `usage_update`
and reports no window. OAR holds the `session/prompt` answer event at most 500 ms for that
push (`usageUpdateAfterPrompt`), then records the answer as-is; this keeps
the usage record before the turn end but is not a freshness guarantee. Live
the push follows the answer by about 8 ms, so `contextUsage()` at
`turn_ended` reads the turn's own value, growing across turns, e.g.
`[20611, 20657]` (`kimi-usage-update-order.ts live`). `size` is `1048576` for
`kimi-code/k3`; a one-word turn already occupies about 20.6k tokens (the
system prompt). Per-agent usage remains unexposed.

**Compaction (KAP vs ACP):** native agent compaction exists. On **ACP
fallback**, [`/compact` dispatches a background task](https://github.com/MoonshotAI/kimi-code/blob/f9ca33376/packages/acp-server/src/builtin-commands.ts#L100-L110)
without exposing a typed compact RPC, so
`sessionCapabilities(installation).manualCompaction` is declared `unsupported` on
`<= 2.7.2-botiverse.0` and ACP sessions carry no `compaction_started` /
`compaction_ended` events. On **KAP** builds, `>= 2.7.2-botiverse.1`
pre-declares `manualCompaction` as `{ kind: "supported", activeTurn: "reject" }`
in `sessionCapabilities(installation)` while `>= 2.7.3` omits it until
`/api/v1/meta` confirms KAP; in both cases `session.compact()` is backed by
`POST /sessions/{id}:compact` and settled by WebSocket `compaction_started` /
`compaction_ended` events (`trigger: "manual"`). Kimi sends the compaction item
only at the end. The start is the `agent` frame with `compacting: true`, so
`compaction_started` has no `compactionId`; `compacting_started_at` tells a new
compaction from the same state sent again. The compaction item's
`tokens_before` and `tokens_after` become `tokensBefore` and `tokensAfter`; Kimi
writes `0` for a size it did not keep, and OAR leaves that one out. A failed compaction ends with a
`compaction` item whose `error.message` becomes the `reason`, then a
`compaction.cancelled` notice, which adds nothing. A cancelled one has no item:
the notice alone ends it as `aborted` (measured on 2.11.1). `abort()` during
`compact()` sends the same `POST /sessions/{id}:cancel` as for a turn.

### Tools, permissions, and extensions

Native ACP accepts MCP configuration and supports filesystem, terminal, and
interaction reverse calls; its permission channel handles tool approvals and
question fallback. OAR's [client](../../packages/oar/src/shared/acp/terminal.ts)
hosts terminals (`create`, `output`, `wait_for_exit`, `kill`, `release`, run
in the session `cwd` with the env overlay, output capped at 4 MiB by
default), disables client filesystem methods, and passes the session's own
MCP servers ([below](#session-mcp-servers)). Vendor-configured tools can
still run; OAR has no generic client-tool callback.

OAR keeps the historical yolo mode when `approvals` is omitted. For explicit
approval policies, ACP selects Kimi's `default` mode and KAP sends
`permission_mode: "manual"` at session creation. KAP reads the initial
`agent.permission_mode` snapshot back and refuses the session unless it is
`manual`, so a user or project `default_permission_mode` cannot silently
disable host approvals. `approvals: "host"` keeps a KAP
`interaction/approval` pending until `Session.answerApproval` maps
`allow_once`, `reject`, `cancel`, or one exact native option ID to KAP's
`approved`, `rejected`, or `cancelled` decision at
`POST /sessions/{id}/interactions/{interaction_id}` with
`{ kind: "approval", decision }`. KAP does not expose a persistent grant
through this adapter. `approvals: "decline"` sends `rejected` immediately.
KAP records `interaction/question` before dismissing it automatically.
`appRequestText` and `userQuestionOf` read the nested question list,
including the native question IDs, labels and selection rules. Kimi still
refuses `userQuestions: "host"`. A pending interaction with a blank ID or an
unknown kind stays a native frame. OAR sends no POST and leaves the ID
available for a later recognized interaction.

See the [captured protocol](../../experiments/kimi-kap-wire/README.md),
[KAP session tests](../../tests/kimi/kimi-kap-session.test.ts) and
[ACP approval vendor tests](../../sea-trial/vendor/kimi-approvals.vendor.test.ts).
Kimi's built-in read-only and in-worktree policies, plus explicit user or
project `[[permission.rules]]`, are evaluated before this fallback approval
prompt.

### Session MCP servers

On KAP, [the adapter](../../packages/oar/src/runtimes/kimi/kap-negotiate.ts)
omits `mcp_servers` when the host omits `mcpServers`. Pass `mcpServers: []`
to send an explicit empty map. The observations below concern ACP.

OAR sends `SessionOptions.mcpServers` as `mcpServers` on `session/new` and
`session/resume`, in ACP's `McpServer` shape (stdio `{name, command, args,
env}`, http `{type: "http", name, url, headers}`, `env` and `headers` as
`{name, value}` lists; `args`, `env` and `headers` always sent;
[mapping](../../packages/oar/src/shared/acp/mcp-servers.ts),
[test](../../tests/acp/acp-session-mcp-servers.test.ts)). kimi declares
`mcpCapabilities` http and sse, so http entries are sent (to an agent that
declares no http, OAR refuses one with `UnsupportedOptionError`). An empty
or repeated name fails the open before kimi starts, as does a
[reserved name](../spec/runtime-matrix.md#refused-session-options) such as
`__proto__`, which kimi would drop silently. Measured on kimi 2.1.1, and the
vendor test again on 2.2.0
([version check](../../experiments/runtime-version-checks/2026-10-15.md#kimi-code-220)),
against a scripted provider: a fresh `KIMI_CODE_HOME`, an OpenAI
chat-completions model through
`KIMI_MODEL_NAME`, `KIMI_MODEL_API_KEY`, `KIMI_MODEL_BASE_URL` and
`KIMI_MODEL_PROVIDER_TYPE=openai`, and `authenticate {methodId: "login"}`
answering `{}` for that API-key model, with no OAuth
([vendor test](../../sea-trial/vendor/mcp-servers-acp.vendor.test.ts),
[harness](../../sea-trial/harness/aimock-acp.ts)):

- Both transports attach and the model is offered each tool as
  `mcp__<server>__<tool>` (`mcp__echo__echo`, `mcp__remote__echo`), also the
  ACP `tool_call` title. kimi's source (`mcpCore/tool-naming.ts`) sanitises
  the name parts to `[a-zA-Z0-9_-]` and caps the name at 64 characters with a
  hash suffix. The tool result reached the provider as the server wrote it,
  so the server ran with the entry's `env` (stdio) or `headers` (http).
- kimi's source converts the entries in `acp-server/src/convert.ts` and holds
  them in memory only (`session/mcp/ephemeralMcpServers.ts`); a probe found no
  temporary session config file on disk. `session/fork` ignores
  `mcpServers`; OAR does not fork.
- A resume remembers none: `session/resume` given them attaches them again;
  resumed with none, no `mcp__` tool is offered.
- On a name clash the session's `echo` wins over `$KIMI_CODE_HOME/mcp.json`'s
  `echo`, the user's `userecho` is still called (answering with the user's
  credential), and `mcp.json` is
  unchanged. Probed: resuming that session without the option brings the
  user's `echo` back. kimi's source (`mergedConnectionView.ts`) suggests the
  user's same-name server is still started, only hidden; not measured.
- kimi appends a `<system-reminder>` user message (the date) after the
  prompt, so the scripted fixtures match the current turn's user messages,
  not only the last one.

**From 2.5.0, resume keeps the initial declarations:** the model sees the
original tool list, while MCP execution follows the current resume
configuration. Omitting `mcpServers` or passing an empty list leaves the old
names advertised, but calls to them fail with `Tool ... not found`. New
server names are executable without being listed to the model; the same
names with new configuration execute against the new configuration (and
receive the new credentials). To change the MCP server set on affected ACP
builds, a host should start a fresh session. OAR does not filter the native declarations or refuse
the entire resumed MCP configuration. On 2.4.1 the same controls keep
declarations and execution aligned. Evidence: fresh processes and local
providers on Linux, not real models or other platforms
([native investigation](../../experiments/kimi-mcp-resume/2026-11-04.md),
[2.5.0 comparison](../../experiments/runtime-version-checks/2026-11-04.md#kimi-250)).
The full four-variant probe (omitted, empty, same-name replacement, renamed)
reproduces on 2.6.0
([2026-11-12](../../experiments/runtime-version-checks/2026-11-12.md#kimi-260)),
and the omitted-configuration case on 2.6.2
([2026-11-13](../../experiments/runtime-version-checks/2026-11-13.md#kimi-262)).
The full four-variant direct native probe also reproduces on **2.6.2 and
2.6.3**: old names remain advertised after removal and return native
`Tool ... not found`; new names are callable but missing from the model
catalog. Same-name replacements use the new configuration. This can send
the model toward removed tools while hiding newly supplied tools
([November 17 evidence and source](../../experiments/kimi-mcp-resume/2026-11-17.md)).
Tracked in [upstream #5036](https://github.com/MoonshotAI/kimi-code/issues/5036)
and [OAR #899](https://github.com/botiverse/oar/issues/899), which remains open.
CI tests 2.11.0 for both scripted-provider behavior and login. Its MCP controls
assert the observed version boundary: from 2.5.0 removed names stay advertised
and fail when called; same-name replacements execute against their new
configuration. Restore aligned declaration assertions after a fixed native
release passes the omitted, empty, same-name and renamed controls. This
baseline update does not declare the upstream limitation fixed.

The credentials reach kimi only in the open request's params, which OAR does
not record (it records the answers, every `session/update` and vendor
notification). A probe found none in the ACP traffic, kimi's stderr or kimi's
files; the vendor test asserts no record holds one. A failed open's error
message and stack are redacted (`[redacted]`).

[Host-served tools](../spec/runtime-matrix.md#host-served-tools) attach as
any http entry. kimi does not hand the server's `instructions` to the model
(kimi 2.1.1), so guidance the model needs belongs in the tool descriptions.
`kimiRuntime.mcpToolsListChanged` is `"none"`. After
`notifications/tools/list_changed`, Kimi keeps the opening set for its next
model request. The vendor controls observed this on 2.2.0, on 2.6.3 with an
already discovered catalog, and on 2.8.0 after cold startup. From 2.9.0 Kimi
answers the notification with a new `tools/list` within a second, yet the next
model request, ten seconds later, still carries only the opening set (2.9.0
and 2.9.1, both catalog modes, 2026-12-10).
[Vendor controls](../../sea-trial/vendor/kimi-mcp-catalog.vendor.test.ts).

Kimi 2.6.0 through 2.7.3 have a separate startup limitation. Tools from an MCP
server that answers its initial `tools/list` slowly can be missing from the
model-facing catalog for that session, even though native discovery succeeds.
OAR cannot repair the native snapshot by waiting before the first prompt.

A 2.6.3 Linux served-tool control held the initial list for 6.5 seconds.
The first request omitted the tool even when the prompt followed release.
The in-process server normally answers promptly. The omission has also
occurred in CI with no added delay.

Earlier fixed-delay controls passed on 2.4.1, 2.5.2 and 2.5.3.
Kimi 2.8.0 fixed the initial catalog snapshot. With a one-second delay,
2.7.3 omitted the tool on both turns of the cold-start control. On 2.8.0,
both turns offered it. The prepared control offered the tool on both
versions, and neither version listed tools again after notification.
[Upstream issue](https://github.com/MoonshotAI/kimi-code/issues/4904),
[fix](https://github.com/MoonshotAI/kimi-code/pull/5240),
[direct ACP reproduction](../../experiments/kimi-mcp-startup/README.md),
[November 25 runtime check](../../experiments/runtime-version-checks/2026-11-25.md#kimi-initial-mcp-tools).

### Process ownership, installation, and account usage

**Mapped:** OAR owns the spawned process. Native ACP close tears down a live
session; delete is a separate operation. Disposal cancels active work,
attempts the advertised `session/close`, kills the process, and disposes
hosted terminals. On POSIX the process and each hosted terminal command
lead their own process groups, so `terminal/kill`, release, and disposal reach
what they started, and a runtime still running a grace period after SIGTERM
(10 s, or `OAR_KILL_GRACE_MS`) is SIGKILLed with its group
([test](../../tests/session-dispose.test.ts)). That SIGKILL, or the
runtime's exit if that comes first, also takes its descendants that left
its group, read from the process table when the kill begins and before the
SIGKILL (as for [claude](claude.md#process-ownership-environment-installation-and-account-usage)).
It does not delete persisted native sessions.

On Windows, OAR's common ACP session code uses `taskkill /T /F` for disposal and
the abort fallback, including the runtime behind its launcher and its
descendants ([test](../../tests/session-dispose.test.ts)). See
[host-exit cleanup and limits](../spec/record-stream.md#the-rules).

[Installation detection](../../packages/oar/src/runtimes/kimi/installation.ts)
uses `OAR_KIMI_BIN` alone when non-empty; otherwise it checks PATH `kimi`, `$KIMI_INSTALL_DIR/bin/kimi`,
`~/.kimi-code/bin/kimi`, and the legacy `kimi-code` name, probing
`kimi acp --help` with 30-second timeouts; it does not prove compatibility
with Python kimi-cli. When none is found,
[`install`](../../packages/oar/src/runtimes/kimi/install.ts) runs Moonshot's
native installer, `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`
([README](https://github.com/MoonshotAI/kimi-code#install); macOS and Linux;
[runtime install](../spec/install.md), [sandbox run](install.md)). OAR uses
that method because its copy is the native one `kimi upgrade -y` updates (it
answered "already up to date" for it, where an npm copy gets the manual
command); the installer records region `mainland-cn`, so `checkUpdate`
reads `code.kimi.com`.

The region marker (`~/.kimi-code/region`) only seeds the first login: once
signed in, the login's own host decides. So a copy from this installer signs
in to Moonshot's mainland China service by default. People outside mainland
China sign in with `kimi login --region global`, or pass `region: "global"`
to `kimiRuntime.login` (see below). The installer never overwrites an
existing marker.

`checkUpdate` reads the release pointer kimi's own updater installs from, and
`upgrade` runs `kimi upgrade -y`; a kimi older than 0.43.0 has no
non-interactive upgrade, so `upgrade` answers `unsupported`
`requires_terminal` ([runtime updates](update.md)).

[Account usage](../../packages/oar/src/runtimes/kimi/account-usage.ts)
resolves the managed `kimi-code` provider through `kimi provider list --json`
(honouring `KIMI_CODE_BASE_URL`, `KIMI_CODE_OAUTH_HOST`, `KIMI_CODE_HOME`).
A nonzero provider-list exit or a response without the managed provider
returns `unsupported/auth_configuration_unavailable`; non-file credential
storage returns `unsupported/unsupported_auth_storage`. A timeout, failed
spawn or signal exit rejects. On Linux and macOS, with native OAuth locking
enabled, it starts an owned loopback Kimi Web service and reads
`/api/v1/oauth/usage` and the best-effort `/api/v1/oauth/userinfo`.
Kimi calls its own `ensureFresh`, locks
its credential slot, re-reads it under the lock and performs any refresh and
credential writes. OAR never rotates or writes these credentials. The native
quota response supplies five-hour, weekly and monthly ratios and Extra Usage
headroom. A native `quota` object whose `usages` field is absent or an empty
object returns `unsupported/quota_unavailable`,
matching native Kimi's normal "No usage data available." display in
[`buildManagedUsageSection`](https://github.com/MoonshotAI/kimi-code/blob/b0de2fbd2de04d87689225aafd3912e5d193b62d/apps/kimi-code/src/tui/components/messages/usage-panel.ts#L117).
This means no quota configuration was exposed, not zero usage or a particular
account plan. A missing or non-object `quota` value rejects as malformed;
other `usages` values with no usable rows also reject.
The direct reader projects the same `usages` rows from the service's own field
names (`limit_5h`, `limit_7d`, `limit_month_total`, `limit_month_code`), and
falls back to the older `usage`/`limits` format when none is usable. It skips
unusable rows and keeps usable quota windows; malformed present data
rejects only when no usable window remains. An absent quota or empty `limits`
without other quota data returns `unsupported/quota_unavailable`. The
[native empty-response observation](../../experiments/kimi-empty-quota/README.md)
records the same account's successful response and TUI display without
account identifiers or response values.

Kimi deliberately skips this lock on Windows and when
`KIMI_DISABLE_OAUTH_LOCK=1`. OAR does not launch the refreshing Web path in
those cases. It reads `expires_at` locally: an expired access token with a
refresh token returns `unavailable/access_token_expired` without HTTP; that
result does not assert that the refresh token is valid or ask the user to
sign in. An expired token with no refresh token requires reauthentication.
A fresh or unknown-expiry token uses the existing direct `/usages` and `/me`
path, without a refresh. From 2.10.0 `kimi provider list` itself renews a due
login before OAR reads the file, also without the lock, so an expired login is
then readable on Windows too. A malformed HTTP header is rejected without quoting
it. Unknown expiry is not evidence of expiry.

Without the lock, two Kimi processes that start while a login is due send the
same refresh token. The login host refuses the second; Kimi (2.10.2, 2.11.0)
waits 100 ms, re-reads the file and, if the first has not saved its login by
then, marks the login as rejected, sometimes over the saved one, which signs the
user out. Kimi also saves with a single rename, which Windows refuses while
another process has the login file open; the old login is retired by then. So
while a login is due and Kimi takes no lock, OAR's account usage, authentication,
model and skill queries in one host process let one of them start Kimi first,
and do not open the login file until that process has exited. Then, or after the
kill grace period, the others start together. Sessions, other hosts and the
user's own `kimi` are not covered.

An absent credential is `reauth_required/credentials_missing`. A native
persisted revocation marker, or a usage endpoint's explicit 401/403, is
`reauth_required/credentials_rejected`. Native refresh errors lose their HTTP
status in the Web envelope, so OAR reads the native revocation marker after
an error instead of parsing its message; network/other failures preserve
credentials and reject. Endpoint 404 remains unsupported. Raw native error
messages and credential paths are not exposed.

The Web process writes native logs, indexes and its persistent server token;
it creates no model session or prompt for these queries. Cold Web startup
measured about two seconds on Linux, in addition to provider discovery.
The whole reader deadline covers discovery, Web startup and HTTP; owned
shutdown continues if the deadline expires. Native lock acquisition is not
reimplemented by OAR. Two native processes with the lock refreshed once;
with the native lock disabled they both sent refresh requests. This is not
Windows platform evidence. The same source enables locking on macOS, whose
native CI exercises this reader. [Reproduction and measured versions](../../experiments/kimi-expired-usage/README.md).

OAR gates first Web startup in-process per resolved Kimi home, shared by
account usage and skill discovery. Missing or whitespace-only `server.token`
content enters the gate; native-accepted nonempty content bypasses it. The
check discards token content immediately and never writes it. Readiness, exit
or failed startup releases ownership, while queries can continue concurrently.
Queueing consumes the original reader deadline; cancellation cannot release
another owner and failed starts are never retried. Symlink aliases share the
gate, but other host processes are outside its scope. Native 2.4.1 and 2.6.3
controlled first-creation races produced 3/6 HTTP 401 failures without a
gate and 0/6 with startup coordination. The current actual usage adapter
also passed 6/6 reads. This does not identify the original macOS CI failure
or solve background OAuth refresh shutdown. Once a release fixes first-token
creation in [upstream #5035](https://github.com/MoonshotAI/kimi-code/issues/5035)
and passes the same before/after controls, restrict or remove this gate.
[Reproduction, warm controls and timing](../../experiments/kimi-web-startup/README.md).

From 2.10.0 every `kimi web` and `kimi acp` process also refreshes a login due
for renewal (under five minutes, or under half of its lifetime, left) as soon
as it starts, to ask `/client_configs` (and `/client_configs/batch` from
2.12.0) for client config values such as a system prompt addition. No setting
turns this off. 2.6.3, 2.7.3 and 2.9.1 sent no request in the same skills,
sign-in status and model queries. `kimi acp` waits at most about two seconds
for that refresh on EOF or SIGTERM: in 2.10.2 controls a refresh answered after
three seconds left the retired refresh token on disk, and the next usage read
returned `reauth_required/credentials_rejected`. OAR therefore stops an ACP
query's process only once no fresh `<home>/oauth/*.lock` remains, and gives a
due login one second to take that lock. The wait is bounded by the kill grace
period (ten seconds, `OAR_KILL_GRACE_MS`), and a caller's own deadline still
answers on time. A build that does not refresh at startup pays that second only
while a stored login is due. Not covered: a refresh slower than the grace
period, a host that exits during the wait, and one with no lock to see (Windows,
`KIMI_DISABLE_OAUTH_LOCK=1`) beyond that second and Kimi's own two.

Both read-only Web entrypoints set
`KIMI_CODE_MODEL_CATALOG_REFRESH_ON_START=0` and
`KIMI_CODE_MODEL_CATALOG_REFRESH_INTERVAL_MS=0` in the child environment,
including when caller settings enable them. They do not change caller
variables or user configuration. These native switches disable unrelated
background model-directory refresh; `/oauth/usage` still explicitly refreshes
credentials under Kimi's native lock when needed. Source and measured scope:
[read-only refresh experiment](../../experiments/kimi-readonly-refresh/README.md).

Without these switches, even a single skills query can start a background
OAuth refresh and stop the process after the server rotates its refresh token
but before Kimi saves the replacement. A later refresh submits the old value;
Kimi may clear both credentials after rejection. In synthetic 2.6.3 controls,
this happened in 3/3 sequential reads; the actual adapter with the switches
passed 3/3 sequential and 3/3 concurrent reads. Disabling the OAuth lock only
for a later usage read avoids another refresh but cannot recover a token lost
by earlier skill discovery. This fix does not change session processes or native processes started by
other hosts.
The lifecycle loss is tracked in
[upstream #5034](https://github.com/MoonshotAI/kimi-code/issues/5034). Reconsider
the background-refresh overrides only after a native release addressing it
passes the sequential, concurrent and interrupted-refresh controls with native
defaults. Native shutdown and the bounded cleanup described below remain
necessary; an issue closure alone does not establish safe persistence.

Once a Web process is ready, both readers send authenticated native
`POST /api/v1/shutdown` with a fresh cleanup signal and await actual exit.
Descendant ownership is captured before this request. A cancelled query
cannot abort its own cleanup request. Usage rejects and skills return their
timeout result at the original deadline; owned shutdown continues in the
background. Startup failures before readiness retain bounded process cleanup.

The native shutdown request and exit have a separate grace period, the ordinary
kill grace (ten seconds, `OAR_KILL_GRACE_MS`). Kimi finishes a refresh in flight
and then exits by itself: after 1.4, 2.9 and 5.9 seconds on 2.10.2 for replies
delayed by 1.5, 3 and 6 seconds. An earlier two-second grace lost the
replacement when a synthetic reply took four. A failed request or grace expiry
invokes the existing process-tree cleanup and its escalation bounds. This is
not a remote-service latency guarantee. A native crash, early exit or failed
shutdown can also interrupt persistence within the grace period. No result
asserts credential safety from a timer or an exit code alone.
[Cancellation, deadlines and retained states](../../experiments/kimi-readonly-refresh/README.md#native-shutdown-and-deadlines).

Profile identity remains best effort: plan, email and nickname are projected
without phone/account IDs. Phone sign-ins may expose a display name without
an email. Account quota and ACP `/usage` (session token/context accounting)
are distinct APIs; neither supplies the missing child-agent usage stream.

## Runtime login and logout

[src, env] Verified against the npm `@moonshot-ai/kimi-code@2.3.3` bundle
(`apps/kimi-code/src/cli/login-flow.ts`, `src/utils/open-url.ts`,
`packages/acp-server/src/server.ts` and `packages/oauth/src/`). OAR drives
`kimi login` over private pipes and relays the URL and device code printed on
stderr. Kimi owns polling, credentials and model provisioning. A native
`Logged in to ...` marker establishes success, then OAR checks authentication.
No token, arbitrary stderr or account identity reaches events or results.
Login and logout require Kimi 2.3.3 or later; an older version returns
`unsupported/version_unsupported`.

`KimiLoginOptions.region` accepts `mainland-cn` or `global`. With no option,
Kimi resolves endpoint environment overrides, its saved OAuth reference, the
install-region marker and finally mainland China. Explicit endpoint overrides
also take precedence over an explicit region. Kimi does not report the actual
region in its result, so OAR supplies no inferred account fields.

`openBrowser: false` uses a per-login private PATH helper because native Kimi
ignores `BROWSER`. Kimi resolves PATH itself, excludes candidates inside its
working directory, then calls `execFile` with the absolute executable path.
OAR supplies a no-op `xdg-open` on Linux, `open` on macOS, or a private copy
of Windows `hostname.exe` named `powershell.exe`. The latter cannot open a URL
with Kimi's PowerShell flags. No shell profile or host environment is modified.
The helper is removed after the login process exits. If a helper cannot be
created outside Kimi's excluded directory, or the platform is unsupported,
login returns `unsupported/browser_suppression_unavailable` before launching.
The login and credential-storage paths do not use these commands for anything
else; native credential storage is file-based.

`authStatus` starts `kimi acp`, initializes and calls
`authenticate {methodId: "login"}` without opening a session. Success means
native readiness, `-32000` means `logged_out`, and other failures or the
20-second deadline mean `unknown` with a generic explanation. It never
requests device authorization or starts login. Both the readiness check and
its OAuth-summary fallback read cached credentials without refreshing them.
This is not proof that every part of ACP startup is local-only, so this reader
does not declare `localOnly`. It returns no inferred email, credential form or billing basis.
On Kimi 2.6.3, the native Web profile returned a nickname after a successful OAuth refresh. After a rejected refresh it returned an error with no account details. [Account controls](../../experiments/remembered-accounts/README.md).

Login, status and logout use the same explicit `env` overlay as sessions.

A failed, timed-out or cancelled login does **not** guarantee the old
credentials are unchanged. Kimi may mark a rejected refresh as invalid; after
device authorization it saves the new token before fetching models and
printing success. OAR does not roll back these native writes. Re-read
`authStatus` after an unsuccessful login. A successful login also updates the
managed provider, model aliases, default model/thinking and service settings.
These are native changes to user configuration.

`logout` calls native ACP `logout`, then re-reads authentication. Native logout
removes its stored credential and managed configuration; it does not revoke
the token on the server. API keys from the environment are untouched. A native
logout followed by an authenticated status is `failed/still_logged_in`.

The [native OAuth regression](../../sea-trial/vendor/kimi-login.vendor.test.ts)
runs Kimi against a local OAuth/model server with isolated storage. It checks
browser-command execution both permitted and suppressed, native model and
credential writes, status without login, logout, cancellation and a failure
after the credential write. Linux passed on 2026-10-28 (`check-native` in
`ci.yml`); macOS (`macos-check`) and Windows (`windows-native`) run the same
test daily in `platform-matrix.yml`. These
tests use synthetic credentials. The browser helper must be gone after login;
its exit is checked from the surviving test process because native Kimi can
exit before its own browser callback runs
([controlled evidence](../../experiments/kimi-login-exit/README.md)). Run locally with
`OAR_TEST=kimi-login pnpm vitest run sea-trial/vendor/kimi-login.vendor.test.ts`
and an installed Kimi 2.3.3 or later (CI pins 2.11.0; `OAR_KIMI_LOGIN_COMMAND`
selects its executable).

[env] Real account validation on 2026-10-29 used Kimi 2.3.3 on xxwork
(Linux x64) through main OAR at `a2840bd` (0.76.0), with the account owner's
authorization. `kimiRuntime.login(installation, interaction, { region:
"global", openBrowser: false })` relayed the device URL/code; after the owner
authorized it, login returned `logged_in` and a separate
`kimiRuntime.authStatus(installation)` returned `logged_in`. A fresh session
reported model `kimi-code/kimi-for-coding` and completed one prompt, replying
exactly `KIMI_GLOBAL_OK`. The session was disposed and the login retained.
`usage().value.total` remained `null`; the reported 20,100 context tokens out
of 1,048,576 describe occupancy, not consumption. This establishes real global
login, readiness and one model turn on Linux, not live logout, renewal,
mainland-region or cross-platform account validation.

## Verification and open gaps

[`experiments/live-contract.ts kimi`](../../experiments/live-contract.ts)
covers the promises above on the real login: `basic`, `multi-turn`,
`tool-detail`, `busy-and-late-control`, `steer` (skipped: the session
has no `steer`), `queue`, `abort`, `dispose-mid-turn`, `cursor`, `resume`,
`subagent`, `kill-runtime`, `bad-model`. [`kimi-wire-tap.ts`](../../experiments/kimi-wire-tap.ts) checks
the raw JSON-RPC below the SDK against the record stream: one shell-tool turn
is outbound `initialize`, `authenticate`, `session/new`, `session/set_mode`,
`session/prompt`, `session/close`, all answered; inbound 49 `session/update`
notifications (`available_commands_update` 1, `current_mode_update` 1,
`config_option_update` 1, `session_info_update` 1, `agent_thought_chunk` 22,
`tool_call` 1, `tool_call_update` 14, `agent_message_chunk` 7, `usage_update`
1) and four `terminal/*` requests (no vendor extension notification, no
unknown method), every one reaching the stream with the same count
(`missingFromStream: []`).
[`kimi-usage-update-order.ts`](../../experiments/kimi-usage-update-order.ts)
separates fixture and live modes;
[`kimi-steer-or-queue.ts`](../../experiments/kimi-steer-or-queue.ts) covers
`steerOrQueue()`.

[ACP tests](../../tests/acp/acp-session.test.ts) and
[model/usage tests](../../tests/acp/acp-session-model-usage.test.ts) use a fake
executable for the record skeleton, control accept/reject, early model
updates, and late/missing usage updates (the usage record is deliberately
held before the turn end).
[Wire-shape tests](../../tests/acp/acp-kimi-wire-shapes.test.ts) pin the
0.42.0 tool frames (title-only opening, late `rawInput` as `tool_call_input`, terminal-reference
completion, the Agent report) and the dispose-after-death answer.
[Login tests](../../tests/login/kimi-login.test.ts) check ACP login
(`methodId: "login"`), and [app-request tests](../../tests/app-requests.test.ts)
classify the recorded 0.38.0 prompt requests. CI pins Kimi 2.11.0 using a local
scripted provider: [ci.yml](../../.github/workflows/ci.yml) runs `kimi-aimock`
on Linux, and daily [platform-matrix.yml](../../.github/workflows/platform-matrix.yml)
runs it on macOS. Windows runs the same
suites after main pushes in the separate
[ACP observation workflow](../../.github/workflows/acp-windows.yml), because
startup or MCP timeouts remain intermittent and unexplained. The shared
suite reports capability skips separately.
[CI scope and evidence](../../experiments/acp-ci-2026-10-29.md).

Open gaps: questions (no `request_permission` arrives under yolo), post-turn
compaction, whether every kimi tool opens with its name as
`title`, abort effects on background children, concurrent same-ID
controllers and in-flight work across OAR subprocesses, and any child usage
(the transport carries none). [Session MCP servers](#session-mcp-servers)
ran against a scripted provider only, not on the real login and model, and
their vendor test runs in CI (`OAR_TEST=kimi-aimock`); whether
a hidden same-name user server still starts is unmeasured. Install by
region is open too: the install script's comments name a global mirror
(`code.kimi.ai/kimi-code/install.sh`, which records region `global`), but
Moonshot's README documents only `code.kimi.com`, so `install` runs that one.
Choosing an installer source by region still needs a documented global
mirror; the runtime login region option does not change the installer source. Keep native API capabilities,
transport limitations, OAR omissions, and unexecuted checks separate when
designing or claiming support.

## Disallowed tools

`SessionOptions.disallowedTools` is refused before launch and declared in
`refusedSessionOptions`. Kimi profiles support `disallowedTools`, but
`kimi acp` starts the ACP server without forwarding root CLI profile
options, and has no session tool-denial overlay. OAR does not replace the
user's selected agent profile or redirect the whole native home to emulate
one.

Evidence and verification limits: [tool-denial audit](../../experiments/disallowed-tools-2026-10-08.md).

## Launch arguments

On KAP candidates (`>= 2.7.2-botiverse.1` or `>= 2.7.3`), `SessionOptions.launchArgs`
go after `web --json --host 127.0.0.1 --port 0`, and managed flags (`--json`,
`--host`, `--port`, `--open`, `--no-open`, `--socket`, `--remote-control`,
`--rc`, `--dangerous-bypass-auth`, `--allow-remote-shutdown`,
`--debug-endpoints`, `--managed-by`) are rejected before spawn. On `kimi acp`
fallback, `SessionOptions.launchArgs` go after `acp`. `kimi acp` reads only its own options there (`--login`, `--region`) and exits on any other (2.1.1); the root command's options, placed before `acp`, do not reach the ACP server either, so kimi ACP fallback has no useful launch argument. OAR passes them unchecked and never records them; give them again on resume. See [launch arguments](../spec/runtime-matrix.md#launch-arguments).

## Additional directories

On KAP, `SessionOptions.additionalDirectories` registers extra directories
through `POST /workspaces` at session creation; on ACP fallback,
`SessionOptions.additionalDirectories` goes to ACP
`session/new.additionalDirectories` only when initialize advertises that
session capability. Paths resolve against cwd. The provider request of a
newly created session contains the extra directory (kimi 2.2.0,
[vendor test](../../sea-trial/vendor/additional-directories.vendor.test.ts)).

**A non-empty list on resume is refused before starting Kimi**, with
`UnsupportedOptionError` on `additionalDirectories` explaining that it has
no effect on resume. Native resume/load warn and ignore the field; a cold
resume probe (kimi 2.1.1) never included the newly requested directory. Omission or empty
leaves native restoration alone; OAR does not reconstruct workspace state
from an older conversation's context.

[Evidence and verification limits](../../experiments/additional-directories-2026-10-11.md).

## Structured output

`SessionOptions.outputSchema` is declared refused and fails before launch.
No final-answer schema channel was found through the selected Kimi ACP
interface or its launch configuration. OAR does not imitate native output
constraints by adding prompt instructions.

[Native channel audit](../../experiments/structured-output-2026-10-11.md).

## User configuration

`userConfiguration: "exclude"` is declared refused before launch; omission
and `"include"` preserve native behavior. Moving `KIMI_CODE_HOME` while
linking `credentials/` and `oauth/` and copying `device_id` hides native
history. Sharing the session directory and index files does not fully fix
that: Kimi 2.3.1 atomically replaces the `workspaces.json` symlink with an
independent file. A new workspace then exists only in the temporary home's
catalog, while `session_index.jsonl` contains temporary session paths.

The [local probe](../../experiments/kimi-user-configuration/README.md)
retains the nuance: explicit cwd/id resume after cleanup succeeded, but the
original workspace catalog had already diverged. That is not safe sharing
of user data, so OAR does not implement the workaround. The experiment uses
a local provider and synthetic state; it makes no OAuth refresh claim.

## Orientation query costs

`listModels()` starts an ACP process, initializes and authenticates the
native channel, then opens a temporary native session to read its model config
option. It closes the native session/process without a model prompt. This can
load workspace configuration and contact the account service. `authStatus()`
also starts `kimi acp` and does not declare `localOnly`, so local orientation
skips it; it is available at account depth. A model catalog is not used to
infer authentication.

## Reader environment

Installation and model listing accept the session-style `env` overlay.
Account usage also uses it for the provider CLI and credential paths, but
rejects actual changes to its fixed host HTTP/TLS variable list before any
process or request ([usage environment](../spec/account-usage.md#environment)).
No host environment is temporarily changed.

### Independent skill provenance

Native skill sources builtin/user/project map directly to `scope`; extra maps
to other. The original `source` remains present. This catalog supplies no
plugin identity, so `plugin` remains absent. See
[skill provenance](../spec/inventory.md#skill-provenance).

## Failures

**KAP (`>= 2.7.2-botiverse.1` / `>= 2.7.3`):** WebSocket `turn.ended` structured
errors (`turn.error.code`, `status_code`, `end_reason`) map through
[`kapFailedTurn`](../../packages/oar/src/runtimes/kimi/kap-failures.ts) to OAR
`FailedTurn` failure classes (`auth` with 401 `credential: "rejected"`,
`rate_limited`, `overloaded`, `model_unavailable`, `model_refused`,
`input_too_large`, and `limit_reached`). HTTP control and open rejections map
similarly (`401` to `RuntimeFailureError("auth")` or `auth` failure, `429` to
`rate_limited`, `400` to `invalid_request`).

**ACP fallback (`kimi acp`):** measured on Kimi **2.1.1** against a scripted OpenAI provider
([failure evidence](../spec/runtime-matrix.md#failure-evidence),
[shared ACP classifier](../../packages/oar/src/shared/acp/failure.ts)).

| cause | what Kimi reports | oar |
|---|---|---|
| missing login | open `-32000` "Authentication required" | `RuntimeFailureError` (`auth`) |
| invalid key | prompt `-32000` "Authentication required: 401 ..." | failed turn (`auth`) |
| unknown model | open `-32603` "Internal error", `data.details` "Model ... is not configured" | plain error (prose only) |
| unentitled model (404), rate limited, usage limit, billing | turn completes (`end_turn`), no message | completed turn (no failure) |
| server error, overloaded | turn completes (`end_turn`), no message, after ~140 s | completed turn (no failure) |
| oversized context | compaction messages ("Compaction cancelled."), then `end_turn` | completed turn (no failure) |

Kimi records provider failures in its private `wire.jsonl` (`turn.ended`
`reason: failed`), but answers the ACP prompt `end_turn` with no message; OAR
reads only the ACP stream and therefore records `completed`. No `resetsAt` is
reported.
