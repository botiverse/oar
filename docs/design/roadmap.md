# Design roadmap

This plan follows [system.md](system.md). It is a sequence of evidence-backed
increments, not a promise to add every feature listed.

## Shipped foundation

- A provider-independent runtime registry with installation (including multi-stage
  user-space Node.js 24 LTS bootstrap, live `InstallOptions.onProgress` reporting
  and `InstallOptions.signal` cancellation),
  model, account usage, native inventory, dictation, update check and session entry points.
- One lossless, attributed, resumable record stream with explicit, typed
  controls (`prompt`, `steer`, `queue`, `withdraw`, `abort`, `deliver`,
  `dispose`), input identity and origin, images, and task events for runtime
  background work.
- Read models over that stream: status, conversation, session view, usage,
  context, tasks.
- `@botiverse/oar/agents` and `oar mcp`: subagents on any runtime, reported
  back through a host-owned hook.
- `serveMcpTools`: tools the host implements, served to any runtime that
  takes MCP servers, with server instructions and a tool list the host can
  replace mid-session (`Runtime.mcpToolsListChanged` says whether a running
  session sees the change).
- Runtime config forms (`@botiverse/oar/forms`): each runtime describes its
  settings as data a host renders and may only narrow
  ([capabilities](capabilities.md#a-form-for-choosing-settings)).
- Capabilities as types ([capabilities](capabilities.md)): absent members for
  missing operations, `UnsupportedOptionError` for refused options
  (`ResumeCwdError` when a resume cannot honor or confirm its directory),
  `ModelConfirmationError` when opening cannot confirm the requested model,
  synchronous `installedSessionCapabilities(runtime, installation)` via
  `@botiverse/oar/capabilities`, declared credentials (`Runtime.credentials`),
  and native payload reachability and read-backs.
- Runtimes whose SDK or engine the host installs and hands over
  (`createCursorRuntime`, plus `createPiDurableRuntime` under
  `@botiverse/oar/pi-durable`), community runtimes under
  `@botiverse/oar/community` (`createMorphRuntime`, `createCybionRuntime`,
  `createDimRuntime`, `createBubRuntime`, `createMiniMaxCodeRuntime`, `createFxRuntime`,
  `createVibeRuntime`, `createOiRuntime`, `createOmpRuntime`),
  optional Pi SDK and Bottega CLI packages in `@botiverse/oar`, one package entry per
  built-in runtime (`@botiverse/oar/runtimes/<id>`, with driver-native session or thread
  inspection on Claude, Codex and OpenCode, and native control on Claude and Codex) so a host loads only what it uses,
  and a clean-install check of the published packages.
- Placement as a declared runtime choice ([system](system.md#placement)):
  `Runtime.execution`, Pi through its own RPC process
  (`createPiRuntime({ execution: "subprocess" })` or standalone `command: "pi"`),
  Cursor's SDK in a Node child per session with an environment and optional launcher
  the session chooses (`createCursorRuntime({ execution: "subprocess", sdkModule, envBase, childProcess })`),
  and `withPlacement` for
  shared or isolated runtime processes. No native runtime is admitted to
  shared placement today.
- Interrupt delivery for runtimes without steer
  (`deliver(input, { when: "interrupt", maxWaitMs, merge })`), sessions that
  skip user-level configuration (`userConfiguration: "exclude"`), background
  memory control (`nativeMemoryDefault`, `SessionCapabilities.nativeMemory`),
  session-log upload control (`SessionOptions.sessionLogUpload`), native permissions
  inheritance (`SessionOptions.nativePermissions: "inherit"`), service tiers
  (`SessionOptions.serviceTier`, `serviceTierFallback`, `Session.serviceTier()`),
  and login, logout and status in the environment a session uses (`env`,
  `userShellEnvironment()`).
- Native controls and read-backs with attributable results: manual compaction
  (`Session.compact`, `Runtime.manualCompaction`), single-task stop
  (`Session.stopTask`), account limit resets (`Runtime.redeemLimitReset`; claude's through its
  interactive UI with `Runtime.inspectLimitResets`),
  ending an aborted turn's processes (`endTurnProcessesOnAbort`), measured
  resume timing (`Runtime.resumedSessionOptions`), bounded retention by
  eliding old frame content (`retainedBytes`) and capping retained record
  count with incremental projections (`retainedRecords`), attributed latest model
  request (`SessionOptions.modelRequests: "latest"`, `Session.lastModelRequest`),
  effective tool names reported by the runtime (`Session.tools`),
  host question answering (`SessionOptions.userQuestions: "host"`, `Session.answerQuestion`),
  host-managed approvals (`SessionOptions.approvals: "host" | "decline"`, `Session.answerApproval`, `approvalOf`),
  between-turn live configuration (`Session.configure`),
  suggested minimum versions (`@botiverse/oar/suggested-versions`),
  native persisted file location (`Session.nativeSessionFile`), and one-shot
  forked questions (`Runtime.sideQuestion`)
  ([decisions](decisions.md), [model-request](../spec/model-request.md)).
- Mock, aimock, vendor, experiment and live validation layers, with voyage
  logs as durable evidence.
- Bounded `orient()` snapshots with local, account and models depths, explicit
  missing evidence and opt-in customization inventories. Hosts own readiness
  policy. [Contract](../spec/orientation.md).

## Next increments, in dependency order

### 1. Make actions self-describing

**Shipped:** a rejected control carries a typed `code` beside the prose
`reason` (`aborted`, `busy`, `no_active_turn`, `not_queued`, `unsupported`,
`runtime_exited`, `session_released`, `disposed`, `runtime_refused`,
`session_not_found`, `error`); `Session.status()` is a query whose
`busy` matches its `running`; `awaitIdle` and `promptAndWait` (with
`timeoutMs` and `signal`) write the wait, abort and settle sequence once;
`TurnOutcome` `failed` carries `FailureClass` (with `credential`, `status`,
`resetsAt` and `rateLimitType` where the runtime says them) and `failureAdvice`
turns a class into a retry policy. Spec: [record-stream.md](../spec/record-stream.md),
[runtime-matrix.md](../spec/runtime-matrix.md#failure-evidence); regression:
`tests/turns.test.ts`; sea-trial: `session.single-active-turn`.

**Open:** runtimes whose failure prose carries no structured classification
still land in `unknown` (or lack structured resets such as `rate_limited`
backoffs).

**Acceptance:** a caller can choose retry, queue, hand off or stop without
parsing prose; rejected input is provably caller-owned.

### 2. Make continuation first-class

What a native resume keeps after a crash is measured per runtime in
[crash and resume](../runtimes/crash-resume.md), and open-time resume failures
surface through `SessionNotFoundError`, `SessionUnavailableError`, and
`ResumeCwdError`. OAR exposes no speculative handoff JSON envelope or offline
validator while storage, delivery logs, and recovery policy (`resume`, `fork`,
or rollover) belong to each host
([decision](decisions.md#no-speculative-continuation-handoff-envelope-or-offline-validator-2026-12-22)).

**Gate:** a production host demonstrates nontrivial, runtime-independent
handoff derivation over OAR facts shared by two or more hosts without encoding
host policy verdicts.

**Acceptance:** when gated in by real host demand, a new worker can evaluate
the shared facts without duplicating runtime-specific rules and explain every
irrecoverable gap.

### 3. Make evidence economical

Add bounded replay and projection helpers only for measured needs. Prefer
incremental folds and cursors to rescanning unbounded logs; keep the voyage
format versioned and forward compatible.

**Shipped and verified.** The kernel maintains projections across record
eviction. Hosts can fold ordered batches into a published session view and
resume from its stream cursor. The [long session experiments](../../experiments/session-view-replay/README.md)
cover interleaved agent tools, bounded retention and reconnects with a host
archive. [Reconnect tests](../../tests/retained-replay.test.ts) check that
overlapping replay and restored gaps produce the offline view without
reissuing controls. A complete reconstruction still requires the host to
preserve the records and payloads it needs beyond the in-memory window.

**Acceptance:** live reconnect and offline replay produce equivalent
projections without duplicate controls.

### 4. Change model and effort without a restart

**Shipped at open:** `SessionOptions.model` and `effort` apply at open and are
read back against the runtime's own report; each adapter refuses an open the
runtime does not confirm. The caller was Ferry, which switches model and
effort between turns by resuming and must show the level the runtime really
runs; the runtimes otherwise lose a level silently (claude ignores an unknown
one with a stderr warning, lowers `xhigh` to `high` on a 4.6 model and sends
none for haiku, pi clamps, and a `config`
override on codex's `thread/resume` rebuilt the thread onto `config.toml`'s
model). Effort is reported by the `effort` event, `Session.effort()`
and `SessionView.effort`. Regression: per-adapter unit tests, sea-trial
`session.effort-never-substituted` and
`session.effort-listed-levels-apply-across-resume`, and
`effort.vendor.test.ts` on the aimock backends.

**Shipped for Codex:** `Session.configure({ model?, effort? })` changes a
running Codex `>= 0.133.0` session's model and/or effort between turns through
`thread/settings/update`, recording the request and answering from the
runtime's `thread/settings/updated` read-back
([contract](../spec/configure.md),
[runtime](../runtimes/codex.md#live-configuration)).

**Shipped for Kimi ACP fallback:** `Session.configure({ model?, effort? })`
uses Kimi's `session/set_model` and `session/set_config_option` (`thinking`)
whenever the opening response reports the `model` selector, checking the
active or switched model's `thinking` selector before applying effort and
rolling back combined `{ model, effort }` changes on refusal
([contract](../spec/configure.md#kimi-acp-mapping),
[runtime](../runtimes/kimi.md#models-instructions-and-context)). KAP is a
separate transport with the same control through its native
`POST /sessions/{id}/profile` setter, with positive `agent` readback required.

**Shipped for Claude stream-json:** `Session.configure({ model?, effort? })`
uses Claude's `set_model` and `apply_flag_settings` controls, then confirms
the effective state with a redacted `get_settings` read-back. Unknown or
clamped effort acknowledgements are refused from that read-back, and adapter-
held queue input drains only after the configure response
([contract](../spec/configure.md#claude-stream-json-mapping),
[runtime](../runtimes/claude.md#models-instructions-and-context)).

**Shipped for Grok ACP and Pi SDK/RPC:** `Session.configure({ model?, effort? })`
now uses Grok's verified ACP setters and Pi's native SDK/RPC controls. Both
paths require runtime read-back, refuse busy boundaries, and drain held input
only after the accepted or rejected configure response. Pi's SDK path passes
`persist: false`, so a live change does not rewrite global defaults. Grok and Pi
combined changes report native refusal and restore the prior model where the
runtime supports rollback ([contract](../spec/configure.md),
[Grok unit](../../tests/acp/acp-grok-configure.test.ts),
[Pi SDK/RPC units](../../tests/pi/pi-live-configure.test.ts)).

**Shipped for Antigravity ACP:** `Session.configure({ model?, effort? })` uses
`session/set_config_option` for the model and the native `thought_level` option.
The adapter requires opening model read-back, checks the target effort menu,
waits for each setter's matching `config_option_update` before proceeding so a
delayed model notification cannot overwrite a subsequent effort change,
clears stale effort when a model exposes no thought-level option, and restores
the prior model and effort after a refused combined change. The idle boundary
and adapter-held queue preserve ordering across the native process
([contract](../spec/configure.md#antigravity-acp-mapping),
[runtime](../runtimes/antigravity.md#between-turn-live-configuration),
[unit](../../tests/acp/acp-antigravity-configure.test.ts),
[vendor trial](../../sea-trial/vendor/antigravity-configure.vendor.test.ts)).

**Shipped for community Oh My Pi (omp):** `Session.configure({ model?, effort? })`
sends `set_model` and `set_thinking_level`, confirms the result through native
`get_state` read-back, restores the previous model and configured level after
a refused combined change, and reports a model without levels as cleared effort
([contract](../spec/configure.md#oh-my-pi-mapping),
[runtime](../runtimes/omp.md#live-configuration),
[unit](../../tests/community/omp/omp-configure.test.ts),
[vendor regression](../../sea-trial/vendor/omp-configure.vendor.test.ts)).

**Cursor deliberately omits `Session.configure`.** `@cursor/sdk` 1.5.3 takes a
model per run. Revisit this decision when the SDK can apply and confirm a
selection before the next input is sent
([SDK review](../runtimes/cursor.md#models-instructions-and-context)).

**Gate:** a host whose restart cost is measured (hook reruns, MCP startup,
lost prompt cache), an idle or between-turn ordering rule that does not
retroactively mutate already queued input, and an explicit cleared-effort
stream representation when switching to a model that takes no effort (pi's
0.84.2 global-defaults side effect is gone from 0.84.3 onward, verified on
1.9.0 in [live-configure](../runtimes/live-configure.md)).

**Acceptance:** a change accepted at an idle boundary applies before later
inputs without retroactively mutating inputs queued earlier, and no runtime
reports a level it does not run.

### 5. Extend control across placement

Only when a real host needs remote or multi-client operation: remote
placement is `oar serve` on the agent host with a thin application-side
client, and adapter-as-client is limited to managed cloud runtimes
(architecture v4, Raft thread `#all:e1d09817`, message `5b5e279b`). One
supporting page has no draft yet: the transport binding (from message
`b95d8f33`). A remote client cannot read which members a session has, so the
binding must carry the facts [capabilities](capabilities.md) keeps in types.
Preserve ordering, cursors, attribution and native reachability; do not
create a remote-only contract.

**Acceptance:** local and remote hosts pass the same behavior cases and define
disconnect and reconnect by evidence rather than heartbeat guesses, and a
remote client chooses actions from the same capability facts as a local one.

## Decision gates

Public additions must pass the [design decision gates](decisions.md#decision-gates).
Keep ideas that lack evidence here or in an experiment.
