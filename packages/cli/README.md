# @botiverse/oar-cli

Command-line interface for `@botiverse/oar`. It installs the `oar` executable without adding CLI dependencies to applications that only use the library.

```bash
npx @botiverse/oar-cli --help
oar installation
oar install codex --plan
oar account login claude
oar account status
oar account usage claude
oar models claude
oar upgrade --check
oar run claude "What does this repo do?"
```

## Commands

The registered runtimes are OAR's `defaultRuntimes`, `cursor` (using the
optional `@cursor/sdk` 1.5.3 peer dependency when installed separately by the
user, e.g. `npm install @cursor/sdk@1.5.3`, in process or in a Node child per
session and call with `OAR_CURSOR_EXECUTION=subprocess`; when `@cursor/sdk` is
not installed, discovery reports `unsupported` with `dependency_missing`), and
the community runtimes (Mister Morph, Dim, Bub, MiniMax Code, fx, Mistral Vibe, oi and Oh My Pi) from `@botiverse/oar/community`
(`src/runtimes.ts`). Note that `@cursor/sdk` is proprietary (`Anysphere Inc.`,
subject to Cursor's Terms of Service) and is not installed automatically with
`@botiverse/oar-cli`.
Commands that take an optional `[runtime]` cover every registered runtime
when it is omitted (or `all`). A runtime whose probe or
read fails (a timeout, a network error) reports its `error` in place of a
result, the others still report, and the exit code is 1.

- `oar installation [runtime]`: which runtimes are installed here, one line
  each with the version and the command that runs, with no account or usage
  I/O. `--json` prints the full snapshots, where `shadowed` lists the other
  copies of the command on PATH after the one found, which never run.
- `oar orient [runtime]`: one bounded read of every selected runtime through
  `orient()`: installation, auth, usage and models, with `--depth
  local|account|models` (default `local`, no account I/O or network),
  `--include customization` for native inventory counts (starts native
  inventories that can reach the network even at `local` depth), `--timeout
  <ms>` for the overall wall-clock bound, and `--json` for the full
  `Orientation` snapshot. Any failed or timed-out probe exits 1.
- `oar install <runtime>`: install the runtime with its vendor's official
  installer, non-interactively, when no usable installation is found; the
  result is judged by the installation probe afterwards, not the installer's
  exit code. `--plan` only prints the steps it would run and changes nothing
  (for multi-stage plans, `would run (<N> stages):` with numbered stage
  labels, prerequisite reasons, and commands);
  `--line <line>` picks a release line where a runtime ships several
  (opencode: `v1`, `v2`); `--json` prints the report as JSON; `--timeout <ms>`
  bounds the installer. During an install (unless `--plan` or `--json` is
  passed), live progress renders on `stderr`: an in-place progress bar on a
  TTY, or `[stage/total]` stage-start and 25% milestone lines on a non-TTY.
  Whenever an unsupported plan carries `steps` and `source`
  (`requires_privileges`, `missing_tool`, or `location_unknown`), it prints
  `run it yourself:` with the documented fallback steps and source URL. The
  exit code is 1 when the install failed or was refused. See
  [installation](https://github.com/botiverse/oar/blob/main/docs/spec/install.md).
- `oar models [runtime]`: models each available installation can run right
  now (login state, plan, and configured providers included). The first
  column after the runtime is the `id` to pass to `oar run --model`,
  `(default)` marks the model a session runs when none is set, `*` the
  default effort level and service tier, and `(disabled: reason)` a model the
  runtime lists but will not run as is. `--cwd <dir>`
  lists for the directory a session would run in (project configuration
  there can change the list; it starts the runtime there, so only use a
  directory you trust); `--json` prints the `ListModelsResult` per runtime,
  `--timeout <ms>` bounds each query.
- `oar run <runtime> <prompt>`: run one turn in a fresh (or `--resume`d)
  session and show its progress; [below](#oar-run-the-run-and-verify-entrypoint).
- `oar upgrade [runtime]`: upgrade each available installation with the
  runtime's own updater, one at a time; `--check` only reports the version
  the updater would install, `--json` prints the reports, `--timeout <ms>`
  bounds each runtime's check and its updater run. The exit code is 1 when
  an upgrade failed or left the version unchanged, or when a runtime could
  not be probed. See [runtime updates](https://github.com/botiverse/oar/blob/main/docs/spec/update.md).
- `oar account login <runtime>`: log the named runtime in through its own
  login. It prints the sign-in URL or device code and reads a pasted code
  from stdin, without echoing it, when the runtime asks for one; Ctrl-C
  cancels. `--json` prints events, prompts and the result as JSON lines,
  `--timeout <ms>` bounds the login. The exit code is 0 when logged in, 130
  when cancelled, 1 otherwise. See [runtime login](https://github.com/botiverse/oar/blob/main/docs/spec/login.md).
- `oar account logout <runtime>`: log a runtime out through its own logout. It
  prints `logged out` when the runtime's status then reads logged out (or,
  when the status cannot tell, the runtime reported success); an API key in the environment that the status still reads is
  `still_logged_in`. `--json` prints the result as JSON, `--timeout <ms>`
  bounds the logout. The exit code is 0 when logged out, 1 otherwise.
- `oar account status [runtime]`: whether each runtime (or the named one) is
  logged in, and as whom; changes nothing. `--json` prints the reports,
  `--timeout <ms>` bounds each query.
- `oar account usage [runtime]`: account usage for each available
  installation: who is signed in, the plan, each usage window's share used
  and its reset, and limit resets where the runtime reports them. `--json`
  prints the `AccountUsageSnapshot` per runtime.
- `oar mcp`: serve subagents over MCP on stdio, so an agent (claude, codex,
  any MCP client) can delegate tasks to other runtimes: `run` waits for a
  subagent's turn, `spawn` / `send` / `wait` work in parallel, and
  `runtimes`, `list`, `interrupt` and `close` complete the tool set. Flags:
  `--runtimes <ids>` (comma-separated; all by default), `--max-running <n>`
  (default 4), `--max-depth <n>` (default 1: subagents do not spawn),
  `--cwd <dir>` (for subagents that name none), `--log-dir <dir>` (each
  subagent's records as an oar-voyage log). `run`, `wait` and `list` return
  structured objects with output schemas, plus the same JSON as text
  ([shapes](https://github.com/botiverse/oar/blob/main/docs/spec/subagents.md#oar-mcp)).
  Subagents run with full permissions. A codex agent starts MCP servers with
  a reduced environment, so give its `oar` entry
  `env_vars = ["OAR_SUBAGENT_DEPTH"]` for the nesting limit to hold. See
  [subagents](https://github.com/botiverse/oar/blob/main/docs/spec/subagents.md).
- `oar inventory <kind> [runtime]`: native skills, commands, MCP servers or tools, see
  [below](#native-inventories).
- `oar dictation <runtime> [wav] [--source <id>] [--location <host-local|cloud|unknown>]`:
  standalone speech recognition without starting a turn, for runtimes that
  expose `runtime.dictation` (DSH, supported from `0.3.0-rc.2`). Without `[wav]`, it lists
  native speech sources in the current working directory as `DictationCatalog`
  JSON; with `[wav]`, it requires `--source` and `--location`, validates a
  regular 16 kHz mono PCM16 WAV file within the catalog's `maxAudioBytes`,
  and prints the `DictationResult` JSON. The exit code is 1 unless
  `kind === "ok"`.

## `oar run`: the run-and-verify entrypoint

By default `run` prints one opening line naming the session (the id
`--resume` takes; `[resumed <id> …]` on a resumed run) and the model, service
tier and effort the runtime reported while opening, when it did (the
`model()` / `serviceTier()` / `effort()` folds, never the flags echoed).
Then it prints readable progress from the session's `events()`: assistant text verbatim (coalesced into blocks
via `coalesceText`), and other facts as bracketed meta lines
(`[compacting: threshold]`, `[compacted]` or `[compaction failed] reason`,
`[retry 2/3] reason`, `[waiting for app: type]`, `[task shell started]`).
Turn starts and `turn_active`, usage, model, service tier, effort and tools reports,
`session_linked`, `mcp_server_startup`, `goal_changed`, native user message
echoes, queued, withdrawn, handled and dropped inputs, `ambient: true`
`task_started` and `task_ended`, task updates, tool input and progress deltas
and oar's own answers to app requests print nothing (the full mapping is
`src/progress.ts`):

```
[session 01a0e982-… · model gpt-6-luna · effort low]
[thinking] The user wants...
[Running command] cat package.json
[Ran command] (0.4s)
The repo is a pnpm workspace...
[turn completed]
```

The exit code is 0 when the turn completed or the runtime handled the prompt
natively without a model turn (a Pi extension command), and 1 otherwise,
except that the first Ctrl-C (`SIGINT`) interrupts
the turn and exits 130 (`SIGTERM` mirrors it and exits 143); a second signal disposes the session at once. The
process ends at most a second after the session is disposed, even when a
runtime left a handle behind (`@cursor/sdk` 1.0.35 to 1.0.37 kept a 24 hour
timer for each shell call they moved to the background; `src/exit.ts`).

Flags:

- `--model <model>`: runtime-native model identifier.
- `--effort <level>`: runtime-native reasoning-effort level, one of the
  model's levels in `oar models` (`SessionOptions.effort`). A runtime that
  would run another level, or has none, refuses the open, and `run` exits 1
  with the runtime's word (`claude applies effort medium … although bogus
  was requested`).
- `--service-tier <tier>`: native service-tier ID from `oar models`, or
  `default` to explicitly clear a tier. Applied and checked at open, including
  resume. Codex uses `priority` (not the `fast` alias) or `flex`; Claude and
  Cursor list `fast` on supporting models (`default` clears it). Other runtimes
  refuse the option.
- `--resume <sessionId>`: resume the runtime-native session a previous run
  printed, with a fresh stream (`SessionOptions.resume`); pair it with a
  different `--model` / `--effort` to switch between turns.
- `--mcp-config <path>` reads an OAR server array or an object such as
  `{"mcpServers":[{"name":"docs","type":"http","url":"https://example.org/mcp"}]}`.
  Stdio entries accept `name`, `command`, `args`, and `env`. HTTP entries accept
  `name`, `type`, `url`, `headers`, and `origin`. The CLI rejects other fields,
  including `enabled`. Omit disabled servers. Supply the file again on resume.
- `--system-prompt <text>` replaces the system prompt. `--append-system-prompt <text>`
  adds instructions. You can combine them. Each also accepts a UTF-8 file through
  `--system-prompt-file <path>` or `--append-system-prompt-file <path>`.
  Use either text or a file for each prompt. The `capabilities` field in
  `oar installation <runtime> --json` lists supported MCP transports and
  session options that the runtime refuses, when declared.
- `--image <file...>`: send image files with the prompt (png, jpeg, gif,
  webp) as the runtime's own image input (`InputOptions.images`); a runtime
  without image input rejects the prompt.
- `--json`: print the session records (`RawEvent`s) as JSON lines instead
  of progress (frames with their verbatim `native` payload and oar's
  `events`, plus the request/response records of the run), and a final
  `{"outcome": ...}` line (`{"disposition": ...}` for a natively handled
  prompt).
- `--record <file>`: also write the run as an `oar-voyage/3` JSONL log (in
  both output modes; the log always carries every record).

A run without a record is an anecdote. When a run is meant to be evidence
(verifying a doc claim, reproducing a bug, checking a runtime's live
behavior), pass `--record` so the claim points at a log anyone can read:

1. **Run live, don't infer.** A claim about runtime behavior is verified by
   running it, not by reading code or remembering last time.
2. **Record the evidence.** Keep the voyage log and cite it in the
   conclusion, so "it works" is checkable later.
3. **Triage what you see.** If reality differs from the docs, decide which
   moved: the runtime changed, so fix the doc; or oar regressed, so file the
   bug and pin it with a test (`docs/development.md` has the test layers).
4. **Report honest outcomes.** A turn that failed or aborted is a finding,
   not something to retry until it looks clean: the exit code and the
   runtime's own `turn_ended` event in the log say what happened.

## The `oar-voyage/3` format

`--record` writes one JSON object per line, discriminated by `kind`. The
format is defined and owned by `@botiverse/oar`, which exports the `openVoyage`
recorder and its `VoyageHeader` and `VoyageRecorder` types; other tools (such as the
[oar-coxswain](https://github.com/botiverse/oar-coxswain) cockpit) may write
or read it as consumers.

- Line 1 is always the header:
  `{"kind":"header","format":"oar-voyage/3","runtime","model?","effort?","serviceTier?","cwd","sessionId","startedAt","recorder"}`
  (`model`, `effort` and `serviceTier` are omitted when none was requested; `recorder`
  names the writer, e.g. `oar-cli/<version>`).
- `{"kind":"record","record":{...}}`: one `RawEvent` verbatim, no
  filtering or re-timestamping. Human inputs are already in the stream as
  `request` records, so there is no separate submission line; the `seq` on
  each record is the order.
- `{"kind":"end","at","reason"}`: always the last line; a log without it
  is a truncated capture.

All timestamps are Unix epoch milliseconds on the same clock as each
record's `receivedAt`. Lines are written synchronously in arrival order, so
a crashed run still leaves a readable prefix.

## Native inventories

```sh
oar inventory skills codex --cwd /path/to/project
oar inventory commands pi --cwd /path/to/project
oar inventory mcps claude --cwd /path/to/project --timeout 15000
oar inventory tools pi
```

`oar inventory <kind> [runtime]` prints JSON; `kind` is `skills`, `commands`, `mcps` or `tools`. `--cwd` defaults to the current working directory;
`--timeout <ms>` bounds each runtime. These are independent discovery
queries: no existing agent is inspected and no model prompt is sent, though
native startup can load extensions and connect configured MCP servers. Check
`kind`, `view` and `partial` before displaying results: `mcp-only` excludes
built-in tools, unsupported queries are not empty lists, and a pending or
failed MCP connection can produce a partial catalog. See the
[inventory contract](https://github.com/botiverse/oar/blob/main/docs/spec/inventory.md).
