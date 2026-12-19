# Mistral Vibe

**Community runtime**, maintained by [@zzy7517](https://github.com/zzy7517).
Verified against the real `vibe-acp` with a scripted model provider (a raw
ACP probe, the shared behavior suite and a vendor suite), and against a
scripted `vibe-acp` stand-in for the session wire (the unit tests),
2026-12-09, on Linux x64. No Mistral account, key or paid inference was
used, and neither was Vibe's model catalog: every model here is one a
`config.toml` declares.

It lives in `packages/oar/src/community/vibe/` and is exported from
`@botiverse/oar/community`, not `defaultRuntimes`; a host adds it with
`createRuntimeRegistry([...defaultRuntimes.list(), createVibeRuntime()])`.
The `oar` CLI includes it. The scripted unit tests are in
`tests/community/vibe/`; set `OAR_COMMUNITY_TESTS=1` to include them in a
local unit run.

Evidence baseline: `vibe-acp 3.2.1` (probes of 2026-12-09) and `3.2.3` (the
vendor suite and the source readings of 2026-12-16; the two versions differ in
the already-running refusal and in how an exhausted allowance is told apart
from a throttle, noted where they do). Versions are
evidence baselines, not a support range: every capability decision below is
read from the handshake, never from the version number. Live observations
come from [`experiments/vibe-acp-probe.ts`](../../experiments/vibe-acp-probe.ts)
([evidence](#evidence-and-verification)).

## Native concepts and calling interfaces

Mistral Vibe ships three entry points: `vibe` (interactive CLI and `-p`
headless mode), **`vibe-acp`**, an Agent Client Protocol server over stdio, and
`vibe-app-server`, the JSON-RPC server the CLI and the desktop app drive
([its own protocol](#steering) carries steering and a prompt queue). OAR drives
`vibe-acp`; it takes no arguments (`--setup` is the sign-in wizard and exits).

- State lives in `~/.vibe`, overridden by `VIBE_HOME`. **`VIBE_HOME` is the
  state directory itself**: `config.toml` sits directly inside it, and a
  config one level deeper is ignored.
- `config.toml` declares `[[providers]]` (`api_base`, `api_style`, `backend`,
  `api_key_env_var`, `credential_command`), a `models` **map** keyed by alias
  with each model's `thinking_levels`, `active_model`, `default_approval_policy`
  and session logging.
- Credentials, in Vibe's order of precedence (read from its 3.2.1 source): a
  provider's key variable (`MISTRAL_API_KEY` for the built-in Mistral provider)
  in the process environment, then the same variable in `$VIBE_HOME/.env`,
  then the OS keyring. A key entered at `vibe --setup` goes to the keyring
  (service `ai.mistral.vibe`) and falls back to `.env`; a browser sign-in and
  an OIDC session keep theirs in the keyring too (`ai.mistral.vibe.oidc`, or
  `$VIBE_HOME/oidc_tokens.json` on a machine without one). A provider may
  instead name a `credential_command` that prints its credential.
- The agent runs its own tools (`bash`, `read_file`, `edit`, MCP tools through
  code mode), each command in a child process of its own. It does not forward
  terminal commands to the client, even when the client advertises ACP's
  `terminal` capability.

## High-level mapping to OAR

| Native concept or owner | Current OAR mapping |
| --- | --- |
| `VIBE_HOME`, `config.toml`, provider keys | `SessionOptions.env` (`VIBE_HOME`, `MISTRAL_API_KEY`, a provider's `api_key_env_var`, ...) or the environment OAR runs in. OAR writes nothing there. |
| `vibe-acp` process | The session's process. Its tool commands are children of it; OAR reads none of them, and ending it detaches the session. |
| Session | `Session.id` is the ACP session id; `resume` is ACP `session/load` (3.2.1 advertises neither `resume` nor a replay-free load; 3.2.3 advertises `resume` too), confirmed against `session/list` first. |
| Prompt | One ACP `session/prompt`, one turn. |
| Model | `SessionOptions.model` through the `model` config option (3.2.1 has no `session/set_model`); the answer must report it back (`ModelConfirmationError` otherwise). |
| Effort | `SessionOptions.effort` through the `thinking` config option (category `thought_level`), checked against the levels the target model advertises. |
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
`initialize` (2.5 to 3.3 s cold), `session/new` (~0.5 s) and the model and effort
switches. `requestTimeoutMs` is 30 s; the load bound stays at the shared 60 s.

A resume is `session/load`: 3.2.1 advertises `sessionCapabilities {list,
delete, fork, close}` without `resume` even though it answers `session/resume`,
and 3.2.3 advertises `resume` as well — OAR keeps loading, so the saved
conversation arrives on the stream and the cwd check below has a list to stand
on. `session/list` reports each session's `cwd`, so
`resumeKeepsSessionCwd` is declared: a resume naming another directory is
refused instead of guessing which directory the tools then use (3.2.1 accepts
the load without saying), and an id the completed list does not hold is
refused too (`ResumeCwdError`, reason `not_listed`), before `session/load` is
asked. A load that still answers `-32602` `Session not found: <id>` with
`data.session_id` is the adapter's `isResumeNotFound` (`SessionNotFoundError`).

`dispose` closes the session with the advertised `session/close` and then ends
the process. Close does not delete the saved session: a later load of the same
id still succeeds (probed 3.2.1), so the adapter does not declare
`detachOnDispose`.

### Prompt, queue and abort

One prompt is one turn. A second `session/prompt` while one runs is refused as
already running: `-32603 A turn is already running` on 3.2.1, `-31010 A prompt
is already running in this session` on 3.2.3. Neither ACP prompt queues nor
steers, so the session declares `steer: false` and OAR holds its own queue.

`session/cancel` ends the running turn with `stopReason: "cancelled"`;
measured at 18 to 19 ms while the agent waits on the model, and at ~1 s with a
`bash` command running, which the agent ended too (the process was gone a
second later, probed 3.2.1). OAR reports the turn as aborted by the host.
What Vibe does with a command that outlives its tool call was not measured,
and OAR reads no per-turn process tree, so `endTurnProcessesOnAbort` is
refused.

### Steering

The session has no `session.steer`, because `vibe-acp` forwards no steer: its
prompt waits for the turn to be idle and then refuses the overlap above. An
input the host sends mid-turn is therefore queued by OAR (`queue: { durable:
false }`) or, where the host asks for it in now, delivered by OAR's own
interrupt path (`deliver` with `{ when: "interrupt" }`: withdraw the held
inputs, abort the turn, send one merged prompt). That is interrupt semantics,
not steering, and the interrupt path has not been exercised against Vibe.

Vibe itself does steer — the capability is one layer below the ACP facade.
`vibe-app-server` advertises `turn/steer` and `session/turn/queue/steer`, and
`session/turn/enqueue` for its own prompt queue, among 213 methods (3.2.3,
`vibe/app_server/protocol.py`). Its client sends
`app_server/session/turn/steer` with `TurnSteerParams{session_id,
expected_turn_id, message_entry_id, idempotency_key, context_messages}`
(`mistralai/vibe/harness/app_server/session/client.py`), and a steer reaches
the running turn as a message whose source is `turn_steer`
(`vibe/app_server/_message_source.py`). None of that is visible over ACP:
declaring `steer` on an ACP session means either new surface in `vibe-acp`
upstream, or OAR driving `vibe-app-server` as a runtime of its own — neither is
a mapping this adapter can add.

Upstream has the request twice, both still open: mistralai/mistral-vibe#1542
(2026-11-16, the OpenBot maintainer) and #1894 (2026-12-15, with a 97-line
`vibe/acp/agent.py` implementation and 12 tests that its author did not submit
as a PR because that repository takes maintainer PRs). Both propose the
pre-standard `_session/steering` extension — `params {sessionId, prompt,
_meta?}`, answer `injected` / `startedNewTurn` / `promptRequired`, advertised as
`_meta.steering.supported` — which is the shape OAR already speaks for OpenCode
v2 ([`opencode/steering.ts`](../../packages/oar/src/runtimes/opencode/steering.ts)):
wiring it into this profile is those three hooks gated on the advertisement, not
new plumbing. 3.2.3's `_handle_ext_method` already dispatches `_`-prefixed
extensions (`_auth/status`, `_session/set_title`, …) and simply has no steering
case.

Probed on 3.2.3 with a scripted provider
([`experiments/vibe-acp-steer-probe.ts`](../../experiments/vibe-acp-steer-probe.ts),
2026-12-16): a prompt sent 400 ms into a 1.5 s turn answers `-31010` with that
message, the provider received exactly one request carrying only the first
prompt (so nothing of the second reached the running turn), and `session/steer`
and `turn/steer` on the same connection answer `-32601 Method not found`.
`initialize` advertises `sessionCapabilities {list, delete, fork, resume,
close}` — no steering surface, and it is the agent's own prompt guard that
refuses, not an ACP rule: devin and antigravity steer through exactly this
"another prompt mid-turn" route (`steerParams` in
[`devin/session.ts`](../../packages/oar/src/runtimes/devin/session.ts) and
[`antigravity/session.ts`](../../packages/oar/src/runtimes/antigravity/session.ts)).

### Models and effort

`session/new` carries a `model` config option whose options are the configured
model aliases, each with `_meta.thinking_levels`, and a `thinking` option in
ACP's `thought_level` category for the model in effect. For models a
`config.toml` defines, the list on each choice was the `thinking` menu Vibe
reported after switching to that model (probed with four narrowed sets,
including an empty one, which Vibe reads as `[off]`); models from Vibe's model
catalog were not switched to.

`listModels` opens one session and projects that menu: every entry reports its
own effort levels, and the model in effect is the default entry with the
`thinking` option's current value as its default effort.

Only an alias is accepted as `model`: an unlisted alias, a display name and a
model id all answer `-32602` `Unknown model: …`, which OAR reports as
`model_unavailable`.

**3.2.1 accepts any `thinking` value**, echoing it back and even adding it to
the model's advertised levels, so the shared echo confirmation cannot catch a
level Vibe never offered. The adapter therefore refuses an effort outside the
levels the *target* model advertises **before anything is switched**
(`UnsupportedOptionError` on `effort`), and again if the switch answer's menu
does not offer it. A model that advertises no level refuses every effort.

### Session MCP servers

`session/new.mcpServers` attaches both transports. A stdio entry
(`{name, command, args, env: [{name, value}]}`) is discovered before the first
turn, and the model sees it through the agent's own `search_tool_functions` as
`mcp_<server>.tool`. An http entry (`{type: "http", name, url, headers}`) needs
the agent's advertised `mcpCapabilities.http` (it is) and is discovered
likewise. `env` spelled as an object instead of ACP's name/value pairs attaches
nothing, silently, which is why the adapter only ever sends ACP's shape.

Credentials inside an entry (`env` or `headers`) are refused
(`mcpServerCredentials`), because Vibe keeps its own MCP descriptor cache and
logs under `$VIBE_HOME` and OAR has not verified that a credential stays out of
them.

### Authentication and environment

`authStatus` asks Vibe itself: `_auth/status`, the extension name that carries
ACP's `_` prefix (bare `auth/status` is `-32601`). 3.2.3 answers
`{authenticated, authState, signOutAvailable, customDomain,
customDomainLocked, configError}` on one short-lived `vibe-acp` process, with
no session, and `initialize` costs 2.5 to 3.3 s cold — hence a 30 s default
timeout and no `localOnly` declaration (the read starts a process). A build
that does not answer (3.2.1 has no such query) falls back to the local read
below, and a timeout does the same.

`authState` decides the status, and `authenticated` (Vibe's "the active
provider can be used") only qualifies it:

| `authState` | OAR |
| --- | --- |
| `cli_oidc`, `os_keyring` | `logged_in`, `account.credential: "account"`, `method` that state; `logged_out` when `authenticated` is false |
| `signed_out` | `logged_out` |
| `process_env`, `vibe_home_env_file` | `unknown` with a `configured` label naming where the key was found — presence, never a verified login, and no value is returned |
| `unsupported_provider` | `unknown`: a credential is present but Vibe will not sign that provider out, so it claims no login |
| `auth_not_required` | `unknown`: the active provider declares no credential, so there is no login state |
| another or absent | `unknown` with Vibe's own words |

`configError`, when reported, is appended to the `detail` — a fact in the
adapter's words, never a class of its own. `signOutAvailable` is read but not
used: sign-out is unwired. A stored sign-in survives as `cli_oidc` only for a
client declaring `auth-status-cli-oidc` in its initialize `_meta`, which OAR
does not, so a Vibe OIDC session is reported as `os_keyring`.

The local read, used when that query does not answer: `unknown` always, with a
`configured` label for each key variable it finds set (`environment:
MISTRAL_API_KEY`, `$VIBE_HOME/.env MISTRAL_API_KEY`, a provider's own
`api_key_env_var` likewise, or a provider's `credential_command`), and a
`detail` naming what is not set. A sign-in in the OS keyring is invisible
there, so nothing found is `unknown` as well, never `logged_out`.

`login` and `logout` are not implemented: `authenticate` would open the system
browser, and 3.2.1 advertises `agentCapabilities.auth.logout` without exposing
a status query to confirm the result.

`SessionOptions.env` reaches the agent and its tool subprocesses. An isolated
`HOME`, `VIBE_HOME` and `XDG_*` keep Vibe's own state and logs out of the
user's directories, which is what the scripted suites run with; nothing
sandboxes a tool command from reading them.

### Installation

`OAR_VIBE_BIN` pins a binary; otherwise `vibe-acp` is resolved on `PATH`, then
in uv's tool bin directories, in the order uv itself picks one (uv 0.11.26,
the release Vibe's installer pins): `UV_TOOL_BIN_DIR`, `XDG_BIN_HOME`,
`$XDG_DATA_HOME/../bin`, then `~/.local/bin`, which stays a last candidate for
an older uv. The identity check reads `--help` (`Run Mistral Vibe in ACP mode`)
and `--version` (`vibe-acp 3.2.1`). The `vibe` command sits in the same
directory.

`install` runs the vendor's script, `curl -fsSL https://mistral.ai/vibe/install.sh
| bash`: macOS and Linux only. When uv or Homebrew already holds
`mistral-vibe` it upgrades that; otherwise it installs `uv` when missing and
runs `uv tool install --force mistral-vibe` on a GIL Python 3.14. What it
writes (read from the script): uv's tool bin directory, `~/.local/bin` for uv
itself, and under `$XDG_DATA_HOME/uv` the `tools/mistral-vibe` tree plus the
managed `python` it seeds. On Windows Mistral documents the `uv tool install`
command instead.

### Updates

No `checkUpdate` and no `upgrade`. `vibe update` exists in 3.2.1, like
`--check-upgrade` ("Check for a Vibe update now, prompt to install it, and
exit"), but the release source it reads and its behaviour without a terminal
were not verified, so OAR names neither.

### Failures

A failed prompt is a JSON-RPC error, classified as follows (probed 3.2.1,
`-31001`'s two readings read from 3.2.3's source):

| Vibe's answer | OAR's failure |
| --- | --- |
| `-32000` `Missing API key for <provider> provider.` or `Invalid API key (from env var …)` | `auth` |
| `-31001` `Rate limit exceeded for <provider> (model: <model>).` | `rate_limited` |
| `-31001` `You're out of Vibe allowance.` with `data.reason: "usage_limit"`, plus `data.resetAt` when it names the date | `quota`, with that `resetsAt` |
| `-32603` `Server error '<status> …' for url … : <provider message>` | by the shared status rules: `provider` for a 500, `overloaded` for a 503 or 529 |

Vibe spends `-31001` on both a provider throttle and its own spent allowance,
and says which: 3.2.3 answers the allowance with `reason: "usage_limit"` (and
`resetAt`), which OAR reads as `quota` — its reset is the runtime's own
statement, never inferred from an account read. A provider 429 that Vibe
answers with the throttle wording is still `rate_limited` (advice: retry now),
as probed on 3.2.1. After one 401 the same
session reports every later failure as `The <provider> credential was
rejected. Update the API key and retry.` (`-32000`, still `auth`).

## Known gaps

- **Manual compaction** is unsupported, not untested: `/compact` as a prompt
  answers `{stopReason: "end_turn"}` in ~0.3 s with no `session/update` frame
  and no `usage`, so nothing proves completion.
- **Steering**: no ACP channel ([Steering](#steering)); the native one lives in
  `vibe-app-server`, which this adapter does not drive, and OAR holds its own
  queue.
- **Fork**: `session/fork` copied the conversation under a new id when the
  source was loaded in the same agent process (the copy's first request carried
  the source turn), but a closed or never-opened id answers `-32602 Session not
  found`: the source has to be loaded first, and that load replays its history
  into the copy's stream. `fork` stays refused until the adapter can open the
  source without that replay.
- **Tool activity**: Vibe's tool calls arrive as ACP `tool_call` updates titled
  `bash: <command>` with `_meta.tool_name`. OAR's shared ACP projection keeps
  them, but `classifyTool` has no Vibe table, so each reports `kind: "other"`
  with the command as its detail; the update carries stdout and stderr and no
  exit code (that is only in the result the model sees).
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
- **Account usage, skills, commands, tools**: no reader; OAR answers
  `unsupported`.
- **Sign-out**: `auth/signOut` exists as the same kind of extension on 3.2.3
  and reports `signOutAvailable`, but OAR wires no logout, so
  `logout` is unsupported. `vibe --setup` (or an API key) stays the sign-in
  route.
- **Subagent attribution**: opaque; child tool calls are not forwarded.
- **Windows**: the installer path, the executable name and the whole adapter
  are unverified there.

## Evidence and verification

- [`experiments/vibe-acp-probe.ts`](../../experiments/vibe-acp-probe.ts) and
  [`experiments/vibe-acp/README.md`](../../experiments/vibe-acp/README.md): the
  handshake, config recipe, turn frames, each model's levels against its menu,
  permission requests answered and cancelled, cancel with and without a tool
  command running, overlap answers, MCP discovery, provider failure classes,
  `/compact`, env delivery, `session/list`/`load`/`fork`/`close`/`delete`, the
  process tree and the `vibe` CLI's update commands, each with the frame that
  shows it. The probe only ever runs against the scripted provider, in its own
  `HOME` and `VIBE_HOME`.
- Source readings of `vibe-acp 3.2.3` (2026-12-16, Linux x64, the installed
  `uv tool`): `vibe/acp/exceptions.py` for the code table (`TURN_ALREADY_RUNNING
  = -31010`, `UsageLimitError` sharing `-31001` with `RateLimitError` and
  carrying `reason`/`resetAt`), `vibe/acp/agent.py` for the prompt's idle wait
  that ends in that refusal, and `vibe/app_server/{protocol,server}.py` plus
  `mistralai/vibe/harness/app_server/session/client.py` for the steering and
  prompt-queue surface ACP does not forward ([Steering](#steering)).
- [`experiments/vibe-acp-steer-probe.ts`](../../experiments/vibe-acp-steer-probe.ts):
  a mid-turn second prompt is refused `-31010` and never reaches the running
  turn's provider request, while `session/steer` and `turn/steer` answer
  `-32601` (3.2.3, Linux x64, 2026-12-16).
- `OAR_TEST=vibe-aimock pnpm vitest run sea-trial/vendor/vibe.vendor.test.ts`
  passes on 3.2.3 (7 tests, 2026-12-16): prompts, model and effort, cancel,
  MCP attachment, provider failure classes, a resume, and the login state read
  from `_auth/status` (an aimock provider Vibe will not sign out of answers
  `unsupported_provider`, which OAR reports as `unknown` with the provider
  label, never as a login).
- `OAR_TEST=vibe-aimock pnpm sea-trial`: the shared behavior suite passes
  (17 passed; `accountUsage` and the two steer cases skip because the runtime
  does not offer them, not because of its name).
- `OAR_TEST=vibe-aimock pnpm vitest run sea-trial/vendor/vibe.vendor.test.ts`:
  request content, model and the reasoning effort the provider receives, every
  model's levels and a switch to a second one, an unlisted level refused and an
  unknown model, cancel, stdio and http MCP attachment, provider failure
  classes, and a resume with both refusals.
- `OAR_COMMUNITY_TESTS=1 pnpm vitest run tests/community/vibe`: version
  reading, uv's tool bin directories and the install plan, declared refusals,
  failure readers, the effort check and model projection, the local credential
  read, and the session wire over a scripted `vibe-acp` (config options,
  refusals before any switch, a cancel, resume rules, `listModels` with
  redacted env secrets, the brand and the credential metadata).
- The CLI contract, run by hand against 3.2.1 with an isolated `HOME`/
  `VIBE_HOME` and an aimock provider: `oar installation vibe` reports 3.2.1;
  `oar models vibe` lists the configured model with `[off*,low,medium,high,max]`;
  `oar account status vibe` answers `status unknown` (`--json` adds the
  `configured` labels) — 3.2.1 has no status query, and on 3.2.3 the same
  command reads Vibe's own `_auth/status`; `oar run vibe` completes a turn (`[turn completed]`,
  `[runtime exited: 0]`), `--resume <id>` continues the saved session, and
  `--effort bogus` is refused with the model's levels.
