# Chat UI

OAR is application-agnostic, but chat-shaped clients (a transcript, a
composer, a status line) are the first consumer family with needs common
enough to deserve a projection of their own.

**The position: session state is the API; the UI is a stateless view over a
projection of it.** The projection belongs to OAR, not to each client.

## Why state, not message parts

The frontend chat ecosystem offers two integration shapes:

- **Message-part protocols** (the AI SDK's UI message stream and libraries
  built on it) flatten the world into user and assistant messages made of
  text, reasoning and tool parts. Attribution, input delivery, lifecycle and
  runtime requests survive only as extension payloads.
- **State protocols** (assistant-ui's `AssistantTransport`, or the transport-free
  `ExternalStoreRuntime`) stream a state snapshot to the client and take
  commands back; a pure converter renders it, and the UI owns nothing.

The second shape is OAR's own architecture read from the other side: records
are facts, views are folds, the consumer holds no truth of its own. It is also
the only shape in which OAR's reasons to exist stay visible: `agentPath`
attribution, delivery outcomes (steered, queued, rejected), runtime requests,
compaction and retry, resume across restarts. A snapshot is strictly more
expressive than a message stream, so a lossier message-part face can be
derived from it later if reach ever outranks fidelity.

## The surface

`@botiverse/oar/observe` ships the projection; it uses no Node API and no UI
framework:

- `SessionView`: `messages` (inputs, turn segments and outside-turn activity, each content segment holding per
  lane sections and parts), `pendingInputs` (steered or queued inputs the
  runtime has not taken yet; a withdrawn one leaves it), `openTurn`, `status`, `model`, `effort`, `serviceTier`,
  `tools`, `context`, `usage`, `usageByAgent`, `usageBySession`, `usageTotal`,
  `sessionGraph`, `rootSessionId`, `pendingRequests`, `exited`, and the
  underlying `conversation` fold. `usage` is the deduplicated total over the
  observed session graph; `usageByAgent` is the root session's own per-agent
  split, `usageBySession` keeps every observed session's totals, and
  `usageTotal` is the runtime's own total when it reported one beyond its
  agents'. `sessionGraph` and `rootSessionId` are the lineage checkpoint that
  keeps cross-session attribution across replay and resume.
- `initialSessionView(session.id)` creates the initial view with the known root. Pass the root when replaying cross-session slices; without it the initial root is provisional.
  `reduceSessionView(view, record, streamId?)` folds one raw record. Pass an
  ordered array from the same stream as the second argument when the host
  only needs the next checkpoint.

The framework binding (a React hook, an assistant-ui runtime) is the
application's, and is small: rowrow folds its timeline with
`reduceSessionView` and renders from the view. Everything above the binding
stays pure, replayable from a recorded log, and testable without a DOM.

## Publishing a checkpoint

`reduceSessionView(view, records, streamId)` has the same result as folding
the records one at a time in array order. It keeps the starting view intact
and can reuse its private copies until the batch returns. An empty batch
returns the original view. An overlapping sequence number still counts as
a duplicate, including at the end of a batch where it clears
`conversation.updates`. That field always describes the last record only.
Fold individually when consuming each record's updates.

Keep the whole view between batches. Change the stream ID at resume, and
start a new batch there. A batch uses the checkpoint's root and any later
root corrections. It does no lookahead or sorting. The host controls when
to flush. The [Pi Durable demo](../../apps/pi-durable/transcript.ts) groups
text and reasoning until the next paint, bounds the number of queued records
and flushes controls immediately. Session subscriptions remain synchronous.

## Mapping: events to the view

| Stream fact | View effect |
|---|---|
| `prompt` request | its `ConversationInput` enters `messages`, and its turn opens below it. With `carries`, known original inputs enter together with their original content and origin; the aggregate body is not repeated when all originals are known |
| `steer` / `queue` request | on a stream that has echoed an input id before (codex, claude): the input waits in `pendingInputs` until its echo. On one that never has (pi, cursor and the ACP runtimes): it enters `messages` at the request and seals the open segment |
| `prompt` / `steer` / `queue` response | updates the input in place, with attempts and delivery state (folded by `reduceConversation`). A rejected input enters `messages` there if it was waiting; a retry of it that must wait for its echo takes it back out |
| `withdraw` request / response | an attempt on the input it names. Accepted: the input is `withdrawn` and leaves `pendingInputs`, and `messages` too where the stream placed it at its request; the segment that request sealed stays sealed. Refused `not_queued`: nothing moves. Queued again, the input enters by the rows above |
| `text_delta`, `reasoning` | named text and readable reasoning rejoin their existing part of the same kind, lane and `messageId` anywhere in the current turn segment; sections retain first-appearance order. Text parts also keep any native `phase` (`text_delta.phase`), updating it in place when a later event for the same `messageId` supplies one (such as Codex's zero-text completion phase attribution). An input seal prevents joining across segments. Content without `messageId` keeps stream order, separates distinct text phases, and can still fragment across interleaved lanes; `redacted` and `empty` reasoning remain separate lifecycle-only parts ([grouping contract](../spec/conversation.md#session-view-message-grouping)) |
| `tool_call_started` / `input_delta` / `input` / `progress` / `ended` | one tool part per lane and call id, settled where its start landed even after the turn ended; an end without a start still renders. Input or an end that arrives before its start leaves a placeholder (`tool: "?"`) that the start names in place, keeping what it gathered (DSH streams a call's arguments before its durable `tool/call`), so a call never renders twice; a complete start input replaces the fragments. `tool_call_input_delta` appends raw text to `input` and sets `inputPartial: true`; no partial JSON parsing. `tool_call_input` replaces the whole input and removes the flag, leaving its result state alone. An interrupted call may retain partial input. The end copies `content`, `fileChanges` and `exitCode` as the runtime reported them (absent when it reported none, never derived from `result` or output; a non-zero code leaves `result` alone). `startedAt` / `endedAt` are the `receivedAt` of the start and end records (epoch ms): when OAR observed them, not a time the runtime reported, and only those it saw (a running call has no `endedAt`; an end without a start has no `startedAt`), as `tasksOf` does |
| `turn_ended` of the root agent in the root session | seals the turn segment and stamps its outcome and `forkAnchor` (the turn's `SessionOptions.fork.through`); unresolved root tools in this turn become `ended`. A child agent's or session's end is a notice and never closes the root turn |
| `compaction_started` / `ended`, `retry` | notice parts in the current turn or outside-turn activity (carrying reported `tokensBefore`, `tokensAfter` and failure `reason` on `compaction_ended`) |
| `app_request` / `app_answered` / `app_request_cancelled` | a `pendingRequests` entry and an actionable part carrying the native body, then settled: answered, or `cancelled` when the runtime withdrew it; the exit empties `pendingRequests`. `appRequestKind(type, body)` tells an approval, a question and a call the adapter serves itself apart (`unknown` otherwise); `appRequestText(type, body)` gives the words of the ask. With `SessionOptions.userQuestions: "host"` a question stays pending: draw it from `userQuestionOf(type, body)` and settle it with `session.answerQuestion(requestId, answer)`, offered only where that member exists. With `SessionOptions.approvals: "host"` an approval stays pending: draw it from `approvalOf(type, body)` and settle it with `session.answerApproval(requestId, decision)`, offered only where that member exists (`"decline"` denies permission-gated actions without saving a grant and omits `answerApproval`) |
| `control_rejected` | a rejected prompt removes its empty turn; a rejected steer, queue or abort adds a notice, as does a refused withdraw of an input the view never held |
| root `exited` | `exited` set and a notice; the record fold closes the running turn as `aborted` after its accepted abort or dispose request, otherwise `failed: runtime_exited`. Flat events alone lack stop acceptance, so do not assign a turn outcome. Both paths mark unresolved root tools, including outside-turn activity, `ended`. Child exits are lane notices only |
| `user_message` | folds into the input's observations, never a second bubble. The first echo of a waiting steer or queue moves it from `pendingInputs` into `messages` there and seals the open segment: the input sits where the runtime took it, so replies to earlier input come before it. An unechoed input stays pending; neither a turn end nor text matching places it |
| `usage`, `model`, `effort`, `service_tier`, `tools` | the matching view fields |

When a root turn ends, its tools still marked `running` become `ended`,
including tools in earlier segments split by a mid-turn input. This means
their result is unknown: no result `content`, success/failure judgment, or
tool `endedAt` is inferred. Streamed output stays visible. A later native
`tool_call_ended` supplies the actual result and observation time in place;
late progress updates output without reopening the call. Child-agent tools,
child-session tools and background task state are unchanged.

## Mapping: the view to assistant-ui

For an application that renders with assistant-ui:

| View field | assistant-ui surface |
|---|---|
| input text, attempts, observations | user message text, plus metadata for a delivery badge |
| `pendingInputs` | outside the thread: a tray above the composer until the runtime takes the input. Where `session.withdraw` exists, a queued entry can offer withdraw, edit and send now (see Commands), and a withdrawn one leaves the tray. An entry the adapter already sent but the runtime has not echoed yet answers `not_queued`. On a stream that never echoes (pi, cursor, ACP runtimes) a queued input sits in `messages` instead, and the same commands can hang off that bubble while its latest attempt is a queue |
| text, reasoning | standard parts |
| tool part | tool call part (`argsText` from `input`, `result` from `content` once ended or the streamed `output` while running, `isError` when `result === "failed"`); image parts render as images |
| sub-agent section | a custom part and renderer: the projection's largest value, since every client otherwise rebuilds it |
| turn outcome | message status (`complete`, `incomplete`, error) |
| notices, `pendingRequests` | custom parts in flow, the latter actionable |
| `status` (plus a client-side stall check) | `isRunning` and the app's own chrome |
| `model`, `usage`, `context` | thread-level data outside the message list |

Edit and regenerate of sent messages stay dark: OAR cannot rewrite an
existing stream's history. Branching from a prior turn (`branch`) can open
a new session through `SessionOptions.fork` where the runtime supplies a
`forkAnchor` on `ViewTurn` (and `ExternalStoreRuntime` enables each callback
only when it exists). Input not yet sent is different: a queued input still
held by OAR can be withdrawn, edited or sent now (Commands).

## Commands

| UI action | Session call | Note |
|---|---|---|
| send | `deliver` | prompts when idle, steers or queues when running; where it landed is in the result and the stream, never assumed |
| steer now | `steer` | the control exists only when `session.steer` does (a qwen, codebuddy, kimi ACP, or unadvertised opencode v2 session has none); the UI reads the member, never a runtime name |
| withdraw a queued input | `withdraw(inputId)` | the control exists only when `session.withdraw` does (persistent codex threads lack it, whose queue is the runtime's own; ephemeral codex sessions hold their queue in OAR and expose it). `accepted`: the input is the caller's again; `not_queued`: none is waiting (it already went to the runtime, or was withdrawn before) |
| edit a queued input | `withdraw`, then `queue` with the same `inputId` | only after an accepted withdraw; the input waits again from its new request |
| send a queued input now | `withdraw`, then `deliver` with the same `inputId` and `{ when: "interrupt", maxWaitMs }` | only after an accepted withdraw; prompts when idle or steers when available. Without steer, takes all held inputs back, interrupts at a bounded root-tool boundary and sends one merged prompt. Retain every id in `undeliveredInputIds` returned on failure; choosing to interrupt is host policy |
| cancel | `abort` | acceptance says the stop was taken over; the outcome arrives at `turn_ended` or process exit |
| answer an agent question | `answerQuestion(requestId, answer)` | with `SessionOptions.userQuestions: "host"`, present only when the runtime supports it (Claude `>= 2.1.274`, Codex `>= 0.107.0`, Muse Code); `appRequestKind(type, body)` separates questions from approvals |
| answer a runtime approval | `answerApproval(requestId, decision)` | with `SessionOptions.approvals: "host"`, present only when the runtime supports it ([matrix](../spec/runtime-matrix.md#host-approvals)); `approvalOf(type, body)` reads the prompt and native options |
| change model or effort between turns | `configure({ model?, effort? })` | while idle between turns, present only where verified ([contract](../spec/configure.md)) |
| compact the conversation now | `compact({ timeoutMs?, signal? })` | present only when `session.compact` does, and only where the runtime's declaration admits it ([contract](../spec/manual-compaction.md)); a busy session is refused. The outcome is the native settlement (`completed`, `failed`, `aborted`, `rejected`, or `unconfirmed` after a caller wait limit), never inferred from an ordinary reply; accepted dispatch is not completion. Compaction boundaries also appear as `compaction_started`/`compaction_ended` notices in the transcript |
| stop one background task | `stopTask(taskId)` | present only when `session.stopTask` does; the task id comes from the task events or `tasksOf` projection. Accepted is only the native acknowledgement: the `task_ended` event is the fact that the task stopped, and peers or the parent turn are not aborted |
| dispose | `dispose` | lifecycle, not a chat command |

## What this position refuses

- **No synthesized boundaries.** A turn opens on its prompt request or on the
  verified native `turn_active`, the rule `reduceStatus` follows. Bare content
  becomes an explicit `ViewActivity` (`kind: "activity"`, `id`, `sections`),
  with no outcome or `openTurn`. Sliced logs need their start or a checkpoint
  to recover the running turn. A tool update can amend an earlier entry. Sub-agent sections come from observed lanes
  and message IDs, never an invented start event. A steer enters the transcript
  at the runtime's own echo, never at a position guessed from a turn end;
  whether a stream echoes is read off the stream, never off a runtime name.
- **No transport mandate.** View and commands are host-agnostic; in-process,
  IPC and HTTP are the application's choice.
- **No framework in the core.** Reducers are pure; bindings are leaves.
- **No UI-shaped persistence.** The view re-derives from records; stored
  `ViewMessage`s are a cache, never the store of truth.

## Open questions

1. **Long-lived streams over HTTP.** `AssistantTransport` assumes a command
   opens a run whose stream then closes, while OAR sessions stream
   continuously (queued input runs later, runtimes start turns on their own).
   In-process and IPC clients are unaffected; an HTTP shape waits on
   `oar serve` ([roadmap](roadmap.md) item 5).
2. **Display under weak attribution.** With the `opaque` or `none` tier the
   view shows one lane. That is correct by construction; richness degrades
   with the tier instead of being uniform.

## Evidence

The position was gated on a consumer whose renderer holds only display code;
rowrow now builds its timeline from `reduceSessionView`. Application-level
concepts layered on the same fold (rowrow's run boundaries, for example) stay
the application's: the projection makes room for them without owning them.
