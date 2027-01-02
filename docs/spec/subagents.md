# Subagents

`@botiverse/oar/agents` lets a host start child sessions on any runtime that
takes `SessionOptions.env`, follow them, and feed their results back into a
parent. `oar mcp` serves the same library to any agent that speaks MCP. The
[TypeScript contract](../../packages/oar/src/agents/types.ts) is normative.

A child carries its depth in `env`. Its runtime and execution mode must accept
this option, and the runtime must be present in the selected registry.
Check the runtime's refusals and the MCP `runtimes` result's `spawnable` flag.
[Spawn admission](../../packages/oar/src/agents/crew.ts).

## Child session options

`SpawnOptions.sessionOptions` carries the rest of `SessionOptions` for the
child: `appendSystemPrompt`, `mcpServers`, `disallowedTools`,
`userConfiguration`, `outputSchema`, `approvals`, and any other option the
runtime accepts. `SpawnOptions` keeps the fields it already names: its `cwd`,
`model`, `effort`, `serviceTier` and `resume` win over a value given in
`sessionOptions`; `env` is merged from the crew's `env`, the spawn's `env`,
and the subagent depth. A refused forwarded option is a spawn refusal
(`open_failed`) with the runtime's reason, before any turn starts.

## Model

Both vendors with native subagents converge on the same shape, and this
library follows it (evidence: claude 2.1.284 `Agent` / `SendMessage`, codex
0.158.0 `spawn_agent` / `followup_task` / `wait_agent`, probed 2026-10-01):

- **Spawn returns at once.** `spawn` opens a session, sends the task, and
  returns the subagent; the work continues in its own process.
- **Only the result reaches the parent.** Every turn the child's root agent
  ends becomes a `SubagentReport`: the turn's outcome, the root text said in
  that turn, the runtime-native `sessionId` (pass it as `resume` to continue
  later) and the log path. The transcript stays in the child's records.
- **A turn is a turn, whatever began it.** The task, a follow-up, a queued
  input and a turn the runtime starts by itself (claude does after a
  background task ends) each produce one report, numbered by `turn`.
- **Follow-ups.** `send(message, "followup")` starts a turn when the child
  is idle and steers its running turn otherwise (queueing when it cannot
  steer); `steer` and `queue` are the session controls of the same names,
  and `steer` is rejected `unsupported` when the child's session has no
  `steer`.

## Reading results

Reports go to an unread list. `wait({ ids?, timeoutMs?, signal? })` takes
the unread reports, waiting up to `timeoutMs` (default 30 s) when there are
none; an empty answer means none ended in time. `next(id)` takes one
subagent's next report however long it takes; while it waits, waits that name
no ids leave that subagent's reports alone, so a caller collecting everything
cannot take a report someone else is waiting for. A `next` or `wait` stopped by
its signal takes nothing. `unread()` looks without taking.
`Subagent.nextReport()` observes the next report without taking it, and is
null when the subagent closes first.

Where reports go next is the application's decision, so the library gives
it a hook: `onReport(handler)` hands every report to the handlers instead of
the unread list (a `next(id)` still gets its own report first; a report every
handler throws on stays unread). The handler can post into the application's
own inbox, or wake a parent session the way claude's harness does for its
background tasks:

```ts
crew.onReport((report) => {
  void parent.deliver(formatReport(report), { origin: reportOrigin(report) });
});
```

`Session.deliver` prompts an idle parent, so it wakes with a turn of its own,
and steers or queues into a running one ([conversation](conversation.md#delivering-input-from-the-host)).
`formatReport` is one header line (id, runtime, turn, outcome, session) and
the report's text; `reportOrigin` marks the input as a notification from that
subagent.

A host that forwards or displays reports, such as a server relaying them
from another machine, imports `formatReport`, `parseReport`, `reportOrigin`
and their types from `@botiverse/oar/agents/report`, with no Node or adapter
imports. `@botiverse/oar/agents` loads every built-in runtime, because
`createSubagents` defaults to them.

`parseReport(text)` reads the format above, including reports recorded
before the parser was added, and returns `null` for text outside that
format. Its `ParsedReport` contains `id`, optional `name`, `runtime`,
`turn`, `outcome`, `sessionId` and `body`. `outcome` is `{ kind: "completed" }`,
`{ kind: "aborted" }` or `{ kind: "failed", reason: string }`; the failed
reason and body are preserved verbatim, including whitespace and newlines.
Failure classification, timestamp and log path are absent from the text,
so the parser does not invent them. `InputOrigin` remains `{ kind, source }`.

The existing format does not escape header fields. `x (y)` is read as id
`x`, name `y`; an id that itself ends with that parenthesized text is
ambiguous. A name equal to the id is omitted by the formatter. Runtime ids
contain no whitespace or comma, session ids no whitespace or `]`, and turns
are positive safe integers. The parser takes the first complete header and
splits its session suffix from the right, preserving semicolons and
parentheses in failed reasons. A reason containing the complete terminator
`; session <id>]` followed by a newline is indistinguishable from the start
of the body in this legacy format. Ordinary report bodies may freely quote
other reports. No format change is required for existing records.

## Tasks

The crew reports each subagent as a task, in the same shape runtimes report
their own background work (`task_started`, `task_updated`, `task_ended`; see
the [record stream](record-stream.md)): `onTask` delivers them live and
`tasks()` folds them. A host can therefore draw one panel for a runtime's
own background commands and subagents (`tasksOf` over a session's records)
and the subagents it started itself. Crew rows belong to the host, not to a
session, so their `sessionId` is empty; `childSessionId` names the
subagent's own session.

### Native single-task stop

`Session.stopTask?(taskId)` is an optional control for tasks owned by the
runtime. Pass the native `taskId` from its task event. It records a
`stop_task {taskId}` request and returns a `ControlOutcome`; accepted means
the native stop request was acknowledged. It does not manufacture
`task_ended`, abort the parent, clear its queue, or dispose the session.
Observe native task events for completion. A runtime without a verified
single-task control has no member.

Claude and Qoder send their native `control_request/stop_task`. The reply
is retained in the response; an unanswered request rejects after 30 seconds
without killing the runtime, and a late reply remains a raw frame. Claude
can acknowledge an unknown ID, so acceptance does not even prove that a
task existed. Native rejection remains `runtime_refused`.

Codex sends `turn/interrupt` for the observed current turn of a known
child thread, including descendants. The root and unrelated IDs are
rejected `unsupported`; a child with no observed active turn is rejected
`no_active_turn`. Interruption of a child turn is not a task-ending fact:
the same child can accept a later native `followup_task`. OAR preserves its
`turn/completed` frame under the child, without deriving `task_ended` from
it. Only native parent `subAgentActivity` reports (`started`, `completed`,
`interrupted`) and a subsequent child `turn/started` reopening an ended child
task change the task row.

Grok child `session/cancel` did not stop the child in the native control,
so Grok has no `stopTask`. Qwen reports native task lifecycle but no verified
host single-task control. DSH exposes `stopTask(taskId)` (`jobs.kill` and
`jobs.wait`) for this session's explicitly backgrounded shell jobs. Kimi KAP
(`>= 2.7.2-botiverse.1`) exposes `stopTask(taskId)` over WebSocket `task.stop`
(the ACP fallback has no `stopTask`). Muse Code exposes `stopTask(taskId)` over
MSP `subagent/stop`, sending `taskId` as `subagentId` (live multi-agent
behavior remains unverified; [Muse mapping](../runtimes/muse.md)). The model's `task_stop` tool is not such a host
control. [Native controls and limits](../../experiments/task-controls/README.md).

## Limits and policy

The library is mechanism; the host chooses the policy.

- **Depth.** A process's depth is `OAR_SUBAGENT_DEPTH` (0 when unset); its
  children run with depth + 1. `maxDepth` (default 1) refuses a spawn that
  would go deeper, with a reason telling the agent to do the task itself, so
  a child that runs `oar mcp` cannot fan out further by default. The guard
  needs the variable to reach that `oar mcp`: claude passes its environment
  to MCP servers, but codex starts them with an allowlisted one (`HOME`,
  `PATH` and a few more; checked on 0.158.0), so a codex child's `oar mcp`
  reads depth 0 unless its server entry lists
  `env_vars = ["OAR_SUBAGENT_DEPTH"]`.
- **Concurrency.** `maxRunning` (default 4) counts starting children and
  running turns. It gates a new spawn, a follow-up that starts an idle child,
  and queueing for an idle child. A follow-up delivered inside an existing
  turn uses its existing slot.
  [Crew](../../packages/oar/src/agents/crew.ts), [delivery](../../packages/oar/src/agents/subagent.ts).
- **Runtimes.** The `runtimes` option is where a spawn looks a runtime up
  by id (the built-in registry by default); `oar mcp --runtimes` limits it
  to the listed ids.
- **Permissions.** Children run with each adapter's defaults, which grant
  full access in their working directory (claude
  `--dangerously-skip-permissions`, codex `approvalPolicy: never` with
  `danger-full-access`, grok `--always-approve`). A parent that is itself
  restricted gains that access through a child, so whoever starts the host
  decides whether to offer subagents at all.
- **Evidence.** With `logDir`, each child's records, from its first, are
  written to `<logDir>/<name>-<sessionId>.jsonl` (the runtime id when the
  spawn has no name) as an `oar-voyage/3` log; characters other than letters, digits, `.`, `_` and `-` become `_`, so a
  chosen name never leaves the directory.

Refusals are typed (`unknown_runtime`, `not_installed`, `depth_limit`,
`running_limit`, `open_failed`, `rejected`, `closed`), never thrown. A turn
the runtime never ends still yields a report: failed with `runtime_exited`
when the process exits, aborted when `close` disposed it (claude's and
codex's adapters report no end for a disposed turn). `close` on the crew
also refuses new spawns, closes spawns still opening, and returns pending
waits.

## `oar mcp`

A stdio MCP server (newline-delimited JSON-RPC: `initialize`, `ping`,
`tools/list`, `tools/call`) over one crew, whose `runtimes`, `maxRunning`,
`maxDepth`, `cwd` and `logDir` its flags set
([CLI reference](../../packages/cli/README.md#commands)).

| Tool | Does |
| --- | --- |
| `runtimes` | Lists the offered runtimes and whether each is installed. |
| `run` | Spawns (or resumes, with `resume`) and waits for the first turn's report. |
| `spawn` | Spawns and returns at once. |
| `send` | Sends a follow-up, steer or queued message. |
| `wait` | Takes reports, waiting up to `timeoutMs` (at most 10 minutes). |
| `list`, `interrupt`, `close` | As named. |

`run`, `wait` and `list` advertise an MCP `outputSchema` and return
`structuredContent` alongside a text block containing the same object as
JSON. Programmatic callers can use the structured value directly:

- `run` returns the full `SubagentReport` (identity, turn, outcome, text,
  timestamp and optional name/log), or the spawn refusal. If the agent
  closes before reporting, it returns `SubagentInfo` instead. The schema
  covers all three. A failed turn is still a report; a spawn refusal has
  `isError: true`.
- `wait` returns `{ reports: SubagentReport[] }`, including an empty array
  when no reports arrive before the timeout.
- `list` returns `{ agents: SubagentInfo[], unread: { id, turn }[] }`.
  The unread list names the reports `wait` can take, without consuming
  them. This information is part of the structured object because some
  clients, including Codex's direct MCP calls, show only that object when
  present. The text block does not carry additional facts.

`wait({ ids })` returns when **any** selected report is available. To
collect one report from each agent, call `wait` separately for each id
in parallel (client API spelling varies):

```js
const results = await Promise.all(ids.map(id => tools.wait({ ids: [id] })));
const reports = results.flatMap(result => result.reports);
```

Check for empty results and repeat the corresponding wait if needed. Do
not run an unscoped `wait` concurrently: it can consume the same reports.
There is no wait-all mode. Unlike `next(id)` in the crew API, `wait`
does not reserve reports for an id.

An MCP server can only speak when called, so `list.unread` and the text note on other
tools name children with unread reports. The `run` and `wait` tools deliver
reports directly and omit that note. A call the client cancels
(`notifications/cancelled`) gets no answer and takes nothing, so a cancelled
`run` leaves its report for `wait`. When the client goes away (stdin ends) or
the server is stopped, pending calls are cancelled and every subagent is
closed. MCP 2025-11-25 Tasks would let a client
poll a call natively, but neither claude 2.1.284 nor codex 0.158.0 uses them
as a client (probed 2026-10-01: both make a plain blocking call even for a
tool that requires tasks). claude does move a main-conversation MCP call that
runs past two minutes to the background and delivers its result as a task
notification, so a long `run` from claude becomes one of its background tasks.
