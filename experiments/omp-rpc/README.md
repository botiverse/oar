# omp RPC probe

[`probe.ts`](probe.ts) drives the real `omp --mode rpc` (Oh My Pi's own JSONL
protocol over stdio, `docs/rpc.md` upstream) against a scripted OpenAI chat
provider (aimock) in an isolated `HOME`, printing every frame as one JSON
line. Each scenario gets its own `HOME`, so `~/.omp` (settings, credentials,
sessions) is never the caller's; only `PATH` is passed through. Lines are
redacted before they are printed: the probe's temporary root, the mock's
address and any `*_API_KEY` / `*_TOKEN` / `*_SECRET` value become
placeholders.

Baseline: **omp 19.8.4** (official binary), Linux x64, 2026-12-20. The
aimock scenarios need no account and spend no tokens. Three live scenarios
run only when `OAR_OMP_PROBE_LIVE=<provider/model>` is set and that
provider's key is in the environment; they were run once with an OpenCode Go
key and `opencode-go/deepseek-v4.1-flash`.

```sh
OAR_OMP_BIN=/path/to/omp pnpm tsx experiments/omp-rpc/probe.ts /tmp/omp-rpc.jsonl
# optional live scenarios (the key stays in the environment; it is redacted from the output)
OPENCODE_API_KEY=… OAR_OMP_PROBE_LIVE=opencode-go/deepseek-v4.1-flash OAR_OMP_BIN=/path/to/omp pnpm tsx experiments/omp-rpc/probe.ts
```

## aimock recipe

`~/.omp/agent/models.yml` with one OpenAI-compatible provider. Pin
`compat.thinkingFormat` on a reasoning model: an untyped local provider
otherwise learns its thinking controls by sending probe requests first
(omp `docs/models.md`, "Probed thinking controls"), which a scripted
provider would answer as turns.

```yaml
providers:
  aimock:
    baseUrl: <mock.url>/v1
    api: openai-completions
    apiKey: AIMOCK_API_KEY        # the name of an environment variable
    models:
      - id: aimock-model
        reasoning: true
        input: [text, image]
        contextWindow: 32768
        maxTokens: 4096
        thinking: { mode: effort, efforts: [low, high] }
        compat: { thinkingFormat: openai }
```

## Observed results

| Check | Measured on omp 19.8.4 |
| --- | --- |
| `omp --version` | `omp/19.8.4`, exit 0. |
| No model configured | Exits `1` before `ready`: `No default model selected. …` on stderr. |
| Startup | `ready` after about 1.0 to 1.5 s (0.4 s warm): `{ protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864, supportsBashExcludeFromContext: true }`. Before any command it also sends an `extension_ui_request` `setWidget` (a bundled extension), `advisor_cost_changed` and `available_commands_update`. |
| `negotiate_protocol` | `2` answers `success: true, data: { protocolVersion: 2 }`; `3` answers `success: false, error: "Unsupported RPC protocol version: 3"`. |
| Unknown command | `success: false, error: "Unknown command: probe_nope"`, same id. |
| `get_state` | `sessionId` (a UUIDv7), `sessionFile` (under `~/.omp/agent/sessions/<cwd as dashes>/`), `model` (object with `provider`, `id`), `thinkingLevel`, `thinkingLevels` (`off`, `auto`, then the model's), `isStreaming`, `isSettled`, `contextUsage`, and many UI fields (`systemPrompt`, `dumpTools`, …). No `cwd`. The session file does not exist until the first turn. |
| Plain turn | `prompt` → `response` (`success: true`, no data) → `agent_start`, `turn_start`, user `message_start`/`message_end`, assistant `message_start`, `message_update` (`text_delta`, …), `message_end` (with `usage`), `turn_end`, `agent_end`, `prompt_result { id, agentInvoked: true, status: "completed", sessionSettled: true }`, `session_settled`. One provider request. |
| Usage | Assistant `message_end.usage`: `input` excludes cache reads (live: `input 9988, output 112, cacheRead 256, totalTokens 10356, reasoningTokens 110`). `get_session_stats` adds totals and `contextUsage { tokens, contextWindow, percent }`. |
| Tool turn, `--approval-mode yolo` | `tool_execution_start` / `_update` / `_end` with `toolCallId`, `toolName`, `args`, `result.content`; the shell wrote in the session cwd. |
| Tool turn, `--approval-mode always-ask` | `extension_ui_request { method: "select", approval: true, title: "Allow tool: bash…", options: [Approve, Approve bash for this session, Deny], toolCallId }`; the turn blocks until answered (no `prompt_result` in 40 s). Answering `extension_ui_response { cancelled: true }` lets the turn complete without running the command. |
| Image prompt | `prompt` with `message: ""` and `images: [{ type: "image", data, mimeType }]` completes; the provider request carries `image_url`. |
| Prompt while streaming | `success: false, error: "Agent is already processing. Use steer() or followUp() …"`, then (same id) a `success: true` response and `prompt_result { agentInvoked: false, status: "error" }`. |
| Resume, same cwd | `--resume <id>`: `get_state.sessionId` is the id; the next request carries the history (4 messages). |
| Resume, another cwd | Opens the same session file; a shell tool then wrote **in the saved directory**, not the launch cwd. The session file's second line is the header `{ type: "session", id, cwd, … }` (the first is `{ type: "title" }`). |
| Resume, unknown id | Exits `1` before `ready`: `Error: Session "<id>" not found.` on stderr. |
| `switch_session` unknown id | `success: false, error: "Session \"<id>\" not found"`; the current session stays. |
| `--session-id <unknown uuid>` | Starts a fresh session under that id (not a resume). |
| `steer` while idle | `success: true`, but nothing runs: the text is held and reaches the model with the next prompt's requests. |
| `steer` mid-turn | `success: true`; `queue_update`; the text reaches the model within the running turn; one `prompt_result`. |
| `abort` mid-turn | `success: true`; `prompt_result { status: "aborted" }` and `session_settled` about 13 ms later; `agent_end { yielded: true }`. A later prompt runs normally. |
| `abort` while idle | `success: true` (no-op). |
| Thinking, model offers `low`/`high` | `--thinking medium` → `thinkingLevel: "low"`; `max` → `high`; `off` → `off`; `set_thinking_level medium` answers `success: true` and leaves `low`; `xhigh` → `high`. The provider request carried `reasoning_effort` of the level `get_state` reported. No error anywhere: the level is fitted silently and only `get_state` (and `thinking_level_changed`) tells. |
| Thinking, live DeepSeek V4.1 Flash (`low`, `high`, `max`) | Default `high`; `medium` → `low`, `minimal` → `low`, `xhigh` → `high`. |
| Provider errors (aimock, auto-retry off) | `prompt` still succeeds; `prompt_result { status: "error", error: { message, provider, model, retryable, httpStatus } }`. 401: `"401 Incorrect API key provided. (type=invalid_request_error param=invalid_api_key)"`, `retryable: false`. 429 and 500: `retryable: true`, 6 provider requests each even with `set_auto_retry false`. 400 context overflow: `auto_compaction_start`/`_end` and a `notice` come first; the assistant message's `errorMessage` also names a local request dump path, which `prompt_result.error.message` omits. |
| Provider error (live, bad key) | `"401 Invalid credential (type=authentication_error)"`, `httpStatus: 401`, `retryable: false`. |
| `--no-session` | `get_state` has a `sessionId` but no `sessionFile`; a turn completes; no session file is written; `open_session` answers `open_session requires session persistence (omit --no-session)`. |
| `--model <unknown>` | Exits `1` before `ready`: `Model "aimock/does-not-exist" not found`. |
| `PI_CODING_AGENT_DIR` set | omp uses it as its agent directory (here: no `models.yml` there, so the model was not found and omp exited `1`). Pi's variable moves omp's store. |
| `compact`, idle (19.8.15, `methodOrder: [soft]`) | `manual_compaction_start`, `manual_compaction_end { result: { summary, firstKeptEntryId, tokensBefore }, aborted: false }`, then the response with the same result. Too small or already compacted: end `skipped: true` with `errorMessage`, response `success: false` with the same text. Provider 401: end with `errorMessage` only, response `success: false`. |
| `compact`, then `abort` or `prompt` (19.8.15) | Neither is answered until the compaction ends, which it does normally; the prompt then runs. |
| `compact` while a background command runs (19.8.15) | Completes. The command's result wakes the agent afterwards, whether it ended during the compaction or later. |
| `get_model_picker`, no `limit` (19.8.15, five placeholder keys) | At most 100 rows of `total: 179`; `limit: 1000000` returns all. `thinking` lists the steps, `auto` first and `off` where the model can stop thinking; absent for a model without levels. `thinkingLevel` is this session's level on that model, not the level it opens at. |
| `--system-prompt <file>` (19.8.15) | The file's text opens the system message as written (CRLF, `{{x}}`, `{% %}`, `@path`; only leading blank lines go) in place of omp's prompt and `SYSTEM.md`; context files, skills and tool guidance follow. An empty file runs omp's default prompt. Kept across `compact`. Not saved: `--resume` without the flag runs `SYSTEM.md`, with another file that one. A file that disappears leaves the last text it held. |
| `--append-system-prompt` (19.8.15) | Added after the prompt, but `APPEND_SYSTEM.md` is then not read; a file's `@path` is expanded. |
| `set_session_name` (19.8.15) | `success: true`; `get_state.sessionName` and the session file's title line (`source: "user"`) hold it, and a resume shows it. Control characters become spaces; nothing left: `Session name cannot be empty`. No file is written before the first turn, and `--no-session` takes a name too. Without it, `sessionName` stays absent under `--no-title`. |
| `--add-dir` (19.8.15, repeated) | The system message lists each directory beside the configured ones, a missing one too. The session header saves the list; `--resume` keeps it and adds what the flag names, on disk before `ready`. |
| `set_model` (19.8.15) | `model_changed`, then the response with the model; no `model_changed` for the current model. The level is carried over where the new model has it (`configuredThinkingLevel`, `auto` too), else `get_state` has none. Unknown: `Model not found: <provider>/<id>`. A resume opens on it; `config.yml` is unchanged. |
| `set_thinking_level` (19.8.15) | `success: true` for any string. A listed level reads back; `"bogus"` leaves `thinkingLevel` absent. |
| MCP server in `--extension <dir>/.mcp.json` (19.8.15) | Attached for this process, but a server of the same name in the user's `mcp.json` ran instead with nothing reported. In one of three runs the first turn began before its tools were there. `env: "!printf ran"` runs the command. |
| MCP hosting, default and `mcp.shared: false` (19.8.15) | By default a daemon runs the servers, outlives omp, and had the test credentials in `~/.omp/run/daemon/daemon.db-wal`. With `false` they were nowhere under `HOME`. |
| `o2ctl mcp mount` over RPC `bash` (19.8.15) | `o2ctl: command not found`: only the model's own `bash` tool has it. The attempt is saved in the session file. |
| `MCPManager.instance().mountServer()` from an extension's `session_start` (19.8.15) | Attached before `get_state` is answered, with values taken literally; the tools are in the first turn and after a compaction. `"std" is a configured MCP server` for the user's name; `spawnRaw /nonexistent/x: No such file or directory` for a missing command. A server that takes 4 s to start took 13.4 s. The session file gains no entry. |
| `tools.approval: { bash: deny }` in a `--config` file (19.8.15, `--approval-mode yolo`) | The call fails with `Tool "bash" is blocked by user policy.` and nothing runs, also from a `task` subagent and from `tool.bash()` in `eval`, and with `bash: allow` in the project's `.omp/config.yml`. The user's own `read: deny` still holds. The tool stays in the request. `mcp__std_echo: deny` stops that command alone. `Bash` and unknown names do nothing, without an error. A resume without the file runs `bash` again. |
| RPC mode with no provider | Exits `1` before `ready`: `No default model selected. Use /login, …` on stderr; an unreadable `models.yml` is reported on the lines before it. |
| Closing stdin | Exit `0` within about 70 ms when idle. |

## What each answer decided in the adapter

- The turn's end is `prompt_result` for the prompt's own id; `session_settled`
  releases held input. Steer while idle is refused by OAR (`no_active_turn`),
  since omp would hold it for the next prompt.
- `effort` is read back from `get_state.thinkingLevel` and an open whose level
  does not match is refused; `effortFallback` is refused.
- A resume is confirmed against the session file header's `cwd` and refused
  elsewhere (`ResumeCwdError`); an unknown id is `SessionNotFoundError`.
- Sessions run `--approval-mode yolo`; `nativePermissions: "inherit"` is
  refused, and a dialog that still arrives is answered `cancelled`.
- Failures are classified from `prompt_result.error` (code, type, then
  status), never from the assistant message, which may carry local paths.
- `ephemeral` is `--no-session`.
