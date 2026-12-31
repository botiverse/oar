# Design decisions

Positions that were considered and refused, with the reasons, so the next
host author finds the answer here instead of re-deriving it. A refusal is
re-opened by evidence, not by preference; each entry names what would.

## Decision gates

Before adding a public surface, record: (1) the caller decision it enables,
(2) runtime evidence that the decision is unsafe today, (3) the owning layer
and contract member, (4) the cheapest regression test and resource cost, and
(5) a sea-trial case for every new `must` or `never`. If any answer is missing,
keep the idea in the [roadmap](roadmap.md) or an experiment.

## Shared read-only record delivery without per-observer cloning (2026-12-31)

**Considered:** deep-cloning or recursively `Object.freeze`-locking every
`RawEvent` (including `FrameBody.native`) per `rawEvents` observer and on every
`records()` / cursor replay read ([#1875](https://github.com/botiverse/oar/issues/1875)),
so one synchronous consumer mutating a delivered record in place cannot affect
later observers or retained evidence.

**Refused:** `SessionKernel` already isolates OAR's own adapter wire state,
control inputs, incremental fold state, and point-in-time query answers
(`Session.status()`, `Session.usage()`, `Session.graph()`, `manualCompaction`,
and `processSessionLifecycle`), while `RawEvent` types are `readonly` and
[records are shared, read-only snapshots](../spec/record-stream.md#records-are-shared-read-only-snapshots).
Production daemon heap measurements ([#1685](https://github.com/botiverse/oar/issues/1685))
show long-lived sessions producing ~180,000 frames per day (>1.08M records per
session) with multiple synchronous internal and host `rawEvents` observers
attached simultaneously; unconditional `O(observers * payload_bytes)` cloning
or recursive `Object.freeze` traversal of arbitrary vendor `native` payloads on
every streaming text or tool delta imposes an ongoing CPU and allocation tax on
every well-behaved consumer to defend co-resident callbacks in the same V8
isolate from mutating each other's `readonly` objects. Revisit an opt-in
diagnostic freeze mode only if a multi-plugin host architecture cannot enforce
read-only discipline across untrusted in-process subscribers and explicitly
opts into the cost.

## No vendor cost or billing-unit estimates on SessionUsage (2026-12-29)

**Considered:** adding `UsageReport.acu` and `SessionUsage.acu`
(`{ total: number, scope: "native_session", estimated: true }`) projected from
Devin's `usage_update._meta["cognition.ai/totalAcuCost"]` and user-invoked
`/session-stats` `_meta["cognition.ai/sessionStats"]` request dimensions
([#1830](https://github.com/botiverse/oar/pull/1830)), folding root reports by
their maximum observed value and omitting `acu` from unscoped `usageOf(records)`
on multi-session streams.

**Refused:** `UsageReport` (`contracts/records.ts`) and `SessionUsage`
(`contracts/session.ts`) sit on OAR's foundation boundary
([foundations](foundations.md#foundations-mistakes-bake-into-consumers-data-models))
and model verified, since-open token and context accounting rather than
vendor-specific commercial billing estimates:

- **Vendor-estimated commercial units stay in `Frame.body.native`.**
  Multiple runtimes emit vendor list-price, credit, or compute-unit estimates on
  their wire streams, including Claude Code (`result.total_cost_usd`), Grok
  (`turn_completed.usage.costUsdTicks`), OpenCode (`usage_update.cost`), and Pi
  (`usage.cost`). Even within Devin (`3000.18.2`), ACU is plan-specific
  alongside `uid: "credits"` on credits-based plans. Adding `usage.acu` to the
  common contract would introduce an open-ended set of incompatible vendor
  billing fields that hosts cannot consume uniformly without branching on
  `runtime.id` and plan type, while `Frame.body.native` already preserves both
  `cognition.ai/totalAcuCost` and `cognition.ai/sessionStats` without loss.
- **A persisted native-session lifetime counter conflicts with since-open usage accounting.**
  Under [Usage: one constraint](../spec/attribution.md#usage-one-constraint) and
  [#169](https://github.com/botiverse/oar/issues/169), cumulative totals on
  `Session.usage()` count strictly from when this `Session` opened so a host can
  persist one `SessionUsage` per open and sum across resumes. When a runtime
  exposes a native-session lifetime counter without a verified pre-turn baseline
  on resume (Claude when `get_usage` fails; Codex `< 0.151.0` without a pre-turn
  `tokenUsage` report), OAR withholds the total rather than attaching a separate
  basis tag ([A usage basis label](#a-usage-basis-label-2026-09-03)). Because
  Devin `session/load` can emit `usage_update` asynchronously after open or only
  after a turn without a turn-scoped baseline marker, `SessionUsage.acu`
  attributes prior opens' cumulative spend to a resumed session that ran zero
  turns and double-counts whenever a host sums `SessionUsage` across reopens.
- **Monotonic clamping and mixed-stream stripping break stream-fold invariants.**
  Clamping `foldSessionTokens` to `Math.max` across two distinct native sources
  (`usage_update._meta["cognition.ai/totalAcuCost"]` versus client-summed
  `/session-stats` float rows) allows `Session.usage()` to diverge from the
  latest `{ kind: "usage" }` event on `Session.events()` under float rounding or
  downward estimate revisions; stripping `acu` from unscoped `usageOf(records)`
  whenever a second `sessionId` appears drops the root's `acu` while keeping
  `total`, making `usageOf(session.records()).value` disagree with
  `session.usage().value` even when a linked child session reports no usage; and
  appending `projectUpdate` after `projectAcpUpdate` emits two separate
  `{ kind: "usage" }` events at the same `seq` for a single `usage_update`
  frame.

**What would reopen it:** either (a) multiple runtimes and a production host
require a runtime-agnostic non-token spend field with a verified since-open
accounting basis (or a production host requires a Devin-scoped reader on
`@botiverse/oar/runtimes/devin` outside `SessionUsage`), or (b) Devin exposes
structured account quota windows suitable for `Runtime.accountUsage()`. On
Devin 3000.18.2 and 3000.18.13, standard `session/prompt` usage reported only
the last model call of a multi-step turn, so OAR leaves the since-open token
total unknown ([probe](../../experiments/devin-token-accounting/README.md)).
For an ACU budget, hosts can [observe the native estimate](../runtimes/devin.md#monitoring-acu).

## No start-only task projections without native settlement (2026-12-26)

**Considered:** emitting `task_started` (`taskType: "agent"`, `background: true`)
and advertising `SessionCapabilityDeclaration.taskEventTypes: ["agent"]` on
Antigravity (`>= 1.6.2`, from successful `invoke_subagent` tool completions) and
Vibe (`>= 3.2.9`, from successful tool completions carrying
`_meta.tool_name === "agents.spawn"`, `_meta.effect_kind === "subagent"`, and a
nonempty `_meta.child_session_id`, invoked through `run_typescript`) even though
neither ACP stream emits a child completion or cancellation event
([#1800](https://github.com/botiverse/oar/pull/1800)).

**Refused:** OAR's task projection (`contracts/tasks.ts`, `observe/tasks.ts`)
models observed task lifecycles rather than one-sided launch announcements:

- **Start-only rows block idle-session disposal under the `tasksOf` contract.**
  [Tasks at runtime exit](../spec/record-stream.md#tasks-at-runtime-exit)
  specifies that a host recycling idle isolated sessions while letting
  background work finish must not dispose a session whose `tasksOf(records)`
  still reports running tasks. Emitting `task_started` without a native
  `task_ended` leaves `status: "running"` permanently after the subagent
  finishes, preventing compliant hosts from ever disposing an idle Antigravity
  or Vibe session once it launches a single subagent.
- **Process-exit inference misattributes already-completed subagents.**
  `reduceTaskState` keeps an unsettled row `running` across every subsequent
  turn and stamps it `stopped` (after `dispose` or an exit-aborted turn) or
  `failed` (`error: "runtime exited"`) when the root runtime exits, falsifying
  the outcome of a subagent that succeeded earlier.
- **`taskEventTypes` declares lifecycle coverage without runtime-named exceptions.**
  `SessionCapabilityDeclaration.taskEventTypes` (`contracts/runtime.ts`)
  declares observed native task classes with lifecycle events, and every
  runtime advertising a task class (`claude`, `codex`, `dsh`, `grok`, `kimi`,
  `muse`, `opencode`, `qoder`, `qwen`) pairs `task_started` with a native
  terminal `task_ended`. Advertising `taskEventTypes: ["agent"]` for start-only
  launches would force hosts to branch on `runtime.id` to ignore stuck
  `running` rows, breaking [capability honesty](capabilities.md). Meanwhile,
  `tool_call_started` and `tool_call_ended` preserve the parent tool lifecycle
  and inputs (`Role` and `TypeName`), and `Frame.body.native` preserves the
  full ACP update (including `_meta.child_session_id`) without loss.

**What would reopen it:** upstream Antigravity CLI (`agy acp`) or `vibe-acp`
emits a verified native child settlement event over ACP (`completed`, `failed`,
or `stopped` / `cancelled`) correlated with the launched task so OAR can project
both `task_started` and `task_ended` without guessing settlement from parent
tool closure or turn boundaries.

## Claude driver-native session store and native control (2026-12-26)

**Considered:** completing #631's driver-native boundary for Claude Code:
listing stored sessions and reading a stored conversation, plus reaching
live stream-json control methods OAR does not wrap. Codex and OpenCode
already expose native readers from their runtime entries
([#1633](https://github.com/botiverse/oar/pull/1633),
[#1645](https://github.com/botiverse/oar/pull/1645)); Claude has no persisted
session list or read subcommand in `claude --help`, and
`claude agents --json` only reports active/background processes. The
maintained implementation found for this is the Agent SDK's local reader
(`listSessions`, `getSessionInfo`, `getSessionMessages`), which reads
`projects/<project>/<sessionId>.jsonl` under the Claude config home rather
than asking the CLI. [Evidence](../../experiments/claude-session-store-2026-12-26.md).

**Decided:** the common `Session` contract and live record stream do not
change. Add experimental, read-only Claude entry points on
`@botiverse/oar/runtimes/claude`, returning Claude's own data shapes:

- `experimentalClaudeListSessions(installation, options?)` reads one page of
  Claude session metadata: `sessionId`, `summary`, `lastModified`,
  `fileSize?`, `customTitle?`, `firstPrompt?`, `gitBranch?`, `cwd?`, `tag?`,
  `createdAt?`, `archived?`. Options are `cwd?` (the SDK's `dir` project
  filter; omitted scans all projects), `limit?`, `offset?`,
  `includeWorktrees?` (default true), `includeProgrammatic?` (default true),
  `timeoutMs?` (default 15 seconds), and `env?`. Results mirror the SDK:
  deduplicate by native id, sort by `lastModified` descending then
  `sessionId`, then apply `offset`/`limit`; no cursor is invented. A returned
  `sessionId` is directly usable as `SessionOptions.resume`. OAR's own
  print-mode sessions carry `entrypoint: "sdk-cli"` and are therefore
  excluded when `includeProgrammatic` is false. Unknown transcript record
  types are ignored; known metadata keeps Claude's field names.
- `experimentalClaudeReadSession(installation, options)` reads a session's
  stored messages with `sessionId`, `cwd?`, `limit?`, `offset?`,
  `includeSystemMessages?` (default false), `timeoutMs?`, and `env?`. It
  follows Claude's `parentUuid` chain and returns the SDK-shaped message
  fields (`type`, `uuid`, `session_id`, `message`, `parent_tool_use_id`,
  `parent_agent_id`, and observed `timestamp`) in chronological order.
  Missing or malformed transcripts yield an empty list, as the SDK does;
  the reader invents no `SessionNotFound` result for a local file read.
  Returned data remains outside `Session.events()` and never becomes live
  `Event`s.
- Reader outcomes distinguish a missing or malformed store from an
  operational failure. A missing `<config>/projects` directory (`ENOENT` on a
  fresh config home) or a requested `sessionId` with no transcript returns
  `{ kind: "ok", sessions: [] }` / `{ kind: "ok", messages: [] }`; malformed
  individual `.jsonl` files are skipped during listing. An unreadable config
  root (`EACCES` / `EPERM`), invalid `limit` / `offset`, blank `sessionId`, or
  expired `timeoutMs` rejects with a redacted `Error`, matching the Codex and
  OpenCode readers, so a resume picker never mistakes a failed scan for an
  empty store. Listing and reading open only regular `.jsonl` files
  non-blockingly (`O_NONBLOCK` with `isFile()`, never a FIFO or special file)
  and scan JSONL lines incrementally under the deadline instead of buffering
  whole transcripts or the store in memory.
- Both readers resolve the store from the effective `claudeEnv(env)` overlay
  used by a session (`null` removes an inherited variable). A non-empty
  `CLAUDE_CONFIG_DIR` wins; when it is unset or empty, `.claude` is under
  `HOME` (POSIX) or `USERPROFILE` (Windows) from that overlay, falling back
  to `os.homedir()` only when the home variable is absent. They never mutate
  `process.env`, launch Claude, send a model request, write an index, or
  mutate the native store. `timeoutMs` bounds the filesystem scan/read, and
  results and errors pass through the same explicit-env credential redaction
  as other OAR queries. A non-executable installation returns the usual
  `unsupported` / `unsupported_installation` outcome.
- `experimentalClaudeNative(session)` follows the Codex native escape hatch
  rather than adding a common `Session.native` member: it returns a
  `ClaudeNativeSession` for an open Claude session, or `null` for another
  runtime. `request(subtype, request?, options?)` sends one stream-json
  `control_request` over the session's existing child and returns the
  `ControlResult`. The request and native response (accepted or rejected,
  including the native error) enter `Session.records()` in wire order, with
  credential redaction and disposed/exited refusal; pending native requests
  are answered when the session exits or is disposed. A native mutation is
  host-owned: OAR does not interpret, roll back, or claim a turn outcome for
  it, and a later OAR fold changes only from frames the runtime actually
  emits.
  - It validates a non-empty `subtype` and a JSON-serializable plain request
    object before recording, snapshotting separate copies for the retained
    request record and the wire frame so post-call mutation or synchronous
    observers cannot alter either copy. It assigns each call a unique
    `request_id` that is not one of the adapter's private `oar-*` readback
    ids, and correlates only a `control_response` for that id. A native
    `control_response` with `subtype: "error"` (for example
    `error_code: "unsupported_request"`) becomes a rejected `runtime_refused`
    response carrying the native reply. `options.timeoutMs` (default 30 seconds,
    matching stream-json task control) ends the wait as a rejected `error`
    without killing the child; any late `control_response` remains a raw
    frame. Opening private readbacks and `Session.configure` reserve the
    child: native calls are rejected `busy` while one is in flight, so a
    native request cannot race the configure rollback snapshot.
  - `Session.records()` and `rawEvents` never retain user `settings.json`
    credential or header secrets through this channel. The helper refuses the
    private opening readback subtypes OAR already owns (`initialize`,
    `get_status`, `get_usage`) without sending them; `get_settings` is allowed
    only through a Claude native-control scrubber that replaces sensitive
    settings keys (`env`, `envHelper`, `headers`, `httpHeaders`,
    `headersHelper`, `customHeadersHelper`, `otelHeadersHelper`,
    `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`,
    `proxyAuthHelper`, `proxyAuthHelperConfig`, `clientSecret`, and
    `clientSecretHelper`) across `effective`, every `sources[].settings`, and
    nested maps with `"[redacted]"` before the response is recorded. Standard
    explicit-env credential redaction applies as well, and the returned
    `ControlResult` carries the same scrubbed payload so record and return
    cannot disagree. Any other private-readback subtype OAR adds later follows
    the same rule or stays internal.

The local transcript reader is an explicitly private-store adapter, not a
new OAR storage format or index. Its first slices cover only the verified
surface: project mapping (including worktrees where observed), programmatic
filtering, metadata extraction, duplication/sorting/pagination, and
parent-chain message reads. Subagent readers (`listSubagents`,
`getSubagentMessages`) and mutations (`renameSession`, `tagSession`,
`archiveSession`, `deleteSession`, `forkSession`) stay deferred until a host
asks and native behavior is verified. Each implementation slice gets real
Claude CLI regressions against an isolated config home and local scripted
provider, plus unit tests for malformed stores, env resolution/redaction,
pagination, and deadlines.

**Refused:** adding `@anthropic-ai/claude-agent-sdk` as an OAR runtime
dependency or setting `process.env.CLAUDE_CONFIG_DIR` per call to reuse its
reader (OAR drives `claude -p` directly, the SDK reader uses the process
environment rather than a per-call `env`, and the package brings platform
binaries and a second lifecycle); starting or resuming Claude to list or
read a session; adding history readback or a native member to the common
`Session` contract; and projecting stored transcripts into live `Event`s,
since the stored and live shapes are not isomorphic. High-level mutation
APIs are not added.

**What would reopen it:** Claude exposes a supported session list/read query
on its CLI or stream-json control channel, or a host needs subagent readers
or native mutation wrappers after a verified Claude implementation exists.
A change to the local store that real-CLI regression tests cannot keep
compatible reopens the reader design, not the common `Session` contract.

## MiniMax Code host approvals remain refused while ACP replies persist rules (2026-12-25)

**Considered:** supporting `SessionOptions.approvals: "host" | "decline"` on
MiniMax Code (`>= 0.8.8`) by selecting ACP `permissionMode: "default"`
(`_meta["minimax-code/scope"] === "process"`) while rejecting `allow_once` and
native `allow-once` in `Session.answerApproval` because `allow-once` grants
subsequent writes under the same directory
([#1776](https://github.com/botiverse/oar/pull/1776)).

**Refused:** in `@minimax-ai/code` 0.9.2 packaged source (`run-acp-command`,
`ApprovalService.settleReply`, and `PermissionRuleStore`), every
`session/request_permission` reply writes a durable wildcard rule to disk,
leaving no non-persisting allow, reject, or cancellation outcome:

- **Rejections and cancellations persist session-scoped `deny` rules that survive `dispose()` and override `bypassPermissions` on resume.**
  `mcode acp` maps `optionId === "allow-always"` to `"allowAlways"`,
  `optionId === "allow-once"` to `"allowOnce"` (labeled `"1 Allow for this
  conversation"` in MiniMax's TUI), and every other outcome (`optionId ===
  "deny"`, ACP `cancelled` from `{ kind: "cancel" }`, `"decline"`, and
  turn-abort cancellation) to `"deny"`. `ApprovalService.settleReply`
  unconditionally writes wildcard rules (such as `<cwd>/.git/**`) to
  `<MINIMAX_DATA_DIR>/sessions/<sessionId>/permission.json` for `"allowOnce"`
  and `"deny"` and to `<MINIMAX_DATA_DIR>/permission.json` for `"allowAlways"`,
  and `PermissionRuleStore.check` enforces `ruleBehavior !== "allow"` rules
  even under `mode === "bypassPermissions"`. On a live `mcode` 0.9.2 session
  opened under the `#1776` candidate on an isolated `bypassPermissions` profile
  with `{ approvals: "host" }`, answering `{ kind: "cancel" }` to
  `.git/FIRST.txt` wrote that `deny` rule to `sessions/<id>/permission.json`;
  resuming with `{ resume: id, approvals: "host" }` blocked `.git/SECOND.txt`
  without emitting `session/request_permission`, and resuming with `approvals`
  omitted (`{ resume: id }`) still blocked `.git/THIRD.txt`, violating
  [host approvals](../spec/runtime-matrix.md#host-approvals) (omission
  preserves the adapter's existing unattended policy, and `reject` and `cancel`
  are one-time outcomes).
- **Refusing `allow_once` and `allow-once` leaves profile-wide `allow-always` as the only affirmative choice.**
  On a live `mcode` 0.9.2 run under the `#1776` candidate, approving
  `.git/FIRST.txt` with `allow-always` wrote `<MINIMAX_DATA_DIR>/permission.json`
  across the profile, allowing a brand-new subsequent session opened with
  `{ approvals: "decline" }` on the same profile to write `.git/SECOND.txt`
  with neither a permission request nor a denial.
- **Advertised options cannot require runtime-named host filtering.**
  Keeping `allow-once` (`kind: "allow_once"`) in
  `approvalOf("session/request_permission", native).options` while rejecting it
  in `answerApproval` and asking hosts to hide that option for MiniMax Code
  breaks [capability honesty](capabilities.md) (hosts never branch on
  `runtime.id` to filter advertised options).

**What would reopen it:** upstream `@minimax-ai/code` exposes a non-persisting
per-invocation allow outcome and a non-persisting one-time reject and ACP
`cancelled` outcome over `mcode acp` (leaving
`<MINIMAX_DATA_DIR>/sessions/<sessionId>/permission.json` and
`<MINIMAX_DATA_DIR>/permission.json` untouched unless a standing rule option is
explicitly selected), verified across multiple turns and post-`resume` opens
both with `approvals: "host"` and with `approvals` omitted.

## No speculative continuation handoff envelope or offline validator (2026-12-22)

**Considered:** adding a JSON-serializable `ContinuationHandoff` envelope
(`runtimeId`, `cwd`, `sessionId`, `streamId`, `cursor`, `model`, `effort`,
`graph`, `capabilities`, `lastObserved`, and `next: { kind: "resume" | "reject" }`)
together with a pure `validateContinuationHandoff(artifact, context)` helper to
`@botiverse/oar` ([#1698](https://github.com/botiverse/oar/issues/1698),
[#1700](https://github.com/botiverse/oar/pull/1700)) so a worker can validate a
handoff before calling `runtime.session(installation, { resume })`.

**Refused:** a public continuation schema sits on OAR's foundation boundary
([foundations](foundations.md#replay-boundary)): once published, consumers bake
it into durable data models, while a pure offline validator cannot decide live
resume validity and mixes runtime facts with host recovery policy:

- **Cross-directory resume is runtime-specific and live.** Rejecting
  `handoff.cwd !== context.cwd` in a runtime-independent validator falsely
  rejects valid cross-directory resumes on runtimes that support moving a
  conversation (Claude Code `>= 2.1.223` and Codex), while also rejecting
  symlinked spellings of the same directory on Pi (`realpath`) and missing
  symlinks and Windows 8.3 aliases on runtimes that enforce saved-directory
  checks at open and throw `ResumeCwdError`
  ([resume in another directory](../runtimes/resume-cwd.md)). Workspace tree
  identity and restoration remain host-owned
  ([host-managed workspaces](#host-managed-workspaces-2026-12-13)).
- **OAR `seq` cursors are per-`Session`-instance, not cross-process cursors.**
  OAR exposes no `streamId`: `Session.id` is the native session identity, and
  reopening with `SessionOptions.resume` always starts a fresh 0-based OAR
  stream. Checking `cursor.afterSeq` against `retainedFromSeq` and `lastSeq`
  validates indices in a host's own persisted database table rather than an OAR
  stream invariant.
- **Native availability and recovery actions belong to open-time checks and host policy.**
  Whether a native session still exists (`SessionNotFoundError`), is locked or
  archived (`SessionUnavailableError`), or satisfies capabilities on the target
  worker's live `AvailableInstallation` can only be established at open on the
  target machine. OAR already exposes the underlying facts measured in
  [crash and resume](../runtimes/crash-resume.md) (`session.id`,
  `session.model()`, `session.effort()`, `session.graph()`,
  `session.capabilities.queue.durable`, `user_message` echo events,
  `runtime.resumedSessionOptions`, and `session.nativeSessionFile()`). Choosing
  whether to resume in place, fork, roll over to a fresh session, or re-deliver
  un-echoed inputs is host policy
  ([bounded orientation without readiness policy](#bounded-orientation-without-readiness-policy-2026-11-16)).

**What would reopen it:** at least one production host demonstrates concrete
cross-worker handoff logic that duplicates nontrivial, runtime-independent
derivation over OAR facts (beyond storing `(runtimeId, sessionId, cwd, model,
effort)` alongside its own delivery log and handling typed `session({ resume })`
errors), and two or more hosts share the same interpretation without embedding
host policy verdicts (`resume` versus `reject`).

## Bounded record count and incremental projections (2026-12-21)

**Reopened:** [bounded retention by eliding content](#bounded-retention-by-eliding-content-2026-11-05)
refused dropping whole records until measurements showed that elided record
shells still exhausted memory under a real `retainedBytes` limit. A heap
snapshot of a Raft Computer daemon running OAR on Node 24 for 7.4 days with
`retainedBytes` set to 4 MiB per session ([#1685](https://github.com/botiverse/oar/issues/1685))
measured 661 MB of an 802 MB heap held in `kernel.records` across eight
sessions (1.29M records), with one 6.3-day session holding 1,087,143 records
(550 MB, growing by roughly 180k frames or 87 MB per day) because each elided
frame shell still retained ~496 B across its envelope, `agentPath`, `body.type`,
and projected `events`. Meanwhile `model()`, `effort()`, `serviceTier()`,
`usage()`, and `contextUsage()` in `sealSession` replayed the full array on
every call.

**Accepted:** `SessionOptions.retainedRecords` caps how many records the
process keeps in `records()` and for cursor replay (positive safe integer;
omitted retains every record). Live `rawEvents` and `events` observers still
receive every record complete before either `retainedRecords` eviction or
`retainedBytes` payload elision runs. When old records are dropped from the
front, the latest root `exited` or `released` response is kept at the head of
`records()` if post-terminal records would otherwise push it out, and byte
accounting for `retainedBytes` releases evicted frames so remaining frames stay
un-elided when within budget. `SessionKernel` folds `placement`, `status()`,
`model()`, `effort()`, `serviceTier()`, `tools()`, `usage()` (including child session
totals reported before `session_linked`), `contextUsage()`, `graph()`, and
unsettled or withdrawn `carries` ownership incrementally as each record enters
the stream, in O(1) query time and bounded memory, and `createStatusFold`
continues across front-trimmed arrays without restarting from `initialStatus`
([bounding retained records](../spec/record-stream.md#bounding-retained-records)).

**Refused:** silent default eviction when `retainedRecords` is omitted, or
replacing old records with an untyped synthetic summary record. Hosts that read
full in-memory logs or test assertions over complete `records()` keep lossless
retention unless they opt into `retainedRecords`, and OAR never fabricates
summary records on the stream.

## No classifier provenance flags on FailedTurn (2026-12-20)

**Considered:** adding an optional `fromText?: true` marker to `FailedTurn`
when `shared/acp/failure.ts` infers a non-`unknown` `FailureClass` through the
`classifyFailure` prose fallback after the runtime's `AcpFailureReader` returns
`null` ([#1669](https://github.com/botiverse/oar/pull/1669)), so a host can
distinguish a vendor-coded error (such as OpenCode `provider.rate-limit`) from
one matched on error wording alone before switching models.

**Refused:** `FailedTurn` (`contracts/failure.ts`) is OAR's runtime-agnostic
consumption contract: adapters map each runtime's signals so hosts react once
to `failure` and `failureAdvice(failure)` without branching on adapter
internals ([failure evidence](../spec/runtime-matrix.md#failure-evidence)).
Exposing an ACP-fallback provenance flag creates an asymmetric, misleading
cross-runtime signal: non-ACP adapters that also classify from prose (`pi`,
`pi-durable`, `cursor`, `factory`, and `isContextOverflowMessage` /
`anthropicLimitText` on `claude` and `pi`), as well as ACP profile hooks that
classify from prose outside `acpFailureOutcome`'s fallback branch (`grok`
spontaneous turns in `grok/native-turns.ts`, `antigravity/quota.ts`, and
`devin/session.ts`), all omit the marker, whereas verified ACP `-32603` prompt
errors whose `data` carries no mapped category (OpenCode `1.x` `429` rate
limits, `401`, `400` billing, `500` and `529` overloads; OpenCode `2.x` `500`
and `529` overloads under `errorName: "APIError"` plus `400` billing and
context-overflow errors under `provider.invalid-request`) forward genuine
provider failures through error text and receive `fromText: true`. A host
treating
`fromText` as lower confidence would refuse to fail over on real OpenCode `1.x`
`429`s or `2.x` `529` overloads while failing over on prose-matched errors from
non-ACP runtimes or ACP profile hooks. Meanwhile, the accompanying `Frame`
(`type: "session/prompt/error"`, `record.body.native`, after credential
redaction) already preserves the JSON-RPC error (`code`, `message`, `data`)
without loss. When a prose pattern misclassifies a non-rate-limit or
non-provider error, the defect belongs in `classifyFailure` or the runtime's
`failureOutcome` reader (keeping ambiguous wording at `"unknown"`), not in a
qualifier flag alongside an untrusted class.

**What would reopen it:** cross-runtime evidence of a distinct host retry or
failover action that cannot be expressed by an accurate `FailureClass` (fixing
false-positive prose patterns to `"unknown"`) and applies uniformly across
every runtime adapter rather than exposing a single transport's fallback branch.

## Multi-stage runtime installation and progress observations (2026-12-18)

**Considered:** keeping `installPlan()` and `install()` as a single vendor
command that returns `unsupported / missing_tool` whenever `npm` is absent on
`PATH`, runs whatever `node` happens to sit on `PATH` without checking the
package's `engines.node` range, fails `requires_privileges` when a default
system `/usr/local` global prefix is root-owned, and buffers installer output
silently until exit.

**Decided:** model runtime installation as an ordered multi-stage pipeline
(`InstallPlan.steps`, with optional `stage`, `label` and `reason` metadata on
`InstallStep`) and expose non-fatal stage and transfer observations through
`InstallOptions.onProgress` (`InstallProgress`, [spec](../spec/install.md)).

Single-executable and desktop hosts (such as Raft Computer SEA and Electron
hosts) run on user machines that often have either no `node` / `npm` on `PATH`,
an older system `node` below a runtime's `engines.node` floor (`@deepseek-ai/dsh`
requires `^24.22.3 || >=26.13.1`, `@botiverse/bottega` requires `>=24`,
`@earendil-works/pi-coding-agent` requires `>=22.19.0`), or a root-owned
`/usr/local` default global prefix. For npm-packaged runtimes, when `npm` or
`node` is absent or `node --version` fails the package's version policy,
`installPlan()` plans a two-stage user-space installation without `sudo` or
shell-profile edits: Stage 1 downloads the official Node.js 24 LTS archive and
`SHASUMS256.txt` from `nodejs.org/dist/latest-v24.x`, verifies its SHA-256
digest (`checksum_mismatch` on tamper), and unpacks into
`<oarData>/toolchains/node`; Stage 2 installs the runtime package into
`<oarData>/npm/packages` and binds launchers (`<oarData>/npm/bin/<cli>` on
POSIX, sibling `node.exe` beside `<cli>.cmd` for `parseWindowsShim` on Windows)
so `#!/usr/bin/env node` and Windows shims execute on the compatible Node
toolchain even when `PATH` has no `node` or an incompatible older `node`. Later
npm runtime installs reuse an already-bootstrapped compatible toolchain in one
stage. When `node` and `npm` on `PATH` already satisfy the policy and only the
unconfigured default global prefix is unwritable, `installPlan()` uses the same
user-space `<oarData>/npm` prefix bound to that system `node` instead of asking
for elevated privileges; an explicit unwritable `NPM_CONFIG_PREFIX` still
returns `requires_privileges`.

`InstallProgress` reports `stageIndex`, `totalStages`, `step`, `phase` and
optional `message`, and carries `completed`, `total` and `unit` (`"bytes"`,
`"packages"`, `"percent"`) only when genuinely measured (HTTP stream bytes,
`npm` arborist `placeDep` / `ADD` counts, or `curl` percentage frames). Stages
whose vendor script runs silent `curl -fsSL` omit quantitative fields rather
than fabricating percentages; `oar install` renders a determinate progress bar
when `total` is known and an indeterminate stage bar otherwise.

**What would reopen it:** a vendor shipping a verified self-contained native
installer on all three platforms (retiring its npm fallback), or official
Node.js publishing musl Linux binaries under `nodejs.org/dist` (enabling
user-space toolchain bootstrap on Alpine without system `npm`).

## Bottega failure prose stays unclassified (2026-12-17)

**Considered:** passing `bottega serve`'s `turn_ended.reason` through the shared
`classifyFailure` prose fallback so strings such as `"the agent hit an error:
inference error: 429"` report `failure: "rate_limited"` instead of `"unknown"`
([#1577](https://github.com/botiverse/oar/issues/1577)).

**Refused:** `bottega serve` (`@botiverse/bottega` 0.3.0-0.3.11) slices
`turn_ended.reason` from a human display note formatted as `(the agent hit an
error: <message>)`. Because `classifyFailure` treats any string matching
`/\b\d{3}\b|error/iu` as `"provider"`, the fixed `"the agent hit an error: "`
prefix makes `"unknown"` unreachable and misclassifies non-provider failures
(local `ENOSPC`, 90 s idle watchdog timeouts, Bottega's own `"the screen no
longer fits"` overflow message, and `CutShortError` token counts such as `429
tokens`). More fundamentally, before `bottega serve` emits `turn_ended {
outcome: "failed" }`, `stepWithRetries` has already exhausted `pi-ai` retries
plus four outer backoff retries (`5 s`, `15 s`, `45 s`, `90 s`), and `Session`
sets `held = true`: non-user wakes (`notification` / `automation`) are declined
with `input_dropped`, while a new `user` prompt appends a duplicate user turn to
Bottega's persisted conversation. Reporting `rate_limited` (`failureAdvice`:
`{ retry: "now", userAction: false }`) would instruct runtime-agnostic hosts to
fire immediate automated retries that either get dropped or duplicate user
messages. Prose matching remains reserved for opaque third-party transports that
drop structure ([failure evidence](../spec/runtime-matrix.md#failure-evidence)).

**What would reopen it:** `@botiverse/bottega` (`bottega serve`) exposes
structured failure metadata on `turn_ended` (an explicit failure category or
HTTP status separate from `note` prose) together with a defined post-failure
retry contract for `held` sessions.

## Host-managed workspaces (2026-12-13)

**Considered:** a workspace provider that mounts a writable tree when a
session opens and publishes or discards it on disposal
([#1485](https://github.com/botiverse/oar/issues/1485)).

**Decision:** the host owns the tree. For a runtime that works in a local
directory, the host prepares it before opening the session and supplies
`cwd`. To [resume](../runtimes/resume-cwd.md), keep the workspace identity
and original path alongside the session ID. Restore the intended tree at
that path before reopening. Reusing the path alone could point a resumed
agent at unrelated files.

A workspace can span several session handles. Conversely,
[`dispose()`](../spec/runtime-matrix.md#what-abort-stops) can detach from a
borrowed harness while it continues writing. Only the host knows when all
writers have stopped and whether to publish, retain or discard the changes.
Discarding a tree says nothing about [native session persistence](../spec/runtime-matrix.md#refused-session-options).

**What would reopen it:** a host demonstrates a runtime operation that
requires workspace coordination inside the adapter and cannot be performed
safely around session open and disposal. Identify the missing runtime signal
or control and a reproducible failure.

## Suggested minimum version per runtime, not a static model catalog (2026-11-26)

**Considered:** either injecting a static "model id -> minimum CLI version"
catalog into `listModels()`, or maintaining a full per-model version matrix in
OAR.

**Refused:** merging static predictions into `listModels()` breaks capability
honesty and fails in practice. `listModels()` runs on the user's host machine
(where outdated deployments often run older OAR too) and reports models that are
actually runnable locally now; missing models also reflect account tier or gateway
policy rather than CLI version alone (observed on Claude Code 2.1.284-2.1.319
with Fable 5.2). Maintaining a full per-model matrix also adds per-release
chore burden for every runtime.

**Accepted:** keep `listModels()` strictly live (preserving native disabled
entries such as Claude Code's `ModelEntry.disabled.reason`) and expose a tiny,
zero-I/O per-runtime `suggestedMinVersion` manifest instead
([spec](../spec/update.md#suggested-minimum-versions)), stored in
`packages/oar/assets/suggested-versions.json`, embedded at build time into
`packages/oar/src/suggested-versions.generated.ts`, and exported from
`@botiverse/oar/suggested-versions` (`SUGGESTED_VERSIONS_URL`,
`suggestedVersions`, `parseSuggestedVersions`, `checkSuggestedVersion`). Hosts
can check an installed version offline or refresh the JSON directly from
GitHub without waiting for a library release, and prompt for an upgrade only
when a CLI falls below the recommended threshold for current flagship models
(covering both strict client-version gating as in Codex and built-in model
catalog recognition as in Claude Code `2.1.321` versus `2.1.319`), never as a
binary claim about whether a specific model can run.

**What would reopen it:** runtimes routinely gating multiple active models on
distinct high CLI versions where a single per-runtime floor forces an
unwanted major upgrade or causes frequent user confusion.

## Bounded orientation without readiness policy (2026-11-16)

**Considered:** removing both `orient()` and `usability()`. They were added
in [#477](https://github.com/botiverse/oar/pull/477) to compose reader calls,
deadlines, cost depths and a readiness verdict for hosts. Raft and Ferry
read and cache individual surfaces at different cadences, so an aggregate
was not needed by those hosts.

**Retained:** Airwing depends on `orient()` for one total time budget,
local/account/models depths and a separate outcome for each probe, including
skipped, timed-out and unsupported results. That concrete host requirement
keeps the function, its snapshot types and the
[orientation contract](../spec/orientation.md). Independent readers remain
available for hosts that own their scheduling and caching.

**Removed:** `usability()` and its readiness types, and the `oar orient` CLI
command ([#819](https://github.com/botiverse/oar/pull/819), re-rejected in
[#1818](https://github.com/botiverse/oar/pull/1818)). Airwing can derive
readiness policy itself; a boolean verdict is not another native fact. Hosts
decide which observations are required, how fresh they must be, and how to
select or suspend a runtime. On a terminal, `@botiverse/oar-cli` exposes
single-surface read commands (`oar installation`, `oar account status`,
`oar account usage`, `oar models`, and `oar inventory`) that inspect one
explicit surface and cost boundary at a time without inventing an aggregate CLI
exit-code verdict across installed and unavailable runtimes. Removing the
projection and the CLI command does not change the snapshot or its readers.

**Gate for future composition:** a host must explicitly need the combined
operation. A new shared readiness policy would also need evidence that
hosts require the same interpretation; having the underlying facts alone
is not sufficient. Reopening a CLI orientation command requires an operator or
automation workflow that cannot be served by the single-surface JSON read
commands or a small `@botiverse/oar` `orient()` script, paired with an agreed
exit-code contract that does not conflate partial per-runtime probe failures
with overall command failure.

## CI installs accepted runtime versions, not latest (2026-11-17)

**Considered:** keeping PR and main CI on each runtime's latest release, so
every change is tested against what users install today.

**Refused:** on 2026-11-17 Qwen 0.28.0 was advertised on npm while its
tarball returned 404. The Qwen jobs of PRs open at the time failed before
any test ran, and the release gate waits on the same jobs. The failure said
nothing about OAR. A red PR or release gate should be about the change;
one caused by an upstream release blocks unrelated work and teaches people
to rerun instead of read.

**Accepted:** PR and main CI install every native CLI at an exact
version from `.github/runtime-versions.json`
([#887](https://github.com/botiverse/oar/pull/887),
[#890](https://github.com/botiverse/oar/pull/890)) and fail if the
installed CLI reports another version. A version is meant to enter that
file only through a reviewed bump PR whose exact head passed the supported
matrix. Minimum, replay and historical pins never move automatically. SDK
versions stay in the package manifests and lockfile, and the clean-install
gate constrains the Pi SDK family to them. The scheduled
`runtime-latest.yml` resolves the newest releases once into a frozen
candidate record, runs the suites against them, and fails on its own when a
release breaks; it never edits the accepted file. The live CodeBuddy npm
installer and the published Pi ranges are checked there instead of in the
gate. Transitive dependency ranges of the pinned CLIs still float
([development notes](../development.md)). Cost: CI can lag what users
install until a bump merges, and each runtime release needs a bump PR.

**What would reopen it:** the scheduled run failing to catch upstream
breakage before users report it, or bump PRs lagging far
enough that hosts routinely run versions CI has not seen.

## Extending sessions OAR did not start (2026-11-17)

**Considered:** one extension description (tools, startup instructions,
notifications that wake the agent) that OAR translates into each runtime's
own plugin, extension or hook format, so a host can add the same behavior to
a Claude Code or Pi session the user opened outside OAR. A host that runs a
supervising agent (Airwing) asked.

**Refused.** OAR's record, status and controls all rest on holding the native
connection of a session it started. Reaching a session someone else started
means writing into the user's plugin, hook or configuration directories,
which changes their own runtime for every later session and cannot be taken
back reliably; OAR does not write user configuration anywhere else. Each
vendor's plugin format also differs, so a shared description would be a
separate packaging product, not this layer. For sessions OAR starts, the same
three needs are already per-session and write nothing:
`serveMcpTools` with `SessionOptions.mcpServers`, `appendSystemPrompt` or
`systemPrompt`, and `Session.deliver()`. What each runtime refuses is in
`Runtime.refusedSessionOptions`.

**What would reopen it:** runtimes that offer a native way to attach tools,
instructions or input to an existing session without writing user
configuration, and a host that needs it.

## A new runtime's first version (2026-11-13)

**Considered:** shipping a new runtime with sessions first and adding sign-in,
usage and the other account-side members in later releases, as happened with
several runtimes before.

**Refused:** a host offers a runtime to its users as a whole: they sign in,
pick a model and watch their limits in the same place they chat. A runtime
whose sessions work but whose login or usage is missing pushes each host to
build its own workaround or wait, which is the per-host integration OAR exists
to remove. So the first version covers every surface the runtime natively
offers, and states each one it does not offer, with what was checked. The
order for finding them is the same as for sessions: the runtime's own
interface first ([how](../development.md#how-to-add-a-new-runtime)).

**What would reopen it:** a runtime whose account side cannot be verified
without spending that the owner has not approved; ship sessions then and say
so in the release notes, rather than deferring silently.

## Claude limit resets through its interactive UI

**Was refused (2026-11-10), now provided (2026-11-12):** Claude
`inspectLimitResets` and `redeemLimitReset` by driving Claude Code's hidden
`/limit-reset [fable|full|5-hour|weekly]` command in a pseudo-terminal.

It was refused because Claude Code 2.1.322 offers the command only in its
interactive UI (not in `-p`, the SDK or the control protocol; its
`get_usage` request reads the plain usage endpoint, without resets), and
OAR never uses the subscription credential itself. An offline probe of the
real TUI against a fake backend, by the Raft team, found that keys in the
first ~250 ms of the dialog are dropped; that a bare command at the 5-hour
limit sent an old-style claim without asking for confirmation; that on
accounts with only the old program opening any `/limit-reset` at the 5-hour
limit spends the old reset, kind or no kind; and that nothing outside the UI
can make a retry reuse the claim's request id, so a lost answer after Yes
leaves the outcome unknown.

The project owner reversed it for Raft: if a host offers this at all, the
driver belongs in OAR. Raft had already built it inside its daemon, pinned
to one Claude Code version and to Linux, and it broke at every Claude Code
update; that version-bound work is what OAR exists to carry once for every
host. The hazards did not go away, so the
[contract](../spec/account-usage.md#claude-limit-resets) carries them
instead of hiding them: the command always names a kind; a key is sent only
on a screen recognised word for word, and an unknown command dialog ends
the attempt with Esc; unknown onboarding ends it without keys; listing is its own member, never part of the pollable
`accountUsage`, and at the 5-hour limit it needs the caller's statement that
the person accepted the old program's risk; OAR reads usage itself right
before the first command; an answer lost after Yes is `unknown` and is
never retried; and the idempotency key is kept only for the life of the
process. Upstream request, still open:
[anthropics/claude-code#108851](https://github.com/anthropics/claude-code/issues/108851).

**What would change it:** a non-interactive form of the operation (a `-p`
command, an SDK or control-protocol request, or a CLI subcommand) that
reads what is left without spending it and redeems one kind at a time. OAR
then moves to it, as it does for Codex, and the pseudo-terminal driver is
removed. The vendor prohibiting automated use of the command would remove
the member instead.

## Antigravity consumer login

**Was refused (2026-11-05), now provided (2026-11-10):** OAR login and status
for an Antigravity consumer (Google) account. It was refused because the
vendor's FAQ says third-party access using Antigravity login violates its
terms, and OAR did not want to make that a one-call setup step.

The project owner reversed it for Raft: OAR does not use the credential
itself. It runs the CLI's own `agy acp --login`, relays its URL and the
person's pasted code, and then runs the CLI's own ACP server, so whether a
host's use of a consumer account fits the vendor's terms is the host's and the
user's judgment, not something OAR can decide by withholding a wrapper. The
[runtime page](../runtimes/antigravity.md#login) states the terms and the API
key alternative. Logout is the CLI's own ACP `logout` (added 2026-11-11 once
`agy acp` was found to declare it; print mode still refuses `/logout`).

**Updated (2026-12-01):** The vendor's
[Additional Terms of Service](https://antigravity.google/terms) now
explicitly permit running the unmodified Antigravity harness through its
supported interfaces (including third-party UI wrappers over ACP, calling it
as a tool or subagent from another harness, and headless CLI mode), while
still prohibiting direct use of Antigravity entitlements or credentials
outside the official runtime, modifying or bypassing the runtime,
repurposing the harness as a raw model proxy, or sharing, pooling, or
reselling individual entitlements. As of 2026-12-01, the vendor's
[FAQ](https://antigravity.google/docs/faq) still carries earlier wording.

**What would reopen it:** the vendor blocking non-interactive or ACP use of
consumer logins, or stating that an ACP host's use is prohibited in a way that
puts users' accounts at risk through OAR's own action.

## No inferred settlement disposition (2026-11-06)

**Refused:** an OAR event or timer that infers whether each completed DSH job
or child queued a notification, including a claim that none was queued. A host
needs this distinction to decide whether to keep a session and its tool context
available after the last `task_ended`. The decision belongs to the native
notification producer, not the OAR projection.

The [native probes](../../experiments/dsh-settlement-notifications/README.md)
on DSH 0.2.1-rc.5 and 0.2.2-rc.1 found durable inbox changes, but no uniform
record of the notification decision for each settlement. Job settlement comes
before notification insertion; silence at that boundary is not a negative
receipt. Quiet delivery and exhausted wake budgets leave notices pending,
while model kill and a waiting read can suppress them. Normal subagent
notification insertion comes before its end event, so its ordering differs.

OAR preserves the existing native facts. Hosts can reconstruct the current
inbox as described in the [runtime page](../runtimes/dsh.md#root-completion-and-background-work),
but an empty inbox cannot promise that no later work will arrive. Native
`whenIdle()` concerns current agent activity and is not exposed as a
settlement-disposition contract. No public interface or inferred record is
added.

**What would reopen it:** a native durable record associating each settlement
with its notification and wake decision, including an explicit no-notification
outcome, verified by a native regression.

## Pi synchronous terminal submission (2026-11-05)

**Refused:** releasing Pi SDK/RPC's run gate before publishing an ordinary
`turn_ended`, to allow a host observer to submit its next prompt synchronously.
Pi 1.5.0 defers `prompt()` calls made during settlement publication; the
promise can resolve before that input is admitted. Extensions compete in the
same native scheduling path. Adapter attempts to reconstruct per-input
admission introduced hangs, lost extension input and status/gate disagreement.
That risk to ordinary execution is not justified by synchronous observer use.

The Pi adapters retain the gate until the terminal observer returns. The
record fold may already show `idle`, so the host submits its next prompt
after returning from the observer, not from inside it. The
[record contract](../spec/record-stream.md) and
[compaction contract](../spec/manual-compaction.md#ownership-records-and-state)
state this exception. Independent cancellation, refusal recovery and disposal
fixes do not change that ordering. The
[native regression](../../sea-trial/vendor/pi-turn-admission.vendor.test.ts)
checks SDK/RPC refusal inside the observer, admission afterwards and ordinary
held-input FIFO using local scripted providers, without paid requests. Pi
Durable's native submission/watch mechanism is separate and remains unchanged.

Extension-handled input disposition, competition with held input and their
replayable status need a separate record/ownership design; no inferred or
fabricated completion is added here.

**What would reopen it:** Pi supplies reliable admission for each `prompt()`
call, or a concrete host needs synchronous submission and native evidence
shows how to support it without compromising ordinary execution.

## No stderr channel or process priority option (2026-11-06)

**Refused:** `SessionOptions.recordStderr` and `SessionOptions.oomScoreAdj`. Raft
asked for both to move Codex onto OAR, and OAR agreed on 11-05 before asking
what a host needed underneath. tygg challenged that, and the probes changed the
answer.

A host wants to know a turn is reconnecting. On Codex 0.163.0 and 0.167.0 a
dropped stream sends `error` with `willRetry: true` and writes no stderr line, so
the signal was in the protocol and OAR had not translated it. It is now the
existing `retry` event. A stderr channel would have every host parse a runtime's
log text, which is the work OAR exists to remove, and that text promises nothing.
An unparsable or wrongly typed tool argument logged one stderr line, went back to
the model, and the turn completed. A turn that ends with no text because the model
said nothing is reported accurately as completed. The original report of a quiet
turn (Codex 0.153.4) has no surviving session, so this does not explain it.

A host wants runtime children killed before itself. It already chooses
`installation.command`, so a wrapper sets the score before `exec`, for every
runtime, with no window ([process priority](../spec/runtime-matrix.md#process-priority)).
An OAR option would set it after spawn, on Linux only, and needs every adapter wired.

`OAR_CHILD_STDERR=inherit` remains for an operator debugging one process.

**What would reopen it:** a state a host must act on that a runtime reports only on
stderr, with a native reproduction. That case gets a typed event for the state,
not the raw stream. For priority: a runtime whose command cannot be wrapped.

## Bounded retention by eliding content (2026-11-05)

**Accepted:** `SessionOptions.retainedBytes` removes native and tool payloads
from the oldest retained frames and marks them `elided`. Raft asked for a bound
because a build-heavy Codex session retains every frame. In a Codex 0.163.0
sample of six commands, `item/completed` frames held 97% of 2.8 MB, half of it
as `native` and half as the same output in events.

**Refused:** dropping whole records, by count or by bytes. `status()`, `usage()`
and the other queries fold over all records, so each fold would need a
checkpoint, and `seq` and `carries` would gain holes. That cost is not justified
while the remaining record shell is small. Lossless production is kept because
observers receive everything first, and elision is explicit.

**What would reopen it:** measurements showing the record shell or text still
exhausts memory under a real limit (reopened 2026-12-21 by a 7.4-day,
1.09M-record heap snapshot; see
[bounded record count and incremental projections](#bounded-record-count-and-incremental-projections-2026-12-21)).

## Native manual compaction with attributable completion (2026-11-02)

**Accepted:** a host can restore current prompt options, request native
compaction, wait for completion, then submit its next input. Claude and Codex
otherwise defer changed prompt configuration until compaction. A successful
ordinary `/compact` prompt is insufficient: a project command can replace
it, and Claude can return ordinary success after reporting compaction failure.
The control contract and runtime adapters own this decision, through
[`Session.compact` and `Runtime.manualCompaction`](../spec/manual-compaction.md).

OAR does not implement a summarizer, reset history, or infer a boundary from
text. Completion needs native identity or an exclusive native operation.
Busy dispatch is refused unless a regression proves both queued command
identity and attributable completion. Caller timeouts stop observation, not
native work; the input gate stays occupied until native settlement or session
loss. This lets hosts distinguish "not admitted", "still unknown", and
"finished" without guessing from a successful turn or elapsed time.

The [native controls](../../sea-trial/vendor/manual-compaction.vendor.test.ts)
use local scripted providers to test resume, completion, failure, busy input,
caller deadlines and disposal with no paid requests. Pure regressions cover
identity counterexamples, replayable status and synchronous reentrancy.
Unsupported interfaces stay absent, and unverified candidates remain
undeclared. Codex remote compaction remains source-only evidence.

**What would reopen it:** a native receipt that safely correlates queued
compaction, an atomic command-source invocation, or a host need for
runtime-specific compaction options supported by equivalent native evidence.

## Accepting deferred resume prompts (2026-11-02)

**Reversed:** the Claude prompt and Codex append refusals introduced in
[#469](https://github.com/botiverse/oar/pull/469). Their evidence observed the
first resumed request, not the next compaction. Claude retains a saved prompt
snapshot until compaction; Codex retains the saved developer message until
compaction. Current open options govern subsequent requests. Refusing those
options prevented hosts from maintaining their prompts and the advice to omit
them caused instructions to disappear later.

**Accepted:** forward the native options and declare measured timing through
`Runtime.resumedSessionOptions`, owned by the runtime contract and adapters.
A host can decide whether to remind the model immediately or wait for native
compaction. The declaration distinguishes a different supplied value from an
omitted value, without duplicating refusal rules. OAR does not compare strings,
inject a first message or fork history. Undeclared entries are untested.

The [native regression](../../sea-trial/vendor/resume-system-prompt.vendor.test.ts)
reads the declaration and tests both values before and after compaction using
scripted providers, with no paid requests. Other declared runtimes have the
[matching resume regressions](../spec/runtime-matrix.md#resumed-session-options).
The API is optional and opens that were formerly refused now reach native
behavior; Claude/Codex hosts should pass their current prompts on every resume.

**What would reopen it:** native evidence that an accepted option never takes
effect, a timing change the declaration cannot represent, or a concrete host
need requiring more than the per-option supplied/omitted distinction. Grok's
conditional append and OpenCode's version-dependent support remain outside
this declaration; remote Codex compaction is still an evidence gap.

## Tool environment in a shared Codex process (2026-11-16)

**Considered:** pooling Codex sessions whose `env` differs by moving each
session's whole `env` into its thread's configuration. A host whose agents
each carry their own credential shares nothing otherwise.

**Status:** designed, not implemented. `SessionOptions` has no `toolEnv` yet; it lands with admitted shared placement ([codex runtime page](../runtimes/codex.md)).

**Refused for `env`, accepted for a tool-only scope.** Codex reads some
variables at process level for itself (API keys, proxies, certificates,
`CODEX_HOME`); thread configuration cannot change those, so a session's `env`
moved there would silently run with another session's values. Variables a
host means only for the tools started for a session are different. On Linux,
Codex 0.169.0 delivered them per thread to the shell
(`shell_environment_policy.set`) and to stdio MCP servers
(`mcp_servers.<name>.env`); the first measurement had tried MCP `env_vars`,
which forwards process variables and could not carry them
([MCP environment](../../experiments/codex-thread-isolation-2026-11-16/mcp-env/README.md)).
So the tool-only variables get their own session input (`toolEnv`), applied
per thread in a shared Codex process and merged into the process environment
when the session runs alone; `env` keeps splitting the pool
([rule 1](system.md#shared-runtime-processes)). Only an explicit shared
request pools sessions whose `toolEnv` differs, and only on a measured
platform (Linux so far); automatic placement keeps them apart, so no host
loses hook access to these values without asking for sharing. No session
credential goes into the shared process environment, because Codex copies
process variables into live shell snapshots.

**Declared, not hidden:** hooks and user-configured MCP servers that forward
variables with `env_vars` keep the process environment in a shared process;
same-user tools can read a peer's environment through `/proc` in either
placement, and in a shared process also the other sessions' conversation
history through the app-server (its WebSocket listener was measured; its
stdio pipes are reachable the same way); the values travel in the native requests OAR records, so every
`toolEnv` value is redacted in records whatever its name (the record-stream
contract gains that rule with the implementation). A fresh process resuming a thread without its configuration
has none of them, so the input is applied on every open.

**What would reopen it:** a Codex version on which a thread's tool values
reach another thread's children, appear in a persisted file or a model
request, or stop reaching the shell or MCP servers; a platform other than
Linux, which needs the same measurement before it shares this way; and, for
hooks, a native way to give them the thread's values.

## Host approvals for verified ACP runtimes (2026-12-18)

**Considered:** keeping ACP permission requests on OAR's unattended bypass
policy for every session. The CodeBuddy probe found that its default mode
emits `session/request_permission`, while `dontAsk` silently rejects tools and
`bypassPermissions` executes them. The probe also showed that an
`allow_always` grant is process-scoped and is requested again after
`session/load` in a new process. Persisting such a grant in OAR would change
the vendor's security boundary.

**Accepted:** `SessionOptions.approvals` has two explicit policies. `"host"`
holds a native request and exposes `Session.answerApproval(requestId,
decision)`. `"decline"` starts the runtime's verified non-bypass denial mode
(such as CodeBuddy's `--permission-mode dontAsk`) and answers any permission
request that still reaches OAR with only a unique `reject_once` option or the
protocol's `cancelled` outcome. The omitted value preserves the existing
unattended behavior. Decisions keep the runtime's native option IDs and kinds.
They are never upgraded to an `allow_always` or `reject_always` choice and
never persisted across processes.

The answer contract is keyed only by `requestId`, because ACP tool-call IDs
are absent from some permission protocols. A pending request is withdrawn on
native cancellation, turn closure, process exit or disposal. A late answer
reports `already_resolved`, `runtime_exited` or `disposed` according to the
stream's reachability. Unverified runtimes declare `approvals` in
`refusedSessionOptions` before launch.

The verified runtime set now also includes Claude Code's and Qwen Code's
stream-json `can_use_tool` callbacks. Claude and Qwen have only one-time
`allow` and `deny` behaviors, so `cancel` remains unsupported there and the
adapters never synthesize a persistent choice. The real Claude 2.1.346 and
Qwen 0.26.5 regressions cover their respective default-mode host paths and
decline paths. Qwen keeps its existing yolo launch when the option is omitted,
and only Qwen 0.26.0 or later declares the host approval options supported.

The cheapest regression is the fake ACP request test covering pending,
allow-once, reject, cancel, turn-end withdrawal, ambiguous options and
duplicate answers. The CodeBuddy vendor regression separately verifies that
explicit `--permission-mode default` and `--permission-mode dontAsk` arguments
take precedence over settings that say `bypassPermissions`.

**What would reopen it:** a runtime proves a different request identity or a
durable grant model, or supplies a host approval protocol whose lifecycle
cannot be represented by the current request and response records.

## Noninteractive native permission modes, not host approvals (2026-10-28)

This historical decision is superseded for verified ACP runtimes by the
2026-12-18 host-approval contract above. Its Claude-specific launch policy
and evidence remain unchanged.

**Accepted:** a Claude host can tighten native policy through `launchArgs`
without adding a general approval API. The Claude adapter omits its default
bypass when an explicit supported mode is given, supplies native local
approval denial, and refuses interactive prompt targets before launch.
Default bypass remains unchanged. This lets embedded hosts such as DSH
choose a native restriction without silently waiting on an answer nobody
can send. The durable evidence is the [native investigation](../../experiments/claude-permissions/README.md)
and [adapter regression](../../sea-trial/vendor/claude-permissions.vendor.test.ts).

The runtime owns permission evaluation. OAR neither grants requests on the
host's behalf nor presents plan classification as an OS sandbox. The host
owns policy persistence: it must repeat its mode on resume, because omission
restores OAR bypass. Mode readback uses Claude's native init frame, never a
configured default or inferred opening record. This remains Claude-specific
launch policy, with no new shared Session member or event.

**Deferred:** `Session.answer` and a human approval flow. They need request
ownership, response records, cancellation and exit handling, and a policy
for unanswered requests. **What would reopen it:** a host that needs to
present a native permission request to a human and return that person's
answer. The current demand is noninteractive restriction, not that workflow.

## Control objects as the event model (2026-09-03)

**Considered:** the first event model (v1), in which control objects carry
the facts: `begin()` and `settle()` fan out the turn events, and a fact
reaches consumers only while its control object is open.

**Refused, because it loses facts in five ways:**

- **Synthesized turn boundaries**: if `begin()` / `settle()` fan out
  `turn_started` / `turn_ended` themselves, the skeleton of the stream comes
  from "our API was called", not from the runtime.
- **A closed control plane swallows facts**: an `if (!isSettled) fanOut(...)`
  gate silently drops runtime events arriving after settlement.
- **A mandatory `turnId` loses facts without a turn**: pi's session-level
  events (compaction, queue, retry) belong to no turn and would have
  nowhere to go.
- **One answer split across two paths**: a turn outcome half in a promise
  and half in an event, or a steer half in a return value and half in the
  stream, forces every consumer to join the two. kimi-cli leaks the turn
  outcome into `_handle_prompt`'s return value, while the `TurnEnd`
  docstring admits it "may be omitted" when interrupted.
  [src: kimi-cli wire/server.py:644-755; wire/types.py]
- **Query masquerade**: a `contextUsage()` that caches the latest usage seen
  carries no seq, so it can neither be aligned with other records nor
  replayed.

Control and facts are therefore records on one stream, and control never
decides whether a fact exists ([record stream](../spec/record-stream.md)).

**What would reopen it:** a control-object model shown to keep every fact
in all five cases.

## Separate channels for control and facts (2026-09-03)

**Considered:** fixing the control-object model by giving control and facts
a channel each.

**Refused, because every shipped runtime carries both on one channel:**

- kimi-cli's message algebra is one union whose discriminator is "does it
  expect a reply": `type WireMessage = Event | Request`, the `Request`
  docstring verbatim "a message that expects a response". On the wire only
  the shape differs (a request has an id); one `_write_queue` and one
  `wire.jsonl` hold everything.
  [src: kimi-cli@cbc15c0 wire/types.py; wire/jsonrpc.py:49-56,174-204;
  wire/server.py; wire/file.py]
  KLIP-12 lists "no new transport channel" as a non-goal.
  [doc: klip-12, Implemented]
- codex: `OutgoingMessage` carries notification / request / response on
  one connection. [src: codex-rs/app-server/src/outgoing_message.rs:1-80]
- kimi-cli routes sub-agent records **by obligation** (request-class records
  passed through verbatim, the rest wrapped as `SubagentEvent`) on the same
  channel and send: the split is by obligation, not by channel.
  [src: subagents/runner.py:393-428]

**And because total order is what channel splitting cannot buy back:** two
paths share no seq, so "did the abort land before or after that
tool_result" becomes permanently unanswerable. A transport stream per
sub-agent loses it the same way, so attribution is a field on the record
([attribution](../spec/attribution.md)).

**What would reopen it:** a consumer that two channels serve and one ordered
stream cannot, together with a way to keep one total order across them.

## Concurrent control planes and prompts (2026-09-03)

**Considered:** concurrent control planes, and concurrent prompt queueing:
a session taking a new prompt while a turn runs.

**Refused, because no shipped runtime needs them:** kimi-cli returns
`INVALID_STATE` with a TODO in the source, pi has no such form, claude and
codex do not expose the semantics. [src: kimi-cli wire/server.py:644-755]
A session has one control plane and at most one active turn: a prompt
while a turn runs is rejected `busy`, never queued implicitly, and input for
a later turn is the explicit `queue`
([record stream](../spec/record-stream.md#record-contracts)).

**What would reopen it:** a runtime that defines concurrent prompts
natively, and a host that needs them.

## A storage layer (2026-09-03)

**Considered:** oar persisting the records it retains, so a stream can be
replayed after the adapter process dies.

**Refused, because applications own their data layer**
([replay boundary](foundations.md#replay-boundary)): a host persists the
records beside its own product data, indexes and retention policy, and
replays them through the same projections. The kernel retains records in
memory for the adapter process's lifetime. A rebuild from the runtime's
native history was refused separately
([session history readback](#session-history-readback-2026-09-15)).

**What would reopen it:** oar running as a service that outlives the hosts
it serves ([placement](hard-problems.md#beyond-a-single-local-process)), so
that no host process is there to hold the log.

## A usage basis label (2026-09-03)

**Considered:** a usage `origin` or accounting-basis label on usage records
(per-turn or cumulative, which of a runtime's overlapping views), so a
consumer can reconstruct how a number was counted.

**Refused, because applications need correct, usable numbers, not a
reconstruction of provenance.** Which runtime view is authoritative and how
to deduplicate stay inside each adapter
([usage](../spec/attribution.md#usage-one-constraint)). Both ACP usage RFDs
are still Draft with open items verbatim including "Ambiguous totals",
"Per-turn vs cumulative", "Cost separation", so a basis label would hand
consumers an unsettled problem.
[acp, pinned clone bb2ef8f7: session-usage.mdx; end-turn-token-usage.mdx:26,97,101]

**What would reopen it:** ACP settling those items, or a consumer whose
decision needs the basis and not only the number.

## A per-agent cursor filter (2026-09-03)

**Considered:** a cursor that resumes one sub-agent's records only (a
`streamId` filter on `Cursor`).

**Refused, because no consumer has demonstrated "resume just one
sub-agent".** For a single-agent view, resume the whole stream and filter
client-side by `agentPath`
([cursor](../spec/session-graph-and-cursor.md#the-resumable-cursor)).

**What would reopen it:** a consumer that must resume one sub-agent and
cannot read the whole stream to do it.

## Session history readback (2026-09-15)

**Asked for:** a provider-independent way to read a stored session back
through oar (`readSession(id)` returning the transcript) so a host can show
what happened before it resumes. The native history and live-stream
differences are documented under
[codex](../runtimes/codex.md#observation-children-and-history),
[claude](../runtimes/claude.md#session-creation-and-resume), and
[pi](../runtimes/pi.md#observation-history-and-children).

**Refused, primarily because stored state and the live wire are not
isomorphic.** A readback therefore needs a second projection per runtime,
and its output cannot honestly be a `Frame` (the runtime never said it on
the wire). The two honest shapes both cost more than they return: a
separate `HistoryEntry` vocabulary makes every host maintain a second fold,
and projecting stored state to `Event` forces the spec to redefine
`turn_started`, which is read from the prompt request record, not from a
runtime fact. Either way the cost lands in every adapter and in the spec.

**And because the value is small.** A host that runs a session is already
subscribed to it, so it holds every `Event` it ever rendered. Persisting
that flat stream rebuilds the transcript exactly and follows the host's own
fold when the fold changes; the runtime's native resume
(`SessionOptions.resume`) gives the agent its memory.
The [session persistence comparison](../prior-arts/feature-comparison.md#会话历史与恢复)
records host-owned transcripts alongside native history access and resume.
Paseo also exposes history reading, so the comparison supports separating
these responsibilities; it does not establish that hosts never need native
history readback. The host
contract is therefore: persist
`Session.events()` (or a voyage log when the native frames matter), keep
`runtime` plus `Session.id`, resume natively.

**Originally not decided here:** listing a runtime's stored session ids without their
contents was a smaller, separate question.

**Resolved for driver-native discovery (2026-12-18, #631):** the common
`Session` contract still gains no history readback, but a runtime's own entry
point may expose native session discovery and reading with that runtime's
fields and pagination. The first implementations are
`experimentalCodexListThreads` and `experimentalCodexReadThread` on
`@botiverse/oar/runtimes/codex`: they call `thread/list` and `thread/read`
without resuming a thread, and a listed `id` can supply
`SessionOptions.resume` directly. Native turns and items remain Codex-shaped
data, never fabricated live `Event`s. This is an explicit binding to Codex,
not a provider-independent listing or history schema. For connection-scoped
methods, `experimentalCodexNative(session).request(...)` uses the live Codex
connection and records the native request and response. Native mutations are
the host's responsibility because OAR's projection may not know their effects.
`experimentalOpencodeListSessions` provides the same native discovery boundary
for OpenCode through ACP `session/list`, retaining ACP session metadata and
pagination rather than defining a cross-runtime listing schema. Claude's
local-store readers and live control escape hatch are recorded under
[Claude driver-native session store and native control](#claude-driver-native-session-store-and-native-control-2026-12-26).

**What would reopen it:** a host whose sessions are created outside it (by
the vendor CLI directly) and that must render them, or a runtime landscape
where stored history and the wire share one shape. Then the choice is
between the `HistoryEntry` vocabulary and the `Event` projection with a
readback-aware `turn_started`, and it goes through the decision gates above.

## Recording claude's effort read-back (2026-09-29)

**Asked for:** `SessionOptions.effort` promises that a requested level is
never dropped silently, and `Session.effort()` reads the runtime's own
report. claude 2.1.284 reports the level it will send in one place only:
the `get_settings` control request, whose `applied.effort` is "what will
actually be sent to the API" after env overrides, settings clamps and model
defaults ([claude runtime page](../runtimes/claude.md#models-instructions-and-context)).
The claude adapter asks it at open when an effort is requested and refuses
the open on anything else. Every other stdout line becomes a frame, so the
question was whether this answer should too, giving `effort()` a value on
claude.

**Refused, because the answer is not only the effort.** `get_settings`
takes no parameters, and it answers with the merged settings of every
source (`effective`, `sources`: hooks, permissions, any `env` block)
around `applied`. Recording it verbatim, and `native` is never trimmed,
would copy a user's settings, secrets in an `env` block included, into
every consumer's log: oar itself asked for them, and the runtime would not
have volunteered them in the session. The answer is consumed like codex's
`initialize` reply: adapter plumbing, not the session's words. A
successful open is the confirmation that claude runs the requested level;
`effort()` stays null on claude and the contract comment says so.

**What would reopen it:** claude reporting the effective effort in its
stream (`system/init` or the `assistant` frame; the transcript file already
records `effort` per assistant message, but oar never reads transcripts),
or a `get_settings` that can be narrowed to `applied`.

**Reopened (2026-12-02, extended 2026-12-05):** `SessionOptions.effortFallback: "lower" | "any"` lets hosts
accept host-clamped, model-clamped, or (with `"any"`) upwardly overridden effort
on claude (for example `maxEffortLevel`, `xhigh -> high` on 4.6 models, or a
third-party model reporting `max` when `high` was requested), which requires surfacing
the actual applied level through `Session.effort()` and `{ kind: "effort", effort }`
rather than forcing hosts to echo the requested level. Following Qoder's
redaction pattern (`packages/oar/src/runtimes/qoder/session.ts`), whenever
claude's `get_settings` read-back runs at open (`effort` or `modelRequests`
set) and reports a string `applied.effort`, the adapter now reports a redacted
`control_response` frame whose `response.response` replaces every key
(`effective`, `sources`, etc.) with `"[redacted]"` except `applied: { effort }`
(stripping all other `applied` fields) and emits `{ kind: "effort", effort }`.
No user settings, hooks, permissions, or `env` values enter records, while
`Session.effort()` and record replay reflect the runtime's actual applied level.

## Reaching a runtime through another host's adapter (2026-10-05)

**Considered:** driving a runtime through an adapter someone else wrote
for it, rather than through the runtime's own interface. Lody publishes
ACP adapters for devin, DeepSeek Harness, codex, claude and others
(`acp-extension-*`), and Zed publishes `codex-acp` and `claude-agent-acp`.
With OAR's shared ACP kernel, each of those would be one launch command
instead of an adapter of our own.

**Refused, because the adapter becomes a second owner of the facts OAR
exists to keep.** OAR's record stream holds what the runtime said on its
own wire, and each event is read out of that frame
([record stream](../spec/record-stream.md)). An adapter in between has
already chosen what to forward and how: it merges text pieces, drops or
reshapes tool results, decides what a steer, a usage report or a subagent
looks like, and answers approvals by its own policy. OAR would then record
the adapter's projection as if it were the runtime's words, and every fix
would wait on a project whose goals are its own host's. This is the choice
OpenDAL makes for Google Cloud Storage: it talks to the GCS API, not to its
S3 compatible endpoint, though an S3 service already exists.

**What counts as native:** the interface the runtime's own vendor ships
and maintains. A first party ACP server is native (`opencode acp`,
`kimi acp`, `grok agent stdio`, community `dima acp`), and so is an SDK or a
CLI protocol from the vendor (`codex app-server`, claude's stream-json,
`@cursor/sdk`). A runtime without one waits for one, or OAR writes its
adapter against whatever the vendor does publish.

**What would reopen it:** a runtime whose vendor names a third party
adapter as its supported interface, or adopts one into its own
organization.

## Reading facts out of content text (2026-10-12, 2026-10-16)

**Considered:** deriving a fact from the text a runtime sends as content.
Two hosts asked: rowrow, for `<think>...</think>` in an OpenAI-compatible
model's text to become reasoning (pi), and Raft, for the `Exit code N` that
claude prints in a Bash result to become the call's `exitCode`.

**Refused, because the text is content, not a report.** A model or a
command can print the same words (a script that echoes `Exit code 1`, a
model that writes the tags literally), and a runtime may change its
wording in any release. OAR's record must also match what the runtime
itself stored: pi keeps and replays those tags as text, so a reasoning
part OAR invented would exist nowhere in pi's session. A tool call's
`result` and `exitCode` are therefore only the runtime's explicit fields
(claude `is_error`, pi `structuredContent.exit_code`), and absent when it
gives none ([record stream](../spec/record-stream.md)). A host that wants
a heuristic applies it on its own layer, over OAR's record. The fix for
reasoning in text belongs to the provider, which can split it into its own
field (pi declined the same request upstream, pi#9007).

**What would reopen it:** a runtime that documents a text form as its
stable interface for the fact. When a runtime ships the fact as a field,
OAR maps the field, as it did for pi's exit code.

## Authentication status scoped to a workspace (2026-10-28)

**Considered:** adding `cwd` and `launchArgs` to `AuthStatusOptions` so Qwen's
reader can see project credentials and `--openai-api-key` too.

**Refused:** the shared status surface describes this user's authentication on
this machine. It is not proof that any particular session can run. Other
runtimes, including Claude, can also acquire credentials from project settings
that their status does not inspect. Qwen keeps that common scope, reports
configured credentials as `unknown`, and states the excluded sources in its
logged-out detail. The [status contract](../spec/login.md#machineuser-status-scope)
and [Qwen mapping](../runtimes/qwen.md#authentication-status) keep these limits
visible without selecting or validating a provider.

**What would reopen it:** a host needs authentication evidence scoped to a
specific workspace or launch configuration. Revisit the common contract then,
with evidence across the affected runtimes, instead of adding Qwen-only
options now.

## Reading a runtime's internal conversation database (2026-11-15)

**Considered:** reading Antigravity's local conversation database
(`antigravity-cli/conversations/<session>.db`, SQLite) to learn what its ACP
stream leaves out. On 1.5.9, with the Gemini API provider and synthetic
failures, a turn that ends on a provider failure (401, quota, rate limit after
retries, a broken stream) is reported over ACP only as warning text followed
by `end_turn`. A background command that finishes after `end_turn`, and the
model's later reply, produce no ACP update (only a late title notification
arrives). The database holds both: a terminal error step, and the command's
step moving from running to done. Other hosts read it: t3code for the first
case and ADE for the second.

**Refused for now.** The database is the runtime's private storage, not an
interface. Its payloads are protobuf with no published schema, so a reader
works from field numbers. The step type that carries the terminal error also
carries recoverable retry warnings. In all four samples the terminal row was
first observed after the prompt answer, and the measurement cannot show which
was committed first. The background command updates its existing row in
place. A reader built on this would decide the turn's outcome and the
session's liveness, the two facts hosts trust most, and it would fail silently
when Antigravity changes its storage. Parsing the warning text is refused for
the reason in the earlier entry
[Reading facts out of content text](#reading-facts-out-of-content-text-2026-10-12-2026-10-16).
OAR therefore records what ACP says, keeps the warning text in the record,
and states the gap on the [Antigravity page](../runtimes/antigravity.md),
with the 2026-11-15 Antigravity experiment as evidence. The fix belongs in the
runtime's own interface, and both gaps were reported upstream:
[antigravity-cli#1570](https://github.com/google-antigravity/antigravity-cli/issues/1570)
(failures over ACP, consolidated as a duplicate into still-open
[antigravity-cli#1485](https://github.com/google-antigravity/antigravity-cli/issues/1485))
and
[antigravity-cli#1461](https://github.com/google-antigravity/antigravity-cli/issues/1461)
(updates after `end_turn`, closed upstream citing 1.5.10 immediate background
delivery, 1.5.15 keeping `session/prompt` open across non-daemon background
work, and 1.5.28 step-keyed chunk `messageId`; verified on 1.5.15, with
non-daemon and `IsDaemon: true` commands re-verified on 1.6.2, while
`IsDaemon: true` completions remain tracked in
[antigravity-cli#1698](https://github.com/google-antigravity/antigravity-cli/issues/1698)). The 1.5.9 changelog promises more specific
failed-turn reporting; the measured ACP answer did not change.

**What would reopen it:** Antigravity closing `#1485` or `#1698` without an ACP
fix, a host reporting real harm from a failed turn shown as completed or a
session shown idle while work continues, or a signed-in provider path that
behaves differently. A reader would then be version-gated to the schema it
was verified on, record every row it reads as a native frame, and treat an
unknown schema as "not observed", never as success.

## ZCode before it can name a session (2026-11-15)

**Considered:** adding ZCode through its headless stream
(`zcode -p --output-format stream-json`), the only entrance that uses the
official `zcode login` (its app-server expects the host to supply account
authentication, which would mean OAR handling the user's credential). An
alternative was letting a session's id arrive with its first prompt.

**Refused for now.** On 3.18.2 built from source, the headless session id first
appears with the first prompt's events, and `--resume` with an id OAR chose
fails with "Session not found" before any model request. No option for
creating an empty session or choosing its id was found among the CLI's
arguments (`apps/zcode-cli/packages/cli/src/arguments.ts`). OAR's session
contract gives every open session its runtime-native id at once, which hosts
persist and resume with (`Session.id`, part of the session identity
[foundation](foundations.md)). Making that id optional for one runtime would
leak into every host's data model, and the workarounds (spending a model call
to obtain an id, or opening only sessions the user already created) are
worse. The same source reading found no native model flag, model list, status
or usage query, and the prompt is passed as a command-line argument. The
comparison is in the
[ZCode experiment](../../experiments/zcode-headless-2026-11-15/README.md).

**What would reopen it:** ZCode adding a way to create or name a headless
session up front (for example `--session-id`, which OAR already uses for
Claude Code and Qoder), or letting `app-server` use the official login.

## Duplicate public helpers without host use (2026-11-16)

**Considered:** keeping every adapter function, parser and convenience fold
public because it already had an export, even where hosts use the Runtime
member or a shared reducer instead.

**Decided:** remove the confirmed unused exports and the few test-only exports
whose host agreed to migrate. Keep their implementations and regression tests
internal. A smaller public surface lets a host choose the supported reader or
reducer without choosing between equivalent adapter entrances. Runtime and
Session members, record shapes and the types used by retained contracts do not
change. The [migration table and audit](../../experiments/public-api-sweep-2026-11-16/README.md)
record each removed name and the checked host revisions.

Evidence overrides a broad removal category: `claudeInstallation` remains
because a public dependent uses it, and Airwing's orientation imports remain.
Runtime-author SPI is judged by its supported construction contract, not
host import counts: the image guard and held-queue helper remain public.
Other survey candidates that still need host confirmation remain public too.
The form data and its types stay public; host validation and launch mapping
are host responsibilities. This change only repairs references to retired
exports in spec pages; reorganizing those pages is separate work. Likewise, the
drafted machine capability reporting and reduction helpers (`toMachineReport`
and `effectiveForm` in
[config forms](../spec/config-form.md#machine-capability-reporting), plus
`acceptMachineReport` and `storedValueOutcome` proposed in
[#1819](https://github.com/botiverse/oar/pull/1819)) stay unbuilt and
unexported from `@botiverse/oar/forms` until an end-to-end daemon emitter and
live host consumer migrate additional runtime forms and demonstrate that
multiple hosts share the exact wire report, connection-epoch freshness rules,
and launch-outcome verdicts.

**What would reopen it:** a host needs a removed observation or operation that
cannot be expressed through the retained contracts. Review the common need
and native evidence before adding a public entrance; an internal helper's
existence alone is not evidence that it belongs in the API.

## Codex Desktop candidate discovery (2026-12-14)

**Decided:** keep the synchronous
[`codexInstalledExecutableCandidates`](../runtimes/codex.md#process-ownership-installation-and-account-usage)
entry and make `desktopBuildExecutables` internal. The host that requested
[the subpath](https://github.com/botiverse/oar/pull/743) confirmed it uses
the complete list and the optional fourth argument for tests. The December
consumer survey found no direct use of the folder reader in the checked
hosts. Dynamic loading and unobserved consumers limit that evidence.

This breaks imports of `desktopBuildExecutables`. For discovery, use the
full list and apply host version selection to its candidates. The default
reader still orders the builds within each folder. There is no public
replacement for scanning an arbitrary directory.

**What would reopen it:** a host needs to inspect a particular build folder
and cannot use the ordered candidates for its platform and environment.

## Runtime pages keep what the code cannot say (2026-11-19)

**Considered:** keeping each runtime page as a full prose description of its
adapter (launch arguments, timeouts, frame names, event tables, file lists,
refused options, version floors, test counts) and correcting pages as
audits find them out of date, or adding a test that checks pages against the
code's declarations.

**Decided:** a runtime page keeps only what the code cannot say: how the
native tool behaves (measured, with version, date and evidence link), where
the runtime differs from the contract and why, and what a host must know to
use it safely (credentials, side effects, installer quirks). How the adapter
works is read from its code and tests; what it supports is read from its
declarations (`refusedSessionOptions` carries a reason for each refusal,
`sessionCapabilities`, the members present). Counts and versions that change
with the code are not written on pages; dated version check reports keep
them.

A long-running audit of the runtime pages found nearly every error in prose
that restated the implementation: `SessionOptions.fork` was refused by 13
adapters and named on none of their pages, two pages said a runtime had no
inventory after a skill catalog was added, and pages named stale SDK versions,
test counts, error names and cleanup paths. Each correction fixed one page and
left the cause. A test comparing prose to declarations would keep the
duplication and add upkeep; removing the duplication removes the class of
error. Readers are increasingly agents, which read the adapter directly.
The [Devin page](../runtimes/devin.md) is the first one written this way.

Spec pages follow the same rule. A spec page states the cross-runtime
semantics a type cannot carry (what a result means, what a call may do to
the machine, what is never promised) and leaves which runtime does what to
the adapters and their declarations. Per-runtime tables on spec pages had the
same errors the runtime pages had.

The same audit found a process left running after a status read timed out,
because each adapter bounded its one-shot native query its own way. The
requirement adopted here: one-shot native queries share one helper that stops
the process tree at the deadline, with a contract test across runtimes. Both
exist: `withQueryDeadline`
([`shared/executable/query.ts`](../../packages/oar/src/shared/executable/query.ts)),
with [`tests/native-query-deadlines.test.ts`](../../tests/native-query-deadlines.test.ts)
and [`tests/account-query-deadlines.test.ts`](../../tests/account-query-deadlines.test.ts).

**What would reopen it:** a host that cannot get what it needs from the
declarations, contracts and code, and needs an implementation fact on the
page. Add the fact as a declaration where it can be one.

## Showing what the model received (2026-11-19)

**Status: shipped for Claude and bundled Pi SDK** ([spec](../spec/model-request.md); Pi RPC and the remaining adapters declare a refusal).

**Considered:** a request-body hook per runtime (Raft has one for Pi and
was about to add one for Claude); reconstructing the request from each
runtime's transcript; pointing every runtime's base URL at an OAR proxy;
emitting each request as a record.

**Decided:** one opt-in session option, `modelRequests: "latest"`, and one
member, `Session.lastModelRequest()`, filled only from what the runtime
itself exposes at request time (a native dump, extension event or plugin
hook), and only as the provider body the runtime built. Runtimes without
such a mechanism, or that expose the request only before their provider
adapter converts it, refuse the option and declare the refusal.

A hook per runtime is the per-runtime host code OAR exists to remove. A
transcript lacks the system prompt and tool schemas, the parts a user opens
this view to see, so a reconstruction would look complete while missing what
matters. A proxy puts OAR in the credential path and cannot reach prompts
built on a vendor's server. A record per request would grow the stream with
the square of the conversation's length; like `contextBreakdown()`, this is
a reading, and a host that wants every request stores it itself.

## Using a runtime's stored credentials (2026-11-20)

**Considered:** a blanket rule that OAR never reads a runtime's stored
login credentials. It was stated in review on 2026-11-20 to rule out
showing the Antigravity account email. `agy` 1.5.13 returns it from no CLI
command, print-mode command or ACP method, while its TUI banner shows it;
the only local copy is the `id_token_email` field `agy` saves beside the
token at login, taken from the OIDC `id_token`.

**Refused as a rule.** OAR already reads stored credentials: Kimi and
Factory account usage resolve their credential files and call the vendor's
usage endpoint ([account usage](../spec/account-usage.md#environment)). The
project owner stated the actual principle: OAR does not create usage the
runtime's own client would not create.

1. **Reading without a request is allowed.** Anything OAR can learn
   locally, a stored credential included, it may read. Reading the email
   `agy` saved at login sends nothing anywhere.
2. **A request is allowed when the native client makes the same one** in
   ordinary use, for example its usage or user-info call, at a comparable
   rate. OAR does not invent request patterns a person using the client
   would never produce, and it never proxies the vendor's API with the
   credential (a reverse proxy, or serving model requests for anything but
   the runtime itself).
3. **The runtime still owns its store.** OAR never writes, refreshes or
   migrates a stored credential, because the running client may be
   refreshing it at the same time. Token bytes, file paths and raw provider
   replies never reach results, records, logs or error text.
4. **An OS keychain or credential manager needs its own decision.** A read
   there can prompt the person or be attributed to OAR rather than the
   runtime, so status and usage polls do not read it, and a runtime that
   keeps its only copy there gets a decision of its own first. When a
   runtime can keep the login in either a keychain or a plain file, OAR
   reads the file only once it has shown the file is the store the runtime
   uses: the runtime's own record says so (Kimi's OAuth `storage`
   setting, no keyring-sealed `auth.v2.*` entry for Factory), or no keychain service
   is present for it to prefer (Antigravity on Linux without Secret
   Service). Otherwise the value is omitted or `unsupported`, because a
   file the keychain shadows can name an account the person has since left.
5. **A private format only feeds answers that fail closed.** OAR checks
   what it reads against the format it knows, and an unrecognised or
   unreadable store gives a missing field, `unsupported` or
   `reauth_required`, never a guess. That covers display values such as an
   email or plan name, and a credential passed to a request the native
   client also makes, where the vendor rejects a wrong one (Kimi and
   Factory usage). Facts about the session itself, such as a turn's outcome
   or a session's liveness, do not come from private storage
   ([Reading a runtime's internal conversation database](#reading-a-runtimes-internal-conversation-database-2026-11-15)),
   because there a silent format change would become a wrong answer
   instead of a missing one.

The runtime's own interface still comes first where it gives the fact
(Claude account usage through `get_usage`, Grok identity through its ACP
method, the Antigravity plan through ACP `authenticate`): it is cheaper to
keep correct than a private format.

**What would change it:** a vendor stating that a specific use in 1 or 2
violates its terms in a way that affects users, or a measured case where a
read changed the runtime's own state.

## Gating one-shot CLI print mode behind explicit opt-in (2026-11-26)

**Considered:** removing Antigravity `accountUsage()` altogether, routing it
through `agy acp`, or keeping `agy -p` / `--print` always enabled unless a
particular host runtime-branched on `"antigravity"`.

**Chosen:** add an explicit `allowPrintMode?: boolean` option (default `false`)
on `AccountUsageReadOptions`, `InventoryOptions` and `OrientOptions` (plus
`--allow-print-mode` on `oar account usage` and `oar inventory`), returning a
typed `print_mode_disabled` refusal without spawning any process unless a caller
opts in. Expand the Linux/macOS file-based Antigravity skill reader to stable
CLI `1.5.10` and later (adding `~/.agents/skills` for `1.5.16` and later, verified
on `1.5.18`) so skill discovery needs no CLI process there, while keeping
Windows, pre-1.5.10, prerelease and versionless installations behind `allowPrintMode`. Persistent structured
protocols (Claude bidirectional `stream-json` control protocol, Codex
app-server, Grok ACP) and direct billing HTTP readers stay on by default.

**Why:** inspection of `agy 1.5.18` shows `agy acp` exposes no account quota or
credits RPC method (`RetrieveUserQuotaSummary` and `GetG1Credits` run only in
memory; `~/.gemini/antigravity-cli/` stores no quota cache), leaving
`agy -p "/usage"` and `"/credits"` as the only native source. At the same time,
one-shot CLI print mode carries consumer-account Terms of Service policy risk
when scheduled unattended in the background and starts configured global stdio
MCP servers even for read-only `/usage` and `/skills`. Making opt-in part of the
shared OAR contract lets every host withhold unattended `agy -p` / `--print`
queries without branching on runtime IDs, while preserving explicit manual
refreshes for hosts and CLI users who choose to allow it.

**Reversed (2026-12-01):** Removed `allowPrintMode` (`--allow-print-mode`) and
`print_mode_disabled` from `AccountUsageReadOptions`, `InventoryOptions`,
`OrientOptions`, `AccountUsageSnapshot`, `InventoryResult`, and the `oar` CLI,
while preserving the Linux/macOS `1.5.10` and later zero-process local file
skill reader (`skill-files.ts`, including `~/.agents/skills` on `1.5.16` and
later).

**Why reversed:** The vendor's
[Additional Terms of Service](https://antigravity.google/terms) now explicitly
permit running the unmodified Antigravity CLI in headless mode (though the
vendor's [FAQ](https://antigravity.google/docs/faq) still carries earlier
wording as of 2026-12-01). Once the consumer-terms bar is no longer a
blanket prohibition that forces every host to suppress print-mode queries,
keeping a single-runtime transport switch and refusal code across three shared
contracts violates OAR's cross-runtime interface consistency. Live probing on
`agy 1.5.18` (2026-12-01) confirmed `agy -p "/usage" --output-format json`
still starts configured global stdio MCP servers (`~/.gemini/config/mcp_config.json`)
because `agy 1.5.18` offers no `--safe-mode` or `--no-mcp` isolation flag
(unlike Claude's `--safe-mode`). As noted under
[orientation depth and effects](../spec/orientation.md#depth-and-effects),
adapter-specific query costs belong on each runtime's documentation page rather
than as a cross-runtime opt-in option, so OAR documents that startup cost
directly on [Antigravity](../runtimes/antigravity.md#orientation-query-costs)
and [account usage](../spec/account-usage.md).

**What would reopen it:** Google prohibiting headless or automated invocation
of `agy -p` (removing or re-gating the print-mode reader), or a second runtime
needing a shared cross-runtime query-isolation gate. Separately, `agy acp`
adding a native account-usage/credits RPC or `agy -p` adding a verified
side-effect-free query mode would move Antigravity off unconstrained print
mode, and verified Windows junction directory discovery parity would enable the
local file skill reader on Windows.

## Keep app-specific Pi sign-in inside the approved client

Google approves the Ultra OAuth client for the official Pi application.
[Pi's client boundary](https://github.com/earendil-works/pi/blob/8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2/README.md#forks-and-the-google-ai-ultra-plan-sign-in)
also applies when an application embeds Pi packages. A registry entry alone
cannot authorize an embedded application to use that client. For this flow
OAR delegates to the installed Pi CLI, including sign-in and credential checks.
The host selects that same installation for RPC sessions. The CLI facade
offers only flows verified on that surface. Other subscriptions require
their own review. The SDK sign-in menu excludes this application-only flow.

A local credential check establishes configuration. A native request to
sign in again establishes rejection. Neither establishes the calendar time
of the next authorization. Hosts own reminder policy. OAR reports no guessed
deadline and makes no Google requests on the user's behalf.

## Devin manual login

**Accepted (2026-12-15).** Devin's documented manual flow fits the host login
contract once OAR owns a private terminal on Linux and macOS. The CLI creates
the browser challenge, reads the code, exchanges it and stores the result.
OAR relays only the login link and a manual code prompt. A request to suppress
the local browser also covers the CLI's alternative sign-in page. Refuse when
the necessary terminal or suppression mechanism is unavailable.

The CLI reports an existing login even for rejected stored credentials.
Confirm that response with native status. An explicit logout remains the
person's decision. Never clear a credential as part of retrying login.
Revisit Windows when a verified terminal and browser controls are available.

## Keep OpenCode and Devin host approvals refused until a native non-bypass gate is verified

**Update for OpenCode v2 only.** The [v2 approval path](../runtimes/opencode.md#host-approvals)
uses per-agent rule readback and refuses saved project grants from 2.2.7.
The two major lines have separate installation capabilities, so v1 and
Devin retain the refusal below.

**Rejected (2026-12-22).** Do not remove `approvals` from
`opencodeRefusedSessionOptions` (#1708) or `devinRefusedSessionOptions` (#1709)
without a verified native non-bypass permission gate and captured permission
lifecycle.

**Why:** `SessionOptions.approvals` (`"host" | "decline"`) requires switching a
session out of unattended auto-execution into a native approval-gated mode where
permission-gated actions do not execute silently (`"decline"` explicitly starts
a non-bypass mode that denies permission-gated actions without saving a grant).
In OpenCode (`anomalyco/opencode` `v1.18.35`,
`packages/opencode/src/agent/agent.ts`), the default `build` agent merges
`defaults` (`"*": "allow"`, asking by default only for `doom_loop`,
`external_directory`, and reading `*.env` / `*.env.*`), and `opencode acp`
exposes no CLI `--permission-mode` or ACP `session/set_mode` approval gate; a
synthetic global `OPENCODE_CONFIG_CONTENT` permission ruleset cannot substitute
because OpenCode appends per-agent rules after global rules
(`packages/opencode/src/permission/index.ts`), letting a user agent's `"allow"`
override global `"ask"`. In Devin (`devin 3000.12.57`), `session/new`
advertises five modes (`accept-edits`, `smart`, `ask`, `plan`, and `bypass`),
and no real Devin permission prompt has been captured: selecting `accept-edits`
without native verification risks auto-approving file edits when `ask` is a
separate advertised mode, and synthesizing unverified
`session/request_permission` option IDs or turn-end refusal outcomes violates
the vendor-regression bar in [host approvals](../spec/runtime-matrix.md#host-approvals).

**What would reopen it:** For OpenCode, an upstream session-level non-bypass
approval mode over ACP (or an authoritative per-session permission gate that
wins over agent-level `"allow"` rules on both OpenCode v1 and v2 without
mutating persisted user configuration), verified in vendor regressions on both
lines without pre-seeding `opencode.json`. For Devin, an authenticated Devin CLI
probe capturing which advertised mode (`ask` vs `accept-edits`) gates both file
edits and shell commands across new and resumed sessions, the verbatim
`session/request_permission` option list, and the native turn-end outcome after
allow and reject, replayed in `tests/fixtures/fake-acp-devin.mjs`.
