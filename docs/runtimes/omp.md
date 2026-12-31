# Oh My Pi (omp)

**Community runtime**, maintained by [@AkaraChen](https://github.com/AkaraChen).
Maintenance is **best effort**: there is no commitment to follow omp
releases on any schedule, and a newer omp may change behavior this page
describes until someone re-runs the probe.

- **Verified omp version:** 19.8.4 (Linux x64), 2026-12-20; the behavior suite
  and background commands on 19.8.15 (macOS arm64), 2026-12-28; system prompt
  replacement, session names, additional directories and live configuration on
  19.8.15, 2026-12-30.
- **Minimum omp version:** 19.8.4. The installation probe refuses older
  releases (`version_unsupported`), because nothing here was checked on them.

Verified against the real `omp --mode rpc` with a scripted model provider (a
raw RPC probe, the shared behavior suite and library checks) and with a live
OpenCode Go key through `oar run`; not yet on Windows, or with other
providers and subscriptions.

It lives in `packages/oar/src/community/omp/` and is exported from
`@botiverse/oar/community`, not `defaultRuntimes`; a host adds it with
`createRuntimeRegistry([...defaultRuntimes.list(), createOmpRuntime()])`.
The `oar` CLI includes it. The scripted unit tests are in
`tests/community/omp/`; set `OAR_COMMUNITY_TESTS=1` to include them in a
local unit run.

Evidence baseline: omp 19.8.4 (the official binary) and native source
[`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi) at tag `v19.8.4`
(`8894f6f8`), read-only: `docs/rpc.md` and `packages/coding-agent/src/modes/rpc/`.
The probe and its results are in
[`experiments/omp-rpc/`](../../experiments/omp-rpc/README.md). Versions are
evidence baselines, not a support range.

## Native concepts and calling interfaces

omp is a coding agent forked from Pi (Bun and Rust), with a terminal UI,
one-shot runs (`omp -p`), an ACP server for editors (`omp acp`) and an RPC
mode for programs (`omp --mode rpc`). Its state lives in `~/.omp`: settings,
credentials, `agent/models.yml` (custom providers) and sessions under
`agent/sessions/<cwd>/`.

- A **model** is `provider/id` (`opencode-go/deepseek-v4.1-flash`). Built-in
  providers read their usual environment variable (`OPENCODE_API_KEY`,
  `ANTHROPIC_API_KEY`, ...) or a stored login; `models.yml` adds providers.
- A **thinking level** is one of `off`, `minimal`, `low`, `medium`, `high`,
  `xhigh`, `max`, `persistent`, limited to what the model lists.
- An **approval mode** is `always-ask`, `always-ask-cached`, `write` or
  `yolo` (the default); `--approval-mode` holds for one process. Tool
  policies and restricted folders in the user's config can still ask.
- omp reads `AGENTS.md` and other context files, rules, skills, extensions
  and MCP servers from the user's and the project's configuration.

`omp --mode rpc` is a newline-delimited JSON protocol over stdio, not
JSON-RPC 2.0: commands carry an `id` and are answered by a `response` with
the same id; events (Pi's session events, plus omp's own) arrive in between.
omp's docs place it as the interface for programs, and ACP for editors. OAR
uses RPC: it reports a prompt's end (`prompt_result`), session quiescence
(`session_settled`), the effective model and thinking level (`get_state`),
token and context usage, and structured provider errors, and it takes a
native `steer`.

## High-level mapping to OAR

| Native concept or owner | Current OAR mapping |
| --- | --- |
| Config, keys, sessions | `SessionOptions.env` (`HOME`, `OPENCODE_API_KEY`, ...), or the environment OAR runs in. OAR writes nothing of its own into `~/.omp`. omp also reads Pi's `PI_CODING_AGENT_DIR` and `PI_CONFIG_DIR`: a value set for Pi moves omp's directories too. |
| `omp --mode rpc` process | One per session. OAR launches `omp --mode rpc --no-title --approval-mode yolo`, plus `--model`, `--thinking`, `--resume` and `--no-session` from the session's options. |
| Handshake | `ready`, then `negotiate_protocol` v2 (lossless chunked frames) when omp offers it, then `get_state`. |
| Session | `Session.id` is omp's session id; `resume` is `--resume <id>`. |
| Prompt | One `prompt` command, one turn, ended by its `prompt_result`. |
| Steer | omp's `steer` command, during a turn. |
| Abort | omp's `abort`; the turn ends `aborted`. |
| Queue | Held by OAR (`queue.durable: false`) and sent once omp settles or waits only for background work. |
| Manual compaction | omp's `compact`, between turns; its response ends the operation. |
| Model list | `get_model_picker` in a process of its own, launched as a session's would be with `--no-session`. |
| Model and effort | `--model` and `--thinking`, read back from `get_state`. |
| MCP servers | A small extension given with `--extension`, which hands the session's servers to omp's own MCP manager ([below](#session-mcp-servers)). |
| Denied tools | `disallowedTools` as omp's own `tools.approval.<tool>: deny`, in a settings file given with `--config` ([below](#denied-tools)). |
| Live configuration | `set_model` and `set_thinking_level` between turns, read back from `get_state`. |
| Usage | Token usage from each assistant `message_end`; context usage from `get_session_stats` at the turn's end. |
| Subagents | `capabilities.attribution: "opaque"`: omp's subagent events are off by default, so a subagent shows only as the parent's tool call. |

`capabilities` are `{ queue: { durable: false }, attribution: "opaque",
images: true }`. The session has `steer`; no task stop.

## Reuse and design

Per [#1661](https://github.com/botiverse/oar/issues/1661), the adapter is
authored as clean first-party Apache-2.0 code with zero vendored third-party
source files and zero added npm dependencies:

| Layer | Approach | Why |
| --- | --- | --- |
| Upstream npm package (`@oh-my-pi/pi-coding-agent`) | Not depended on | Publishes TypeScript sources only, declares `engines: bun`, unpacks to ~70 MB with 24 runtime dependencies (including `puppeteer-core`, OpenTelemetry, and a native addon), and Node will not load `.ts` from `node_modules`. Community runtime PRs also keep `package.json` and lockfiles untouched. |
| Upstream source files (`oh-my-pi`, `paseo`) | Not copied/vendored | Repository policy on `#1661` requires every runtime adapter under `packages/oar/src/` to be clean first-party Apache-2.0 code with no vendored third-party source files and no third-party entries in root `NOTICE`. |
| First-party RPC helpers | `framing.ts`, `control.ts`, `failure.ts` | Small helpers for the exact fields OAR inspects (`ready`, `negotiate_protocol` v2, `rpc_chunk` reassembly, `prompt_result.error`), driven through OAR's `spawnLineProcess` and `parseJson`/`asRecord`, while attaching every parsed wire frame untouched to `Frame.body.native`. |
| OAR contract glue | `index.ts`, `options.ts`, `open.ts`, `session.ts`, `projection.ts`, `installation.ts`, `install.ts` | The `Runtime` declaration, option refusals, session controls and record projection are OAR's contract. OAR's `pi-rpc` adapter cannot be shared: it is built on Pi's bundled SDK types, an injected extension and Pi's version gate, and community runtimes do not import `runtimes/`. |

## Capability details

### Open, resume and dispose

`session()` checks the declared refusals and the values omp's flags cannot
take, starts omp, and confirms what `get_state` reports: the session id on
resume, the model, and the thinking level.

- An unknown `resume` id makes omp exit before `ready` with
  `Session "<id>" not found` on stderr: `SessionNotFoundError`. `--resume`
  also matches an id prefix; OAR resumes only the exact id it was given.
- omp runs a resumed session in its **saved** directory, whatever the launch
  cwd (probed: a shell tool wrote into the saved directory). OAR reads the
  saved `cwd` from the session file's header and refuses a resume elsewhere
  as `ResumeCwdError` (`other_cwd`), or `cwd_unreported` when the header
  cannot be read.
- `ephemeral: true` launches `--no-session`: no session file is written
  (probed). `ephemeral` with `resume` is refused before launch.
- `dispose()` closes stdin; omp drains, disposes its session and exits `0`.
  The session stays resumable.

### Prompt, steer, queue and abort

A `prompt` is acknowledged once omp admits it; its turn ends with exactly
one `prompt_result` carrying the same id (`completed`, `aborted` or
`error`), or with `data.agentInvoked: false` on the response when omp
finished it locally (a builtin slash command). omp refuses a second
`prompt` while one streams, so OAR rejects it as `busy` and holds queued
input until omp settles or waits only for background work.

`steer` sends omp's `steer` during a turn. With no turn running OAR refuses
it (`no_active_turn`): omp would accept it and hold it for the next prompt
(probed). `abort` sends `abort`; the turn ends `aborted` (settled in about
15 ms against the scripted provider), and an idle abort is refused.

**Background commands.** A steer makes omp move a running command to the
background: its tool call ends with `[backgrounded as …]`, the turn completes,
and omp stays unsettled until the command is done (five minutes by default).
`agent_end.awaitingAsyncWork` says that only such work is left, and omp takes
prompts then, so OAR does too. The command's result wakes the agent in a run no
OAR prompt owns: `turn_active` and `turn_ended` with no `turn_started`. Its
outcome is read from the run's last assistant message, as omp itself decides a
`prompt_result`; it can be aborted, and a prompt sent as it starts runs after
it, in the same turn.

### Manual compaction

`session.compact()` sends omp's `compact`. omp reports one
`manual_compaction_start` and `manual_compaction_end` and then answers the
command. The answer carries the request's id, so it ends the operation:

| omp | Outcome |
| --- | --- |
| Success | `completed`, with a new context reading on the same frame |
| Failure, end `skipped: true` ("Already compacted", "Nothing to compact") | `failed`, `not_compacted` |
| Failure, end `aborted: true` | `aborted` |
| Failure, any other end (no usable credentials) | `failed`, `native_failed` |
| Failure and no start or end | `rejected`, `runtime_refused` |

omp would abort an active turn to compact, so OAR refuses `compact()` as
`busy` during one. A command still running in the background does not stop it:
omp delivers the result once the compaction has ended, during which it may
have finished (probed).

omp reads its next command only after the compaction ends, an `abort`
included. OAR therefore refuses `prompt`, `steer` and `abort` as `busy`
meanwhile and holds queued input. The wait has no time limit unless the caller
sets one. Disposing then takes about ten seconds, since omp does not see
stdin close either and OAR ends the process.

### Failures

A failed provider turn is still an accepted prompt; its `prompt_result` has
`status: "error"` and `error: { message, provider, model, httpStatus,
retryable }`. The message is `<status> <provider message> (type=… param=…)`
with omp's local diagnostics removed. OAR classifies the provider's code,
then its type, then the status (`401` `auth`, `429` `rate_limited`, a context
overflow `input_too_large`, `5xx` `provider`), and `code: "cost_cap"` as
`limit_reached`. Probed: aimock's 401/429/500/400, and a live OpenCode Go
`401 Invalid credential (type=authentication_error)`.

### Models and effort

`--model` takes `provider/id`; omp also fuzzy-matches, so OAR requires
`get_state` to report exactly the requested model (`ModelConfirmationError`
otherwise). An unknown model makes omp exit with `Model "<id>" not found`:
`RuntimeFailureError` (`model_unavailable`).

`--thinking` is read back from `get_state.thinkingLevel`. omp fits a level
the model does not list to a nearby one and says so only there (probed:
`medium` became `low` on a `low`/`high` model and on DeepSeek V4.1 Flash;
`max` became `high`; `xhigh` became `high`). OAR therefore refuses an open
whose level does not read back exactly, naming the level, and refuses
`effortFallback`.

`listModels` starts omp in the listing's `cwd` without a session file, waits
for its model discovery and reads its own model picker (`get_model_picker`):
every model with credentials, or those in `enabledModels`. An entry's
`effortLevels` are the picker's thinking steps without `auto`, which a session
cannot ask for; `off` is there only where omp can stop the model's thinking.
All 684 listed pairs of a 179-model catalog (Anthropic, OpenAI, Google, xAI and
DeepSeek, placeholder keys) read back exactly when set.

`default` and `defaultEffort` are the model and level `get_state` reports,
which is what a session without either option gets. A picker row also has a
`thinkingLevel`, but that is the current session's level carried over: for ten
of fourteen models opened to compare, omp chose another one. Other entries
therefore have no `defaultEffort`.

With no usable credentials omp exits before `ready`, reported as
`unauthenticated` with omp's own line. A `models.yml` omp cannot read makes it
print the same line after the reason, and that listing fails with the reason.

### Live configuration

`session.configure({ model, effort })` changes a running session between turns
([contract](../spec/configure.md#oh-my-pi-mapping)). omp matches `set_model`
exactly, by provider and id, and refuses an unknown one with
`Model not found: <provider>/<id>`. `set_thinking_level` answers success for
any string, and an unknown one leaves the session with no level at all
(probed), so OAR sends only what `get_state.thinkingLevels` lists.

The change goes into the session file: a resume without `model` or `effort`
runs it. `config.yml` stays as it was, though omp's own recently-used list
includes the model. A command still running in the background does not stop a
change; the run its result starts uses whatever is set by then.

### System prompt

`systemPrompt` is `--system-prompt` with a private file (mode `0600`) that
lives as long as the process: omp reads it again whenever it rebuilds its
prompt. The text reaches the provider as given, without its leading blank
lines; `@path` and template syntax in it are not expanded (probed).

It takes the place of omp's own prompt and of a user's or project's
`SYSTEM.md`. omp still adds the project's context files (`AGENTS.md`), skills
and its tool guidance around it, as Pi does.

A session file does not hold the prompt. A resume runs the one it is given, at
once; without one it runs what a new session would, a `SYSTEM.md` included
(both probed before and after a compaction, and declared in
`resumedSessionOptions`). An empty prompt is refused, since omp runs its own
for it. A blank one is allowed: neither omp's nor the user's text is sent.

`appendSystemPrompt` stays refused. `--append-system-prompt` takes the place of
the user's `APPEND_SYSTEM.md` rather than following it.

### Session name

`name` is omp's `set_session_name`, sent once the open's checks pass and only
when `get_state` shows no name, so a resume never replaces one. omp keeps it in
the session file as a name the user gave, which its own generated titles do not
replace; it turns control characters into spaces and refuses a name with
nothing left, which fails the open. An unnamed session stays unnamed: OAR
starts omp with `--no-title`.

### Additional directories

`additionalDirectories` are `--add-dir`, one per directory, as absolute paths.
omp names them to the model as workspace directories, with the rules files it
finds there, beside those in the user's `workspace.additionalDirectories`. The
session file holds the whole list, so a resume has them without the option,
and directories given on a resume are added; none can be taken away. omp does
not check that a directory exists.

omp saves the flag's directories as it starts, before OAR can refuse a resume
(probed). A resume is therefore confirmed without them, and omp is started a
second time only when the session lacks one of them.

### Session MCP servers

`mcpServers` takes stdio and HTTP servers, with credentials. RPC has no
command for them, and a config file given for one launch does not hold up
(probed): a server the user has under the same name wins without a word, the
first turn can start before the servers have connected, and values that start
with `!` are run or name a variable are looked up. OAR therefore launches omp
with one small extension, which calls `mountServer` on omp's MCP manager. That
is the call behind omp's own `o2ctl mcp mount`. Nothing is written to the
user's configuration or to the session file.

- **Ready at open.** `session()` resolves once every server is attached, so
  the first turn has their tools. One that cannot start, or is not attached
  within 25 s, fails the open with omp's reason. omp can start a stdio server
  a few times while it works out the protocol version: one that needed 4 s to
  start took 13 s to attach.
- **Names.** omp does not let a session replace a server of the user's: a name
  already in the user's or the project's configuration is refused as
  `UnsupportedOptionError`. So is a server whose tool gets the same name as
  another server's, since omp would keep one of the two. The user's other
  servers stay.
- **Values.** `args`, `env`, `url` and `headers` reach the server as given. A
  stdio server also inherits the session's environment.
- **Credentials.** They reach the extension once, over a 0600 FIFO in a private
  directory (where there are no FIFOs, such as on Windows, a 0600 file it
  deletes after reading). By default omp hosts MCP servers in a daemon that
  outlives the session and saves their credentials in `~/.omp/run`. OAR sets
  `mcp.shared: false` for its process, so they run and end with the session.
  This covers the user's own servers in that session too.
- **Resume.** omp remembers no mounted server: give them again.

**How the model calls them.** By default omp offers MCP tools as commands of
its `bash` tool, named `mcp__<server>_<tool>` in lower case. The record then
shows a `bash` call; `details.toolCommands` in its native frames names the
server and the tool.

### Tools and permissions

Sessions run with `--approval-mode yolo`, for that process only.
`nativePermissions: "inherit"` is refused: under its own modes omp asks
over RPC with `extension_ui_request` dialogs, which this adapter has no host
to answer. A dialog that still arrives (a user tool policy or restricted
folder) is recorded as a `toApp` request and answered `cancelled`, so the
tool is denied rather than the turn hanging.

### Denied tools

`disallowedTools` becomes omp's own policy `tools.approval.<tool>: deny`, in a
private settings file given with `--config` for that launch. omp then refuses
the tool in every approval mode, for a subagent and for a call from `eval`
too (probed). The file ranks above the user's and the project's settings and is
merged into them tool by tool, so their other policies stay and their files are
not written.

- **Names** are omp's own, matched exactly: `bash`, `write`, `task`, or
  `mcp__<server>_<tool>` for one MCP tool. omp ignores a name it does not know
  (`Bash`), and OAR does not check them. MCP tools are commands of `bash`, so
  denying `bash` denies them all.
- **What the model sees.** The tool is still listed; a call gets `Tool "bash"
  is blocked by user policy.` as its error and nothing runs.
- **Resume.** omp does not remember the list: give it again.

### Refused options

Every option not verified here is refused before launch, with its reason in
`options.ts`: `appendSystemPrompt`, `launchArgs`, `outputSchema`,
`serviceTier`, `effortFallback`, `userConfiguration`,
`goals`, `fork`, `maxTokens`, `nativePermissions`, `userQuestions`,
`approvals` and the rest of the list. omp has flags or commands for several
of them (`fork`, `goal`); wiring each needs its own probe.

## Evidence

- Pass 1, `experiments/omp-rpc/probe.ts` against omp 19.8.4 with aimock in an
  isolated `HOME`, plus three live scenarios with an OpenCode Go key: the
  tables in [`experiments/omp-rpc/README.md`](../../experiments/omp-rpc/README.md).
- `OAR_TEST=omp-aimock pnpm sea-trial`: 21 passed, 1 skipped (account
  usage).
- `OAR_TEST=omp-aimock` with
  [`omp-background.vendor.test.ts`](../../sea-trial/vendor/omp-background.vendor.test.ts):
  a prompt during a background command, and the run its result starts failing
  and aborted.
- `OAR_TEST=omp-aimock` with
  [`omp-compaction.vendor.test.ts`](../../sea-trial/vendor/omp-compaction.vendor.test.ts)
  (19.8.15): the next prompt runs on the summary, a second compaction has
  nothing to do, a refused summary, and a background command that ends during
  the compaction.
- `OAR_TEST=omp-aimock` with
  [`omp-list-models.vendor.test.ts`](../../sea-trial/vendor/omp-list-models.vendor.test.ts)
  (19.8.15): the listed model, its levels and default, no provider at all, and
  a broken `models.yml`.
- `OAR_TEST=omp-aimock` with
  [`omp-system-prompt.vendor.test.ts`](../../sea-trial/vendor/omp-system-prompt.vendor.test.ts)
  (19.8.15): a replacement on a new session, a resume with another and with
  none, each before and after a compaction, and literal and blank text.
- `OAR_TEST=omp-aimock` with
  [`omp-open-options.vendor.test.ts`](../../sea-trial/vendor/omp-open-options.vendor.test.ts)
  (19.8.15): a name on new, named and unnamed sessions, and directories on a
  new session and two resumes.
- `OAR_TEST=omp-aimock` with
  [`omp-configure.vendor.test.ts`](../../sea-trial/vendor/omp-configure.vendor.test.ts)
  (19.8.15): the model and level of the next provider request after each
  change, a resume, a model without levels, and a refused change under `auto`.
- `OAR_TEST=omp-aimock` with
  [`omp-mcp-servers.vendor.test.ts`](../../sea-trial/vendor/omp-mcp-servers.vendor.test.ts)
  (19.8.15): a stdio and an HTTP server called in the first turn, on a new
  session and a resume, and gone from a resume without them; literal values;
  a clash with the user's server, two servers with one tool name, and a server
  that cannot start; no credential in the records or in `HOME`.
- `OAR_TEST=omp-aimock` with
  [`omp-denied-tools.vendor.test.ts`](../../sea-trial/vendor/omp-denied-tools.vendor.test.ts)
  (19.8.15): a denied `bash` on a new session and a resume, from a subagent and
  from `eval`, over a project that allows it and beside a user's own deny; one
  tool of a session MCP server denied and another still running.
- Pass 2: `oar run omp` with an isolated `HOME` and OpenCode Go key across
  two distinct models:
  - `opencode-go/deepseek-v4.1-flash`: shell tool turn (`--effort low`),
    resume of that session (`--effort high`), and the unknown-id and
    fitted-effort (`--effort medium` → `low`) refusals;
  - `opencode-go/beam-contributor`: plain turn (`--effort low`) verifying
    per-model effort readback and token/context usage.

## Gaps

- Account usage, appended system prompts, `fork` and goals are not wired.
- A user's server that connects only after the session opened is not checked
  for tool names it shares with the session's servers.
- OAR sends no compaction instructions, though omp's `compact` takes some.
- No CI job installs omp; the behavior suite runs locally.
- Not run on Windows; its installer path is not probed, so Windows finds omp
  on PATH only.
