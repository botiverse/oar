# Mistral Vibe

Verified against the real `vibe-acp` with a scripted model provider (raw ACP
probe, the shared behavior suite and a vendor suite), 2026-12-09, on Linux
x64. No Mistral account, key or paid inference was used.

It lives in `packages/oar/src/runtimes/vibe/` and is exported from
`@botiverse/oar/runtimes/vibe` and `defaultRuntimes`. Unit tests are in
`tests/vibe/`; the behavior backend is `OAR_TEST=vibe-aimock`.

Evidence baseline: `vibe-acp 3.2.1`, the version PyPI and the official
installer (`uv tool install mistral-vibe`) resolve today. Versions are
evidence baselines, not a support range: every capability decision below is
read from the handshake, never from the version number. Live observations
come from [`experiments/vibe-acp-probe.ts`](../../experiments/vibe-acp-probe.ts)
([evidence](#evidence-and-verification)).

## Native concepts and calling interfaces

Mistral Vibe ships two entry points: `vibe` (interactive CLI and `-p`
headless mode) and **`vibe-acp`**, an Agent Client Protocol server over stdio.
OAR drives `vibe-acp`; it takes no arguments (`--setup` is the sign-in wizard
and exits).

- State lives in `~/.vibe`, overridden by `VIBE_HOME`. **`VIBE_HOME` is the
  state directory itself**: `config.toml` sits directly inside it, and a
  config one level deeper is ignored.
- `config.toml` declares `[[providers]]` (`api_base`, `api_style`, `backend`,
  `api_key_env_var`, `credential_command`), a `models` **map** keyed by alias,
  `active_model`, `default_approval_policy` and session logging.
- Credentials: `MISTRAL_API_KEY` (or a provider's own `api_key_env_var`), then
  `$VIBE_HOME/.env`, then the OS keyring written by `vibe --setup`.
- The agent runs its own tools (`bash`, `read_file`, `edit`, MCP tools through
  code mode) inside its process. It does not forward terminal commands to the
  client, even when the client advertises ACP's `terminal` capability.

## High-level mapping to OAR

| Native concept or owner | Current OAR mapping |
| --- | --- |
| `VIBE_HOME`, `config.toml`, provider keys | `SessionOptions.env` (`VIBE_HOME`, `MISTRAL_API_KEY`, a provider's `api_key_env_var`, ...) or the environment OAR runs in. OAR writes nothing there. |
| `vibe-acp` process | The session's process; it starts no child of its own, and ending it detaches the session. |
| Session | `Session.id` is the ACP session id; `resume` is ACP `session/load` (3.2.1 advertises `loadSession`, not `session/resume`), confirmed against `session/list` first. |
| Prompt | One ACP `session/prompt`, one turn. |
| Model | `SessionOptions.model` through the `model` config option (3.2.1 has no `session/set_model`), confirmed by the answer. |
| Effort | `SessionOptions.effort` through the `thinking` config option (category `thought_level`), validated against the levels that model advertises. |
| Usage | The prompt answer's `usage` (this turn's input/output tokens); context usage from `usage_update`'s `used`/`size`. |
| MCP servers | `SessionOptions.mcpServers` as ACP's `session/new.mcpServers`; stdio and http entries both attach. Their tools reach the model through the agent's own code mode, not as flat tools. |
| Permissions | OAR answers `session/request_permission` with the widest allow on offer. |
| Subagents | `capabilities.attribution: "opaque"`: subagent tool calls are not forwarded on this connection. |

`capabilities` are `{ queue: { durable: false }, attribution: "opaque" }`;
images follow the advertised prompt capability (accepted). The session has no
`steer` and no task stop.

## Capability details

### Open, resume and dispose

`session()` checks the declared refusals, then runs the shared ACP opening:
`initialize` (2.5–3.3 s cold), `session/new` (~0.5 s) and the model and effort
switches. `requestTimeoutMs` is 30 s; the load bound stays at the shared 60 s.

A resume is `session/load`, because 3.2.1 advertises `sessionCapabilities
{list, delete, fork, close}` without `resume` even though it answers
`session/resume`. `session/list` reports each session's `cwd`, so
`resumeKeepsSessionCwd` is declared: a resume naming another directory is
refused instead of guessing which directory the tools then use (3.2.1 accepts
the load without saying). A load of an unknown id answers `-32602` `Session
not found: <id>` with `data.session_id`, which is the adapter's
`isResumeNotFound`.

`dispose` closes the session with the advertised `session/close` and then ends
the process. Close does not delete the saved session: a later load of the same
id still succeeds (probed 3.2.1), so the adapter does not declare
`detachOnDispose`.

### Prompt, queue and abort

One prompt is one turn. A second `session/prompt` while one runs is answered
`-32603 A turn is already running`: Vibe has no prompt queue and no steer
channel, so the session declares `steer: false` and OAR holds its own queue.

`session/cancel` ends the running turn with `stopReason: "cancelled"` and a
zeroed `usage`, measured at 19 ms; OAR reports it as the runtime's own
interruption. Abort does not end commands the agent's tools are still running:
`endTurnProcessesOnAbort` is refused.

### Models and effort

`session/new` carries a `model` config option whose options are the configured
model aliases, each with `_meta.thinking_levels`, and a `thinking` option in
ACP's `thought_level` category for the model in effect. `listModels` opens one
session and projects that menu: the model in effect is the default entry and
carries its effort levels and default effort.

An unlisted model is refused by the agent with `-32602` `Unknown model: …`.
Effort is the adapter's own check: **3.2.1 accepts any `thinking` value**, echo
and all, and even adds it to the model's advertised levels, so the shared echo
confirmation cannot catch a level Vibe never offered. The adapter compares the
requested level with the new model's menu before switching and refuses an
unlisted one (`UnsupportedOptionError` on `effort`).

### Session MCP servers

`session/new.mcpServers` attaches both transports. A stdio entry
(`{name, command, args, env: [{name, value}]}`) is discovered before the first
turn, and the model sees it through the agent's own `search_tool_functions` as
`mcp_<server>.tool`. An http entry (`{type: "http", name, url, headers}`) needs
the agent's advertised `mcpCapabilities.http` (it is) and is discovered
likewise. `env` spelled as an object instead of ACP's name/value pairs attaches
nothing, silently — which is why the adapter only ever sends ACP's shape.

Credentials inside an entry (`env` or `headers`) are refused
(`mcpServerCredentials`), because Vibe keeps its own MCP descriptor cache and
logs under `$VIBE_HOME` and OAR has not verified that a credential stays out of
them.

### Authentication and environment

3.2.1 has **no auth status query**: ACP `auth/status` answers `-32601`, and
`initialize` offers `browser-auth` only when no key is configured. `authStatus`
is therefore a local, offline presence check (`localOnly`): a non-empty
`MISTRAL_API_KEY` in the environment or `$VIBE_HOME/.env`, or a key variable
that a `config.toml` provider names. A browser sign-in lives in the OS keyring,
which OAR does not read, so nothing found stays `unknown` rather than
`logged_out`.

`login` and `logout` are not implemented: `authenticate` would open the system
browser, and 3.2.1 advertises `agentCapabilities.auth.logout` without exposing
a status query to confirm the result.

`SessionOptions.env` reaches the agent and its tool subprocesses: an isolated
`HOME`, `VIBE_HOME` and `XDG_*` are enough to run a whole session with no
access to the user's own state.

### Installation

`OAR_VIBE_BIN` pins a binary; otherwise `vibe-acp` is resolved on `PATH`, then
`~/.local/bin/vibe-acp` (uv's tool bin directory). The identity check reads
`--help` (`Run Mistral Vibe in ACP mode`) and `--version` (`vibe-acp 3.2.1`).

`install` runs the vendor's script, `curl -fsSL https://mistral.ai/vibe/install.sh
| bash`, which installs `uv` when missing and then `uv tool install --force
mistral-vibe` on a GIL Python 3.14. What it writes (read from the script):
uv's tool bin directory (`~/.local/bin`, or `$XDG_BIN_HOME`) and, under
`$XDG_DATA_HOME/uv`, `tools/mistral-vibe` and the managed `python` it seeds.
The installer is macOS/Linux only; on Windows Mistral documents the `uv tool
install` command instead.

### Updates

No `checkUpdate`. `vibe --check-upgrade` answers from a local decision — it
makes no HTTP request with a proxy forced in front of it, and 3.2.1 has no
`update` subcommand — so OAR cannot name the release source the vendor reads.
`upgrade` is left out for the same reason: the installer is the upgrade route
and it rewrites the machine.

## Known gaps

- **Manual compaction** is unsupported, not untested: `/compact` as a prompt
  answers `{stopReason: "end_turn"}` in ~0.3 s with no `session/update` frame
  and no `usage`, so nothing proves completion.
- **Steering and queues**: none natively (`-32603 A turn is already running`).
- **Fork**: `session/fork` copied the conversation under a new id when the
  source was loaded in the same agent process (the copy's first request carried
  the source turn), but a closed or never-opened id answers `-32602 Session not
  found`: the source has to be loaded first, and that load replays its history
  into the copy's stream. `fork` stays refused until the adapter can open the
  source without that replay.
- **User questions**: the agent disables `ask_user_question` unless the ACP
  client declares `elicitation.form`, which OAR does not, so the tool never
  reaches the model (`userQuestions` refused).
- **Ephemeral sessions**: `ephemeral: true` is refused; Vibe exposes no
  verified switch to open a session without writing it to `VIBE_HOME`.
- **Tool denials, extra directories, system-prompt channels, service tiers,
  output schemas, `max_tokens`, goals, session names**: no verified channel
  (`additionalDirectories` is not advertised by 3.2.1). Each refusal names the
  reason in `refusedSessionOptions`.
- **Browser authentication**: not driven by OAR. `vibe --setup` (or a
  `MISTRAL_API_KEY`) is the supported route.
- **Update checks**: not implemented; see above.
- **Subagent attribution**: opaque; child tool calls are not forwarded.
- **Windows**: the installer path, the executable name and the whole adapter
  are unverified there.

## Evidence and verification

- [`experiments/vibe-acp-probe.ts`](../../experiments/vibe-acp-probe.ts) and
  [`experiments/vibe-acp/README.md`](../../experiments/vibe-acp/README.md): the
  handshake, config recipe, turn frames, permission shapes, cancel and overlap
  answers, MCP discovery, provider failure classes, `/compact`, env delivery,
  `session/list`/`load`/`fork`/`close`/`delete`, the fork's dependence on a loaded
  source, and the process tree, each with the frame that shows it.
- `OAR_TEST=vibe-aimock pnpm sea-trial`: the shared behavior suite passes
  (17 passed; `accountUsage` and the two steer cases skip because the runtime
  does not offer them, not because of its name).
- `OAR_TEST=vibe-aimock pnpm vitest run sea-trial/vendor/vibe.vendor.test.ts`:
  request content, model and effort (including an unlisted level refused),
  cancel, stdio and http MCP attachment, provider failure classes, and a resume.
- `tests/vibe/*`: version reading, installation identity, declared refusals,
  the effort menu check, model projection and the local credential presence.
- The CLI contract, run by hand against 3.2.1 with an isolated `HOME`/
  `VIBE_HOME` and an aimock provider: `oar installation vibe` reports 3.2.1 and
  the shadowed `~/.local/bin/vibe-acp`; `oar models vibe` lists the configured
  model with `[off*,low,medium,high,max]`; `oar account status vibe` answers
  `logged in (<key variable>)` from the environment or `config.toml`, and
  `status unknown` with the keyring note when none is configured; `oar run
  vibe` completes a turn (`[turn completed]`, `[runtime exited: 0]`) and
  `--resume <id>` continues the saved session.
