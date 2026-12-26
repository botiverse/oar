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

The original ACP evidence baseline is `vibe-acp 3.2.1`.
[Host approvals](#host-approvals) additionally require 3.2.9 or later and
confirmation from the running agent. Live observations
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
| Session | `Session.id` is the ACP session id; `resume` is ACP `session/load` (3.2.1 advertises `loadSession`, not `session/resume`), confirmed against `session/list` first. |
| Prompt | One ACP `session/prompt`, one turn. |
| Model | `SessionOptions.model` through the `model` config option (3.2.1 has no `session/set_model`); the answer must report it back (`ModelConfirmationError` otherwise). |
| Effort | `SessionOptions.effort` through the `thinking` config option (category `thought_level`), checked against the levels the target model advertises. |
| Usage | The prompt answer's `usage` (this turn's input/output tokens); context usage from `usage_update`'s `used`/`size`. |
| MCP servers | `SessionOptions.mcpServers` as ACP's `session/new.mcpServers`; stdio and http entries both attach. Their tools reach the model through the agent's own code mode, not as flat tools. |
| Permissions | By default OAR selects the widest allow on offer. Explicit [host approvals](#host-approvals) set Ask mode and hold or decline each ACP request. |
| Subagents | `capabilities.attribution: "opaque"`: subagent tool calls are not forwarded on this connection. |

`capabilities` are `{ queue: { durable: false }, attribution: "opaque" }`;
images follow the advertised prompt capability (accepted). The session has no
`steer` and no task stop.

## Capability details

### Open, resume and dispose

`session()` checks the declared refusals, then runs the shared ACP opening:
`initialize` (2.5 to 3.3 s cold), `session/new` (~0.5 s) and the model and effort
switches. `requestTimeoutMs` is 30 s; the load bound stays at the shared 60 s.

A resume is `session/load`, because 3.2.1 advertises `sessionCapabilities
{list, delete, fork, close}` without `resume` even though it answers
`session/resume`. `session/list` reports each session's `cwd`, so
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

One prompt is one turn. A second `session/prompt` while one runs is answered
`-32603 A turn is already running`: Vibe has no prompt queue and no steer
channel, so the session declares `steer: false` and OAR holds its own queue.

`session/cancel` ends the running turn with `stopReason: "cancelled"`;
measured at 18 to 19 ms while the agent waits on the model, and at ~1 s with a
`bash` command running, which the agent ended too (the process was gone a
second later, probed 3.2.1). OAR reports the turn as aborted by the host.
What Vibe does with a command that outlives its tool call was not measured,
and OAR reads no per-turn process tree, so `endTurnProcessesOnAbort` is
refused.

### Host approvals

Set `SessionOptions.approvals` to `"host"` to decide individual requests
or `"decline"` to reject them automatically. Supply it again on resume.
An executable reporting a version below 3.2.9 or no usable version
refuses either option before launching. `nativePermissions: "inherit"`
and custom launch arguments remain unsupported.

Vibe has two independent ways to skip the callback. In a 3.2.9 session
with `bypass_tool_permissions = true`, switching from `auto-approve`
to `ask` through ACP reported success but a `write_file` still ran
without asking. For either explicit option, OAR sets these values in
the child environment, overriding inherited and session values regardless
of spelling or case.

| Child setting | Value |
| --- | --- |
| `VIBE_ENABLE_AUTO_APPROVE` | `false` |
| `VIBE_BYPASS_TOOL_PERMISSIONS` | `false` |
| `VIBE_DEFAULT_APPROVAL_POLICY` | `ask` |

On `session/new` and `session/load`, OAR checks the active mode and the
available policies in both `modes` and `configOptions`. Disabling automatic
approval removes `auto-approve` from both menus. After any model and
thinking changes, OAR requests `session/set_config_option` for `mode=ask`
and checks the returned selector again. The open fails if the agent still
offers `auto-approve`, omits Ask, or gives inconsistent reports.
OAR leaves the user's `config.toml` untouched.

In `"host"` mode, call `approvalOf(record.body.type, record.body.native)`
on a native permission request. Vibe may send just a `toolCallId` for the
root tool. Match it to the `tool_call` update in the same session for the
title and proposed change. Pass the **request ID** to `session.answerApproval`.
The first native request can have ID zero.

- `allow_once` selects the unique one-time grant. `reject` selects
  `reject_once`. `cancel` returns the ACP cancelled outcome.
- Use `{ kind: "option", optionId }` only for a specific offered choice.
  A standing grant can affect subsequent operations. Unsupported choices
  leave the request pending.
- `"decline"` selects a unique one-time rejection or cancels, and exposes
  no answer control. A tool denial can still end in a completed turn.

These controls apply when Vibe requests permission. Native per-tool
rules can allow or deny operations before a callback. Omitting `approvals`
leaves the native settings in place and preserves OAR's automatic answer.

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

### Background agents

On vibe-acp 3.2.9 the model calls `tools.agents.spawn` through
`run_typescript`. ACP sends an in-progress tool call, then reports the
child on completion. OAR reads one background agent `task_started` on the
successful call with `_meta.tool_name: "agents.spawn"`,
`_meta.effect_kind: "subagent"` and a nonempty `_meta.child_session_id`.
The tool call ID identifies the task. Metadata fields `agent` and `task`
supply the subagent type and description. A refused spawn, an MCP tool and
`agents.list` do not establish a child. Child activity remains opaque.
The child can finish without any corresponding ACP task end.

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

3.2.1 has **no auth status query**: ACP `auth/status` answers `-32601`, and
`initialize` offers `browser-auth` only when no key is configured. `authStatus`
is therefore a local read (`localOnly`), and it never says `logged_in`: a
present key says nothing about whether the provider accepts it. It answers
`unknown` always, with a `configured` label for each key variable it finds set
(`environment: MISTRAL_API_KEY`, `$VIBE_HOME/.env MISTRAL_API_KEY`, a
provider's own `api_key_env_var` likewise, or a provider's
`credential_command`), and a `detail` naming what is not set. A sign-in in the
OS keyring is invisible to OAR, so nothing found is `unknown` as well, never
`logged_out`.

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

A failed prompt is a JSON-RPC error, classified as follows (probed 3.2.1):

| Vibe's answer | OAR's failure |
| --- | --- |
| `-32000` `Missing API key for <provider> provider.` or `Invalid API key (from env var …)` | `auth` |
| `-31001` `Rate limit exceeded for <provider> (model: <model>).` | `rate_limited` |
| `-32603` `Server error '<status> …' for url … : <provider message>` | by the shared status rules: `provider` for a 500, `overloaded` for a 503 or 529 |

Vibe reports an `insufficient_quota` 429 with the same `-31001` as a
throttle, so OAR reports quota exhaustion as `rate_limited` (advice: retry
now) rather than inventing a class Vibe never sends. After one 401 the same
session reports every later failure as `The <provider> credential was
rejected. Update the API key and retry.` (`-32000`, still `auth`).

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
- **Subagent attribution**: opaque; child tool calls are not forwarded.
- **Windows**: the installer path, the executable name and the whole adapter
  are unverified there.

## Evidence and verification

- Windows x64, 2026-12-25, `vibe-acp 3.2.9` with a local scripted model.
  The [approval vendor suite](../../sea-trial/vendor/vibe-approvals.vendor.test.ts)
  starts with saved and environment bypass settings. It checks file contents
  after a one-time grant, rejection, cancellation and abort, resumes both
  host-controlled and unattended sessions, and checks the original config
  and a fresh session. Run it with
  `OAR_TEST=vibe-aimock pnpm exec vitest run sea-trial/vendor/vibe-approvals.vendor.test.ts`.
  The [wire tests](../../tests/community/vibe/approval-wire.test.ts)
  exercise request zero, the order of model, thinking and policy changes,
  and refusal when the peer ignores the override or returns stale state.

- [`experiments/vibe-acp-probe.ts`](../../experiments/vibe-acp-probe.ts) and
  [`experiments/vibe-acp/README.md`](../../experiments/vibe-acp/README.md): the
  handshake, config recipe, turn frames, each model's levels against its menu,
  permission requests answered and cancelled, cancel with and without a tool
  command running, overlap answers, MCP discovery, provider failure classes,
  `/compact`, env delivery, `session/list`/`load`/`fork`/`close`/`delete`, the
  process tree and the `vibe` CLI's update commands, each with the frame that
  shows it. The probe only ever runs against the scripted provider, in its own
  `HOME` and `VIBE_HOME`.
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
  `configured` labels); `oar run vibe` completes a turn (`[turn completed]`,
  `[runtime exited: 0]`), `--resume <id>` continues the saved session, and
  `--effort bogus` is refused with the model's levels.
