# Attribution and usage

> Part of the [record-stream spec](README.md). Related design pages:
> [hard problems 9-10](../design/hard-problems.md#attribution-the-most-underestimated-part),
> [foundations](../design/foundations.md).

## Attribution is a field on the record, not a transport channel

Sub-agent and parent-agent records interleave in the same stream, and
consumers must be able to answer "which agent does this record belong to".
That needs an attribution mark on the record, not a second transport
channel. "Multiplexing" means main and sub agents sharing one stream, never
multiple control planes.

Attribution is the single field `agentPath` (the leaf element identifies
the stream; `[]` means root). No second encoding of the same dimension is
carried.

### Evidence: every shipped runtime is single-connection, with attribution as a frame field

- claude: `Task` can start parallel sub-agents; their messages are
  flattened into one stream-json output, linked by `parent_tool_use_id`.
  [sym]
- codex: one app-server connection; a child is its own thread whose
  notifications arrive on the parent's connection, linked by
  `subAgentActivity.agentThreadId`, each thread reporting its own running
  total in `thread/tokenUsage/updated`. [env: `experiments/codex-child-threads.ts`]
- grok (ACP): a child has its own ACP sessionId but travels the same ACP
  connection. [src]
- cursor (`@cursor/sdk`, in process): no connection at all; a child's
  updates arrive through the parent run's `onDelta` as `tool-call-delta`
  wrappers keyed by the `task` call id. [env]
- kimi-cli (native wire): sub-agents open no new connection; the parent
  wire receives `SubagentEvent{parent_tool_call_id, agent_id,
  subagent_type, event}` wrapper records sharing the one `_write_queue`
  with ordinary events. [src: wire/types.py:242; subagents/runner.py:393-428]
- kimi-code 0.38 (native KAP over WebSocket): one connection + one session;
  the agent graph's key is `(session_id, agent_id)` and `agent_id` is a
  frame field, not a socket per sub-agent.
  [src: kimi-code@0999454 ws-control.ts:35-180;
  sessionEventBroadcaster.ts:414-543]
- pi: no native sub-agents; naturally single-stream. [src]

A transport stream per sub-agent would permanently lose total order, which
is why [two channels were refused](../design/decisions.md#separate-channels-for-control-and-facts-2026-09-03);
attribution does not readmit them through the back door.

## The record envelope: self-certifying attribution

Every record certifies its own attribution (which session, which agent), is
orderable, and is locatable, so consumers can demux, attribute, and resume.
The envelope is `sessionId` / `agentPath` / optional `spanId` / `seq` /
`receivedAt` (shape in [record-stream.md](record-stream.md#record-contracts));
nothing in it is invented by oar except the ordering. Each field passes a
deletion test:

| Field | Without it |
|---|---|
| `sessionId` | grok's child sessions and codex's child threads interleave on one connection ([env] 0.149.0) and cannot be demultiplexed. It has a real referent, not invented by oar: claude's `CLAUDE_CODE_SESSION_ID`, codex's `CODEX_SESSION_ID`. [env][src] |
| `agentPath` | `[]` = root, `[...]` = sub-agent lineage. The cross-agent ID collision ([runtime-matrix.md](runtime-matrix.md), hard spot 1) has no solution. |
| `spanId?` | Runtime-native turn id. A mandatory turn id would drop pi's session-scoped facts ([decision](../design/decisions.md#control-objects-as-the-event-model-2026-09-03)). |
| `seq` | Monotonic cursor basis; replay determinism covers `seq` only ([session-graph-and-cursor.md](session-graph-and-cursor.md)). |
| `receivedAt` | Best-effort observation time, explicitly outside the determinism guarantee; identity rests on `seq`. |

### Example 4 · Parent/child interleaving + the composite key

```
seq=88  ✓ frame  root          tool_call {id:"call_3", Task → spawn sub-agent}
seq=89  ✓ frame  path=["a1"]   assistant_text "Let me check first…"
seq=90  ✓ frame  root          assistant_text "Meanwhile I'll look elsewhere…"
        ↳ parent and child interleave in one stream; agentPath lets every
          record certify its own attribution
seq=91  ✓ frame  path=["a1"]   tool_call {id:"call_1", …}
        ↳ sharing a name with a historical call_1 in the parent stream is
          fine: identity = (agentPath, id), and (["a1"],"call_1") ≠
          ([],"call_1"). See hard spot 1 in runtime-matrix.md
```

## Associating a task with its child model

A host can display the child's model as soon as the runtime identifies it.
Seed the task with `task_started.model` when the native start reports a
resolved child model. Otherwise the initial value is unknown. Apply each
attributed `model` event in record order to fill or replace that value.
The two forms of attribution use different joins:

- **Child session.** Match `event.sessionId === task.childSessionId` and
  `event.agentPath.length === 0`. DSH's parent `subagent/catalog` identifies
  the child session. Its model is on the child's `subagent/descriptor` and
  subsequent `request/header` frames.
- **Same session.** Match the task's session ID and the exact path
  `task.childAgentPath` when present, falling back to
  `[...task.agentPath, task.toolCallId ?? task.taskId]` when absent. A
  reopened task (such as a Claude subagent resumed via `SendMessage`) keeps
  its original child `agentPath` even when `task.toolCallId` names the later
  wake call, so joining through `task.childAgentPath` (populated on
  `task_started` or learned on the first attributed child frame via
  `task_updated`) keeps the join accurate without inspecting native fields
  such as `native.agent_id`. Comparing the prefix keeps sibling and nested
  calls in their own scope.

Keep observations keyed by session and path if a child frame arrives before
the task is linked. Missing fields leave the selection unknown until a source
reports it. Root selection comes from the root session's own empty path.
A tool's requested model, a parent default and a token ledger are separate
observations.

## The attribution spectrum: a protocol responsibility, not app-layer improvisation

If attribution is not in the protocol, every app reimplements parent
linkage and token splitting, each inconsistently; independent codebases
already show the degeneration (adapter red lines in
[runtime-matrix.md](runtime-matrix.md)).

- claude: `parent_tool_use_id` (linkage) → `agentPath`; the session total
  is `result.modelUsage` (every model call, subagents and compaction
  included), the root's entry the main loop's `result.usage`, and the
  subagents' spend unattributed. In the 2.1.292 usage recording, its first
  child assistant frame carried the stream-start usage. In 2.1.330 multiple
  assistant blocks carried the same spawning call ID and model. [env]
- codex: child threads → derived child sessions, with per-thread usage.
  [env]
- grok (ACP): nested sessions; child has its own sessionId + per-child
  usage. [src]
- cursor (`@cursor/sdk`): attributed; a child's updates carry
  `agentPath = [...parentPath, taskCallId]`, and each run's `turn-ended`
  usage is the root's. [env]
- antigravity (ACP): opaque; only the root is marked. The CLI 1.5.0
  adapter declares opaque pending a native child-attribution probe. The
  retired agy_acp_server 1.2.1 flattened the child's tool calls and text onto
  the parent session (the child id survived only as a `toolCallId` prefix)
  and reported no usage. [env]
- factory (droid stream-jsonrpc): opaque; droid runs `Task` sub-agents in
  child sessions (`child_session_available`) that the adapter does not link
  yet. Their `childTokenUsage` on the parent's turn end is added to the
  session total, not the root's entry
  ([factory](../runtimes/factory.md#usage-and-context)).
- kimi (KAP, `>= 2.7.2-botiverse.1` / `>= 2.7.3`): attributed (#2); when
  supported by the installed CLI, OAR opens native KAP instead of ACP,
  subscribes dynamically to child agents on WebSocket (`subscribeAgents`), and
  maps `agent_id` to `agentPath` using `item.agent_refs` and
  `task.child_agent_id` / `parent_tool_call_id` ([kimi](../runtimes/kimi.md)). [src]
- kimi (ACP fallback): opaque; an internal graph exists, but the default ACP
  server subscribes only to the main agent. The protocol honestly marks root
  only; fabricating a child graph from display text is forbidden. [src]
- opencode v1 (ACP): opaque; a `task` subagent runs in a child session of its
  own, but `opencode acp` forwards only its own sessions' parts, so the
  parent's `task` tool call is all that arrives. [src] opencode 1.18.34
  `acp/event.ts`
- opencode v2 (ACP): nested; forwarded child updates carry
  `_meta["opencode/child-session"]`, whose `id` and `parentID` give the child
  session and its graph edge ([runtime-matrix.md](runtime-matrix.md#per-runtime-landing-matrix)). [src]
  From 2.3.0, background children arrive on `opencode/session/child_update`
  after OAR declares the capability; the edge also needs the parent's
  `subagent` output naming the child ([mapping](../runtimes/opencode.md#v2-session-behavior)). [env]
- kimi-cli (native wire): full attribution, recursively unbounded
  (`SubagentEvent(event=SubagentEvent(...))`). Both of its offline
  consumers flatten the wrappers and lose attribution, which is
  unrecoverable once flattened; the protocol must therefore guarantee
  attribution on the record. Unbounded recursion is also why `agentPath` is
  an array: a single `parent` field cannot hold the lineage.
  [src: wire/types.py:242; vis/api/sessions.py:28-42]
- kimi-code (native KAP): native wire graph key is `(session_id, agent_id)`,
  with every frame carrying `agent_id`; shipped OAR KAP resolves each child
  `agent_id` via `item.agent_refs` or `task.child_agent_id` +
  `parent_tool_call_id` into `agentPath` and subscribes to child agents dynamically. [src]
- ACP's attribution gap: zero hits for `parent*` / `subagent*` / `child*`
  across four schemas. In org Discussion #690 real clients can only guess
  parent/child from `_meta` / `rawInput`; spec-repo draft PR #855 offers a
  candidate fix (child session + parentSessionId / parentToolCallId /
  subagentId), unmerged. Status: formally discussed, a candidate fix in a
  draft RFD, no protocol commitment. [acp]

**Hard constraint:** the protocol must never merge session and agent into
one dimension. The ACP draft chooses child-session (#3); kimi-cli and
kimi-code choose record-level attribution (#2). The protocol must express
both; otherwise grok's child sessions (and codex's child threads, [env]
0.149.0) can only be faked as pseudo-agents, or KAP's agents faked as
pseudo-sessions. A child session's records therefore carry `agentPath []`
under their OWN `sessionId`, and the Session folds scope to the root
session ([record-stream.md](record-stream.md#the-rules)).

**Full-spectrum principle:** the protocol supports opaque (#1) →
attribution (#2) → nested-session (#3). oar carries only the structure the
runtime exposes and never fabricates (Kimi ACP fallback stays opaque and keeps
`agentPath` at root; Kimi KAP subscribes to children and populates `agentPath`). Vendor escape hatches (grok's `_x.ai/*`) are per-runtime
capabilities declared explicitly on the oar side, not protocol guarantees.
[acp]

## Usage: one constraint

**oar guarantees that the externally exposed usage numbers are correct.**
The external shape: a session total, plus an optional per-agent breakdown
that is deduplicated and, with `unattributed`, directly summable (sum =
total), plus `withChildren`. Which runtime view is authoritative and how to
deduplicate (grok's multiple overlapping views, codex's per-thread totals
over each thread's life, claude's main loop beside its every-call total,
pi's flat usage) sinks entirely into each runtime adapter and never crosses
the protocol surface.

- **The total is everything the runtime reports this session spent.** Where
  the runtime reports a session total of its own beyond its agents' figures
  (claude's `modelUsage`: main loop, subagents, sidechains, compaction), it
  is the total, and the adapter puts it on the `usage` event as `total`.
  Elsewhere the agents' figures sum to it.
- **An honest remainder.** `unattributed` is what the total includes that no
  agent entry accounts for: the total less the breakdown, never split
  between agents by estimate. An agent gets an entry only where the runtime
  attributes its spend without guessing; claude's subagents get none
  ([claude](../runtimes/claude.md#token-totals)). Absent when the agents
  account for all of it.
- **Derived child sessions, added once.** `withChildren` is the root total
  plus each reachable child's independently reported total, including nested
  children, each counted once. `session_linked` records native lineage, and
  `graphOf(records)` lets both `usageOf` and SessionView compute the same
  amount in replay. A child's report that arrives before its lineage still
  counts once the edge arrives, and a repeated cumulative report replaces the
  earlier one. Foreign session ids alone do not imply lineage.
  Codex reports independent per-thread totals. Grok's prompt ledger may
  already include a child's calls, so its child ledgers remain native-only
  to avoid double counting. The root's independent automatic follow-up is
  counted, but a background child that finishes after its parent prompt can
  still be missing from OAR's totals ([Grok evidence](../runtimes/grok.md#context-usage-billing-and-compaction)).
  OpenCode's context-only child reports supply no token total. The adapter
  resolves this accounting difference; hosts do not need runtime checks.
  `withChildren` is absent when no linked child reports independent token
  usage, and while the root's total is null. Older logs without lineage also
  leave it absent, unless a caller supplies an explicit graph to `usageOf`.

The protocol carries no usage `origin` or accounting-basis label
([decision](../design/decisions.md#a-usage-basis-label-2026-09-03)).

An optional `usage.acu` carries a separate native-session cumulative estimated
ACU reading (currently Devin), not a token total or a per-open delta. The root's
largest reported estimate survives duplicate or delayed observations; absence
does not mean zero. It is not attributed to descendants or summed across
reopened sessions. When replaying a mixed-session stream, pass the native
session ID to `usageOf(records, sessionId)`; without a scope, ACU is omitted.
See [Devin](../runtimes/devin.md#session-acu-estimate).

**Token totals count from when this Session opened, on every runtime**
([#169](https://github.com/botiverse/oar/issues/169)). A `usage` event's
`tokens` and `usage()` cover what this Session's own turns spent: a Session
that resumed a native session never includes what earlier Sessions on it
spent, so a host adds a conversation's Sessions up by summing their totals.
Native scopes differ and stay in the adapter. For pi, cursor and grok the
adapter adds up what this process reports, so their totals start at zero.
pi-durable's conversation ledgers span the conversation's life; the adapter
subtracts their totals at attachment from every later report.
claude's `modelUsage` is a running total that a resumed process continues
from the previous one's ([env] 2.1.292); before this Session's first turn
the adapter asks claude `get_usage`, whose `session.model_usage` is that
running total, and subtracts it, model by model, from every later report.
When that answer does not come (a timeout, an error, no session totals),
the resumed Session's `usage` events carry `context` only and
`usage().total` stays null ([claude](../runtimes/claude.md#token-totals)).
codex's thread total spans the thread's life; after a resume codex
re-reports it once, before this Session's first turn starts, and the adapter
subtracts that report from every later root total, `cacheRead`, `cacheWrite`
and `reasoning` included. It subtracts codex's own number and never
estimates one. Don't know, don't report: a resumed codex Session whose first turn
starts without that report (codex before 0.151.0) cannot tell its share, so
its `usage` events carry `context` only and `usage().total` stays null,
never the thread's lifetime figure
([codex](../runtimes/codex.md#connection-session-creation-and-resume)).

Usage itself is a seq-carrying `usage` event read from a frame on the
stream, and `usage()` is a fold returning `{ value, seq }` (the query rule
in [record-stream.md](record-stream.md)). Per-agent attribution rides the
envelope. [sym][src]

### Example 7 · What external usage looks like

```
External (protocol surface):
  session total:              input 45_231 / output 8_120   ← guaranteed correct, usable as-is;
                                                              null until the runtime has reported any
                                                              (never a guessed zero: kimi's ACP fallback
                                                              carries context fullness only)
  optional per-agent split:   root  30_100 / 6_050
                              a1    10_131 / 1_070          ← deduplicated
  unattributed:                      5_000 / 1_000          ← in the total, no agent's (claude's subagents,
                                                              compaction); split + unattributed = total
  withChildren:               input 60_231 / output 9_120   ← the total plus each derived child session's, once
Adapter-internal (never crosses the protocol surface):
  grok    multiple overlapping views → adapter picks the authoritative one and dedups
  claude  latest modelUsage (every call, cumulative) → session total, less a resume's get_usage baseline;
          result usage (main loop, per turn)         → accumulated into the root's entry
  codex   per-thread totals over the thread's life → one child session per thread,
          less the total codex re-reports on resume
  pi      flat usage                 → session total only; no fabricated breakdown
```

### Reasoning tokens

`TokenTotals.reasoning?` is the runtime-reported part of `output` used for
reasoning. `output` already includes it: never add `reasoning` to `output`
or to `input + output`. It is independent of reasoning text and effort;
neither proves a token count. An absent field means unreported, while a
reported zero stays zero (except on `muse`, which maps `usage.reasoningTokens`
only when `> 0`).

The field follows the same accounting as the other totals: accumulated
per agent, summed into session totals and `withChildren`, and subtracted
from a native lifetime total's opening baseline. Only reported parts are
summed; a report without the field adds nothing. `usageOf(records)` and
SessionView preserve it through JSON replay.

| Runtime | Native counter | Evidence |
| --- | --- | --- |
| codex | `tokenUsage.total.reasoningOutputTokens` | real app-server 0.162.0 / 0.162.1, scripted Responses `output_tokens_details.reasoning_tokens`; new and resumed sessions [env] |
| grok | prompt `_meta.usage.reasoningTokens`; independent root follow-up `turn_completed.usage.reasoningTokens` | retained native wire fixtures; shared prompt/follow-up accounting [env] |
| pi | assistant `usage.reasoning` | pi-ai 1.1.0 `Usage`; optional provider-reported subset of output [src] |
| pi-durable | model and tool ledger entries' `reasoning` | Pi Durable 1.1.0 `UsageState` uses pi-ai `Usage`; subtract attachment snapshot [src] |
| cursor | `turn-ended.usage.reasoningTokens` | SDK 1.0.37 `TokenUsage` / `TurnUsageInput`; optional subset of output [src] |
| dsh | `usage.reasoningTokens` of durable `assistant/message` | optional native field [src]; the tested pi-ai route drops the provider's count, so it was absent on the wire |
| factory | absent: `tokenUsage.thinkingTokens` stays in the native frame | whether `outputTokens` includes it is not established without a Factory model ([factory](../runtimes/factory.md#usage-and-context)) |
| antigravity | `session/prompt` usage `thoughtTokens` | Gemini's 5 candidate and 3 thought tokens yielded 8 output, including 3 reasoning, on [agy 1.5.12](../../experiments/antigravity-prompt-usage/README.md) |
| opencode v2 from 2.0.22 | root prompt `usage.thoughtTokens` | added to native output and retained as a reasoning subset ([source and controls](../../experiments/opencode-prompt-usage/README.md)) |
| muse | root `session/tokenUsage` `usage.reasoningTokens` (mapped only when `> 0`) | MSP `session/tokenUsage` projection (`muse/projection.ts`); zero counts stay absent [src] |
| claude, bottega, kimi, opencode v1 and v2 before 2.0.22, qwen, qoder, codebuddy, devin | absent | no verified native reasoning counter on the integrated surface |

[Accounting regressions](../../tests/reasoning-tokens.test.ts) pin absence,
zero, agent/child totals and replay. The
[Codex vendor test](../../sea-trial/vendor/reasoning-tokens.vendor.test.ts)
checks nonzero counts on both sides of a resume without an account or model
request to a real provider. Pi's field mapping is verified with its SDK
types and projection tests; no real-provider nonzero count is claimed for Pi.
Cursor 1.1.0 reported nonzero reasoning on October 27, 2026; its
[recorded native fixture](../../tests/fixtures/cursor-usage-1.1.0.json) and
projection tests retain that evidence.

### Cache reads and writes

`TokenTotals` carries two optional parts of `input`: `cacheRead` (input read
from the runtime's prompt cache) and `cacheWrite` (input written to it).
`input` keeps its meaning, all input with cache reads and writes included,
so a host can tell a wake that read the cache from one that rewrote it
without `input` changing under existing consumers
([#161](https://github.com/botiverse/oar/issues/161)).

- Each part is the runtime's own number, present only when the runtime
  reports it; the two are independent. A reported 0 is 0; an unreported part
  is absent, never derived from the other numbers.
- Both accumulate the way `input` does: per `agentPath` in the adapter, and
  summed over agents for the session total (or read off the runtime's own
  session total, claude's `modelUsage`), so `usage()` stays directly usable
  and its breakdown plus `unattributed` still sums to the total. A report
  without a part adds nothing to it; a part that has appeared stays.

| Runtime | `cacheRead` | `cacheWrite` | Evidence |
| --- | --- | --- | --- |
| claude | `cacheReadInputTokens` of each `result.modelUsage` model (total); `result.usage.cache_read_input_tokens` (root) | `cacheCreationInputTokens` of each model (total); `result.usage.cache_creation_input_tokens` (root) | both added into `input` (`inputTokens` and `input_tokens` exclude them); recorded `result` frames in the background-tasks and claude-usage replay fixtures [env] |
| cursor | `turn-ended.usage.cacheReadTokens` | `turn-ended.usage.cacheWriteTokens` | already included in `inputTokens`, copied without addition; `@cursor/sdk` 1.1.0 and 1.2.0 `toTokenUsage` / `sumTokenUsage` [src]; October 27 and 28 native samples confirm nonzero reads [env], nonzero writes unverified with a real provider ([report](../../experiments/runtime-version-checks/2026-10-28.md#input-and-cache-accounting)) |
| pi | assistant `usage.cacheRead` | assistant `usage.cacheWrite` | both added into `input`; pi-ai 1.0.4 `Usage` [src], pi-aimock replay fixture [env] |
| pi-durable | model and tool ledger entries' `cacheRead` | their `cacheWrite` | both added into `input`, less the totals at attachment; Pi Durable `UsageState` uses pi-ai `Usage` [src] |
| codex | `tokenUsage.total.cachedInputTokens` | `tokenUsage.total.cacheWriteInputTokens` | both already inside `inputTokens`; codex's own thread total, less the total re-reported on resume like `input` [src 4f39251a, env 0.154.0 / 0.160.0]; absent on a codex without the write field (below) |
| grok | `_meta.usage.cachedReadTokens` | `_meta.usage.cacheCreationTokens` | per-prompt ledger, summed per session like its input; live 1.0.25 answer: 1280 / 0 [env] |
| qwen | `result.usage.cache_read_input_tokens` | `result.usage.cache_creation_input_tokens` | copied without addition (native `input_tokens` already includes cache reads); a cumulative native total, so resumed sessions report no usage ([qwen](../runtimes/qwen.md)) [src] |
| qoder | `result.usage.cache_read_input_tokens` | `result.usage.cache_creation_input_tokens` | both added into `input`; per-query reports summed since open; the local probe reported zero cache counts ([qoder](../runtimes/qoder.md#usage-and-failures)) [env] |
| dsh | durable `usage.cacheReadTokens` | durable `usage.cacheWriteTokens` | both added into `input`: native `inputTokens` excludes them (60 plus 40 cached of a provider 100 [env]); `cacheWriteTokens` not yet seen on a wire |
| factory | `agent_turn_completed.tokenUsage.cacheReadTokens` | `tokenUsage.cacheCreationTokens` | both added into `input` (droid reports them beside `inputTokens`); per-turn counts summed since open ([factory](../runtimes/factory.md#usage-and-context)) |
| antigravity | `cachedReadTokens` | observed `cachedWriteTokens: 0` | each prompt contributes `totalTokens - outputTokens` input; nonzero writes are unverified ([native controls](../../experiments/antigravity-prompt-usage/README.md)) |
| opencode v2 from 2.0.22 | `cachedReadTokens` | `cachedWriteTokens` | each is added to native input; root prompt usage sums the turn's model calls |
| kimi (KAP) | `input_cache_read` on `turn.updated` `step.usage` / `turn.ended` `turn.usage` | `input_cache_creation` on `step.usage` / `turn.usage` | both added into `input` alongside `input_other`, accumulated per `agent_id` after subtracting step sums from `turn.usage` (`reasoning` remains absent) [src] |
| bottega | `step` `usage.cacheRead` | `step` `usage.cacheWrite` | both added into `input` alongside `usage.input`, summed per step since open ([bottega](../runtimes/bottega.md)) [src] |
| muse | root `session/tokenUsage` `usage.cacheReadTokens` (fallback `usage.cachedTokens`) | `usage.cacheWriteTokens` | copied without addition (`promptTokens` is `input`), summed across root `session/tokenUsage` frames since open ([muse](../runtimes/muse.md)) [src] |
| kimi (ACP fallback), opencode v1 and v2 before 2.0.22, codebuddy | absent | absent | no token totals reported, `usage().total` stays null |
| devin | absent | absent | no usage ledger mapped; live authenticated turns are unverified ([devin](../runtimes/devin.md#verification-and-open-gaps)) |

Codex fills `cachedInputTokens` and `cacheWriteInputTokens` from the
Responses API's `input_tokens_details.cached_tokens` and
`cache_write_tokens`, both parts of `input_tokens` (codex-api
`sse/responses.rs` at 4f39251a; its test: input 100 = cache read 40 + cache
write 60) [src]. A codex built before the write field (openai/codex#33454)
reports `cacheRead` only.

Grok's `cacheCreationTokens` was 0 in the one recorded ledger that carried
it, so whether grok's `inputTokens` includes a nonzero cache write is
unverified.

`UsageReport.cacheWriteByTtl` (`{ "5m"?: number; "1h"?: number }`) carries this
report's native TTL-split cache creation counts (not cumulative across turns),
present only when the runtime explicitly reports a TTL tier:

- **claude:** read from the latest non-synthetic root `assistant` frame's
  `message.usage.cache_creation` (`ephemeral_5m_input_tokens` as `"5m"`,
  `ephemeral_1h_input_tokens` as `"1h"`), emitted on the turn's `result`
  `usage` event alongside `usage.context`. Subagent frames and turns without a
  root model call (or after `compact_boundary` with no subsequent call) omit it.
- **pi (SDK and RPC):** when an assistant `message_end` carries numeric
  `usage.cacheWrite1h`, sets `{ "1h": usage.cacheWrite1h }` on that `usage`
  event. `"5m"` is never derived from `cacheWrite - cacheWrite1h`.
- **other runtimes:** absent (no verified native TTL split; Qoder's local
  fixtures carry only zero placeholders and stay unmapped until verified with
  real nonzero reports).
