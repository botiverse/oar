# Mistral Vibe ACP probe

[`vibe-acp-probe.ts`](../vibe-acp-probe.ts) drives the real `vibe-acp` (Mistral Vibe's Agent Client Protocol
server) against a scripted OpenAI chat provider (aimock) in an isolated `HOME`, `VIBE_HOME` and `XDG_*` tree,
printing every frame as one JSON line. Baseline: **vibe-acp 3.2.1** (`uv pip install mistral-vibe==3.2.1` in a
throwaway venv), Linux x64, 2026-12-09. No account, no key, no paid inference; the user's own `~/.vibe` is never
read or touched, keyring reads are switched off (`VIBE_TEST_DISABLE_KEYRING=1`, Vibe's own switch in
`utils/keyring.py`) and no process is killed by name. There is no mode that runs the probe against the caller's
own configuration.

```sh
uv venv /tmp/vibe-probe && uv pip install --python /tmp/vibe-probe/bin/python mistral-vibe==3.2.1
OAR_VIBE_BIN=/tmp/vibe-probe/bin/vibe-acp pnpm tsx experiments/vibe-acp-probe.ts /tmp/vibe.jsonl
```

## aimock recipe

`VIBE_HOME` is the state directory **itself**: `config.toml` sits directly inside it, and a config one level
deeper (`$VIBE_HOME/.vibe/config.toml`) is ignored, which shows up as `session/new` failing `-32000 "Missing API
key for mistral provider."`. The recipe that runs a full turn with no login:

```toml
active_model = "aimock-model"
enable_telemetry = false
enable_update_checks = false
enable_model_catalog = false
enable_builtin_models = false
default_approval_policy = "auto-approve"

[session_logging]
enabled = true
generate_titles = false

[[providers]]
name = "aimock"
api_base = "<mock.url>/v1"
api_style = "openai"
backend = "generic"
api_key_env_var = "AIMOCK_API_KEY"

[models.aimock-model]        # `models` is a MAP of alias -> model, not an array of tables
name = "aimock-model"
provider = "aimock"
alias = "aimock-model"
display_name = "aimock"
```

Two facts the plan's draft recipe got wrong or left open: `models` is an object keyed by alias (no `[[models]]`),
and `api_key_env_var` is optional: a provider without it and without the variable completes turns too. The key
only decides whether a 401 is reported as `Invalid API key (from env var …)`.

## Observed results

| Check | Measured result on `vibe-acp 3.2.1` |
| --- | --- |
| `vibe-acp --version` | Exits `0`, prints `vibe-acp 3.2.1`. |
| `vibe-acp --help` | `usage: vibe-acp [-h] [-v] [--setup]`, then `Run Mistral Vibe in ACP mode`. |
| Arguments | No argument starts ACP over stdio; `--setup` is the interactive sign-in wizard and exits. |
| `vibe` CLI (beside `vibe-acp`) | `vibe --version` prints `vibe 3.2.1`. `vibe --help` lists `--check-upgrade` ("Check for a Vibe update now, prompt to install it, and exit") and an `update` command ("Check for a Vibe update now (same as --check-upgrade)"). Neither was run: both check and then prompt to install. |
| `initialize`, configured provider | Cold start 2.5 to 3.3 s. `agentInfo {name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version: "3.2.1"}`, `loadSession: true`, `promptCapabilities {image: true, audio: false, embeddedContext: true}`, `mcpCapabilities {http: true, sse: false}`, `sessionCapabilities {list, delete, fork, close}` (**no `resume`**), `auth.logout` advertised, `authMethods: []`. |
| `initialize`, no configuration | Same capabilities, `authMethods: [{id: "browser-auth", name: "Sign in through Mistral AI Studio", …}]`. |
| Logged-out `session/new` | Fails `-32000` `Missing API key for mistral provider.`, `data: null`, in ~40 ms. |
| Logged-out `session/list` | `{"sessions": []}` immediately. |
| `auth/status` extension | `-32601 Method not found`: the 3.2.1 build has no `auth/status` (upstream `main` does). |
| `session/new`, aimock | ~0.45 to 0.51 s. Returns `modes {currentModeId, availableModes: [ask, accept-edits, auto-approve]}`, `configOptions` for `mode` (category `mode`), `model` (category `model`, each option carrying `_meta.thinking_levels`), `thinking` (category `thought_level`), and `_meta.workspace_trust {status: "untrusted"}`. |
| Untrusted workspace | An untrusted `cwd` still runs turns; trust is reported, not enforced as a gate. |
| `session/set_config_option {model}` | Answers the whole `configOptions` with the new `currentValue`. Only an alias is accepted: an unlisted alias, a display name and a model id all fail `-32602` `Unknown model: <value>. Available: …` with `data: null`. |
| Several models | With `config.toml` models whose `thinking_levels` were narrowed (`[off, low]` and `[]` in this probe; `[off, low, high]` and `[minimal, xhigh]` in a second run; Vibe reads `[]` as `[off]`), each `model` choice carried its own list, and after a switch to each model the `thinking` option's options were exactly that list. The `currentValue` after a switch was the model's configured level, else `high` when offered, else the last one. Models that come from Vibe's catalog were not switched to. |
| `session/set_config_option {thinking}` | A listed level is accepted and echoed. **An unlisted level is accepted too** (`bogus` became the current value *and* was appended to that model's `_meta.thinking_levels` and to the `thinking` menu), so the echo alone proves nothing. |
| `session/set_config_option {mode}` / unknown id | Listed mode accepted; unknown config id fails `-32602` `Unsupported config option nope='x'`. |
| `session/set_model` | `-32601 Method not found`; `session/set_mode` answers `{}`. |
| One turn | `session/update` kinds: `available_commands_update` (first turn only), `session_info_update` (title = prompt), `usage_update` (with `_meta.steps/promptTokens/completionTokens/totalTokens`), `user_message_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`. The answer carries `stopReason: "end_turn"` and `usage {inputTokens, outputTokens, totalTokens}`. |
| Tools the model sees | `todo`, `unified_harness_scratchpad`, `cron`, `get_goal`, `create_goal`, `update_goal`, `search_tool_functions`, `run_typescript`, `wait`, `read_file`, `write_file`, `edit`, `bash`, `skill`. No `ask_user_question`: the agent disables the interactive tools unless the client declares elicitation. |
| Tool execution | With `clientCapabilities.terminal: false`, `bash` runs inside `vibe-acp` and the tool result is the usual `{command, returncode, stdout, stderr, timed_out, was_truncated}` JSON. |
| `terminal` capability | Declaring `clientCapabilities.terminal: true` changes nothing: no `terminal/create` (or any `terminal/*`) frame arrives, and `bash` still runs inside the agent. |
| Permission, `ask` policy | `session/request_permission` with `params {sessionId, toolCall: {toolCallId}, options: [allow_once, allow_always (session), allow_always_permanent, reject_once]}` and **request id `0`**. In a session that answered one request `allow_always` the command ran (`stdout` in the tool result); in a session that answered its one request `cancelled` the tool result was `tool_denied` ("Tool execution denied by approval callback") and the command did not run. Each scenario was one fresh session and answered exactly one request. |
| Concurrency | A second `session/prompt` mid-turn fails `-32603 A turn is already running` on 3.2.1, `-31010 A prompt is already running in this session` on 3.2.3 (`TURN_ALREADY_RUNNING`, `vibe/acp/exceptions.py`): no ACP queue and no ACP `steer`. Vibe's own app server does steer (`turn/steer`, `session/turn/queue/steer`) — [Steering](../../docs/runtimes/vibe.md#steering). |
| `session/cancel`, idle agent | Ends the running prompt with `stopReason: "cancelled"` and a zeroed `usage`; measured settle 19 ms and 18 ms. |
| `session/cancel`, tool command running | A `bash sleep 25` tool call is one child process of `vibe-acp`. `session/cancel` settled in ~1.0 s with `stopReason: "cancelled"`, and that process was gone 1 s later: the agent ends the command its tool is running. What the agent does for a command that outlives its tool call (a background `&` job) was not measured. |
| Process topology | No child process while a turn runs without a tool command (`/proc/<pid>/task/<pid>/children` empty): `vibe-acp` is its own app server, and a running tool command is its child (row above). Closing stdin exits `0` in ~2.5 s; nothing is left behind. |
| `session/list` | `{sessions: [{sessionId, cwd, title, updatedAt}]}`: the saved `cwd` is listed. A `session/new` that is never prompted is **not** listed, so `listModels` needs no cleanup. |
| `session/load` known id | ~0.5 s, replays the stored history as `session/update` frames before answering, and returns `modes`/`configOptions`/`_meta` like `session/new`. The following prompt continues the history. |
| `session/load` unknown id | `-32602` `Session not found: does-not-exist` with `data {session_id}`: positively identifiable. |
| `session/load` another cwd | Accepted (no cwd check); which directory the tools then use was **not** verified, so the adapter keeps the known-cwd guard. |
| `session/resume` | Works (`{}`) even though `sessionCapabilities.resume` is not advertised; OAR follows the advertisement and uses `session/load`. |
| `session/close` | `{}`, and a later `session/load` of the same id still succeeds: close does not delete the saved session. |
| `session/fork`, source loaded | Returns a new `sessionId` with `modes`/`configOptions`, and the copy's next prompt carries the source turn: 4 messages (`system`, user, assistant, user) against the source request's 2. |
| `session/fork`, source closed | `-32602` `Session not found: <id>` with `data {session_id}` after `session/close`; forking an id this process never opened answers the same. A `session/load` of the source first makes the fork work again, which is why OAR still refuses: the load replays the source history into the copy's stream. |
| `session/delete` | `{}`; the id disappears from `session/list` and a later load of it was not retried in this probe. |
| MCP over stdio | `session/new.mcpServers [{name, command, args, env: [{name, value}]}]` attaches: the server is discovered (`$VIBE_HOME/logs/mcp-descriptors/…` names the entry) and the tool is reachable as `mcp_stdio_echo.echo` through the agent's own `search_tool_functions` tool. `env` as an object (schema-invalid for ACP) silently attaches nothing. An explicit `type: "stdio"` is accepted too. |
| MCP over http | `[{type: "http", name, url, headers: [{name, value}]}]` attaches the same way (`mcp_http_echo.echo`, connector `connected`). |
| MCP tool exposure | MCP tools are **not** flat model tools: the agent exposes them through code mode (`search_tool_functions` returns `mcp_<server>.echo`), so a test that looks for a flat `echo` tool sees nothing. |
| Provider 401 | `session/prompt` fails `-32000` `Invalid API key (from env var AIMOCK_API_KEY). Please check your API key and try again.`, `data: null`. |
| Provider 429 / quota | `-31001` `Rate limit exceeded for aimock (model: aimock-model).`, `data {provider, model}`. An `insufficient_quota` 429 is reported the same way: Vibe does not separate quota exhaustion from throttling. |
| Provider 500 / 529 | `-32603` `Server error '500 Internal Server Error' for url '<base>/chat/completions' … : <provider message>` (529 prints as `529 unknown`). |
| Credential memory | After one 401, the same session reports every later failure as `The aimock credential was rejected. Update the API key and retry.`, so failure shapes must be measured with a fresh session each. |
| `/compact` as a prompt | Answers `{stopReason: "end_turn"}` in ~0.3 s with no `session/update` frame and no `usage`: no structured completion signal, so manual compaction stays unsupported. |
| `SessionOptions.env` | A variable set for the agent reaches the tool subprocess: `bash printenv OAR_VIBE_PROBE_ENV` returned the probe's value. |

## What this decided in the adapter

- `requestTimeoutMs`: 30 s (initialize is a 3 s cold start; `session/new` and `session/load` ~0.5 s, but the plan
  requires room for a first-run provider round trip), `initializeTimeoutMs` left at the 60 s default.
- `modelViaConfigOption: true`. The switch is confirmed by the answer's `currentValue` (`ModelConfirmationError`
  otherwise), and `effort` is checked **against the levels the target model advertises on the `model` option,
  before anything is switched**, then against the menu the switch answer reports: Vibe echoes back any `thinking`
  value it is given. `listModels` reports each model's own levels.
- No `steer`: the ACP prompt is refused while a turn runs (`-32603` on 3.2.1, `-31010` on 3.2.3) and
  `vibe-acp` forwards nothing from the app server's own `turn/steer`
  ([Steering](../../docs/runtimes/vibe.md#steering)). `queue: {durable: false}`, `attribution: "opaque"`.
- No `terminalShellCommand`: the agent never forwards terminal commands. `endTurnProcessesOnAbort` stays refused:
  the agent ends a cancelled turn's command itself, and OAR reads no per-turn process tree.
- `resumeKeepsSessionCwd: true`: `session/list` lists the saved `cwd`, and the load-elsewhere behaviour is unverified.
- `isResumeNotFound`: `-32602` whose message starts `Session not found:` or whose `data.session_id` is a string.
- `detachOnDispose: false`: `session/close` is advertised and does not delete the saved session (a later load works).
- Failure readers: `-32000` credential/invalid-key messages → `auth`; `-31001` → `rate_limited`; `-32603`
  `Server error '<5xx>` → the generic server-error path.
- `mcpServers` is supported (stdio and http), `mcpServerCredentials` stays refused (no evidence that a credential in
  an `env`/`headers` entry stays out of Vibe's own logs and descriptor cache).
- MCP tools arrive through code mode, so nothing in the adapter may look for flat MCP tool names.
- `authStatus` asks Vibe for its own report, `_auth/status` — the extension name carries ACP's `_` prefix; the bare
  `auth/status` is `-32601`. 3.2.3 answers `{authenticated, authState, signOutAvailable, customDomain,
  customDomainLocked, configError}` without a session, and a stored sign-in is `logged_in`: `initialize` is 2.5 to
  3.3 s cold, so a status read starts one `vibe-acp` process under a 30 s bound. A build with no such query (3.2.1)
  falls back to a local read of the places Vibe reads a credential (its `core/config`, `setup/auth` and
  `utils/{keyring,token_store}.py`): the `api_key_env_var` of a provider (`MISTRAL_API_KEY` for the built-in one) in
  the process environment, then `$VIBE_HOME/.env`, with a key entered at setup, a browser sign-in and an OIDC session
  in the OS keyring (`ai.mistral.vibe`, `ai.mistral.vibe.oidc`). There a found key is presence only, so `unknown`
  with a `configured` label.
