# oi

**Community runtime**, maintained by [@wey-gu](https://github.com/wey-gu).
Verified against the real `oi rpc` with a scripted model provider, including
the shared behavior suite and approval checks on Windows x64. Built-in
provider APIs and Codex or Grok subscriptions remain unverified.

It lives in `packages/oar/src/community/oi/` and is exported from
`@botiverse/oar/community`, not `defaultRuntimes`; a host adds it with
`createRuntimeRegistry([...defaultRuntimes.list(), createOiRuntime()])`.
The `oar` CLI includes it. The scripted unit tests are in
`tests/community/oi/`; set `OAR_COMMUNITY_TESTS=1` to include them in a
local unit run.

Evidence baseline: oi 0.1.22 (`oi-darwin-arm64` from the official release)
and native source [`egoist/oi`](https://github.com/egoist/oi) at
`dafb92ae`, read-only, with its integration guide
([docs/integrations.md](https://github.com/egoist/oi/blob/main/docs/integrations.md)).
Versions are evidence baselines, not a support range.

## Native concepts and calling interfaces

oi is a coding agent written in Zig: a terminal UI, one-shot runs
(`oi -p`), an HTTP server (`oi serve`) with a web UI, and an ACP agent
(`oi rpc`). Its config lives in `~/.config/oi` (or `$XDG_CONFIG_HOME/oi`),
with a project's `.oi/config.json` on top; sessions live in
`~/.local/share/oi` (or `$XDG_DATA_HOME/oi`).

- A **model** is `provider/model`. Anthropic, OpenAI, Google, DeepSeek,
  OpenCode Zen, OpenRouter, Ollama and LM Studio are built in; other
  providers come from oi's catalog or a custom provider in `config.json`.
  Keys come from config, the provider's usual environment variable, or the
  OS keychain (`oi secret set`); `oi login codex` and `oi login grok` use a
  subscription instead.
- A **permission mode** is `auto` (a reviewer model checks risky calls, the
  default), `ask`, `yolo` or `read-only`. Deny rules hold in every mode.
  Picking a mode in oi's UI saves it to config; the `--yolo` flag holds for
  one process only.
- oi reads `AGENTS.md` from the workspace and `~/.config/oi`, the MCP
  servers in `mcp.json`, skills, plugins and hooks.

`oi rpc` speaks ACP v2 and v1 over stdio and answers in the version the
client asks for. OAR asks for v1. Each session runs one prompt at a time;
saved sessions are listed by `session/list` and resumable from any process.

## High-level mapping to OAR

| Native concept or owner | Current OAR mapping |
| --- | --- |
| Config, keys, sessions | `SessionOptions.env` (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `OI_MODEL`, `ANTHROPIC_API_KEY`, ...), or the environment OAR runs in. OAR writes nothing of its own there. |
| `oi rpc --yolo` | The default launch. Both `nativePermissions: "inherit"` and explicit `approvals` omit this flag. Only explicit approvals also set the process mode. |
| ACP `session/request_permission` | [Host approvals](#host-approvals) hold or decline the request. Without explicit approvals, the default prefers `allow_always`, then `allow_once`. With [inherited permissions](../spec/runtime-matrix.md#native-permissions) alone OAR selects only an unambiguous `reject_once`. Both automatic paths return `cancelled` when no suitable option exists. |
| `oi rpc --no-save` | `ephemeral: true`: the process keeps its sessions in memory and writes no session or prompt history. |
| Session | `Session.id` is the ACP session id; `resume` is ACP `session/resume`. |
| Prompt | One ACP `session/prompt`, one turn. |
| Model | `SessionOptions.model` through the `model` config option, read back from the answer. |
| Effort | Refused; see [Models and effort](#models-and-effort). |
| Usage | Context usage from `usage_update`; the prompt answer carries no token usage. |
| Subagents | `capabilities.attribution: "opaque"`: without the client's `subagents` capability, oi reports a sub-agent only through the parent's `agent` tool call. |

`capabilities` are `{ queue: { durable: false }, attribution: "opaque" }`;
images follow the server's advertised prompt capabilities. The session has
no `steer` and no task stop.

## Capability details

### Open, resume and dispose

`session()` checks the declared refusals, then runs the shared ACP opening:
`initialize`, `session/new` (or `session/resume`), then any explicit model
and approval settings in that order.
Setting the model over ACP changes only that session; oi's config is not
written (probed).

A resume that names another cwd still runs in the session's own directory
(probed: the shell ran in the original one), so OAR resumes a session only
in the cwd `session/list` reports for it, and refuses a resume that names
another before sending it (`ResumeCwdError`). An id `session/list` does not
report is refused the same way. A listed session that is gone by the time
OAR resumes it is oi's `-32002 unknown or inactive session`, reported as
`SessionNotFoundError`.
`session/close` ends this connection's session and leaves the saved one
resumable, so `dispose()` sends it. Session MCP servers are given again on
resume.

An ephemeral session lives in one `oi rpc --no-save` process's memory; it is
gone when the session is disposed and never listed (probed: nothing under
the data directory names it). `ephemeral` with `resume` is refused before
launch.

### Host approvals

With oi `>= 0.1.22`, pass `approvals: "host"` or `approvals: "decline"`
on each open, including resume. Older and unreported versions refuse the
option before launch. On a supported version OAR omits `--yolo` and uses
`session/set_config_option` to set `mode` to `ask` in the session's own
process. An existing `read-only` mode stays `read-only`. This also applies
with `nativePermissions: "inherit"` and in an ephemeral process.

OAR checks the mode selector on open and requires the setter reply to
confirm the requested selection. Missing, ambiguous or contradictory
evidence fails the open before the first prompt. The setter leaves
`config.json` unchanged. Omitting `approvals` preserves the previous
launch policy, including a saved `yolo` mode when inheriting permissions.

- `"host"` leaves each ACP permission request open. Pass its OAR request
  ID to `session.answerApproval`. On a write, `allow_once` selects `allow`,
  `reject` selects `reject`, and `cancel` returns ACP `cancelled`. The
  explicit native choice `{ kind: "option", optionId: "always" }` can save
  a standing grant when offered. Inspect the options on each request.
- `"decline"` selects a unique one-time rejection or cancels. It exposes
  no `answerApproval` method. A rejected tool can still be followed by
  a successful model response, so check the tool result separately.

oi can send only a tool call ID in `session/request_permission`. Match
`approvalOf(type, native)?.action.toolCallId` to the pending `tool_call`
update in the same session and turn to inspect the proposed action. Either
record can arrive first. If you cannot establish which action is pending,
reject or cancel the request.

**Existing native rules still apply.** These options govern requests oi
sends to OAR. A saved `edit(*)` allow rule can permit a write even with
`"decline"`, without producing any request. A deny rule can block a write
before the host sees it. Check the effective user and project configuration
before relying on approval prompts for a particular tool.

### Prompt, queue and abort

Input given during a turn is held by OAR and sent when the turn ends
(`queue.durable: false`). oi has no steer. `abort` is ACP `session/cancel`.

### Failures

A failed turn is a JSON-RPC `-32603` error whose message is oi's own words.
For a provider's HTTP error that message is `HTTP <status>: <message>`, the
message being the provider's error message rather than its body. The
adapter reports the status and classifies it: a 401 is `auth`; a message
that names a context overflow, a quota or billing gives that class;
otherwise the status decides (a 429 is `rate_limited`, a 5xx `provider` or
`overloaded`). A message without a status is classified from its words.

oi keeps a failed turn's input in the session: the next prompt is joined to
it in one user message (probed), so the model sees both.

### Models and effort

The `model` option takes any `provider/model` id and answers with the full
option list; a model the provider does not have fails the first turn with
the provider's error.

`effort` is refused. oi fits a requested level to the levels the selected
model accepts, without saying so: a level the model does not list runs as
the nearest lower one it does, a model without reasoning sends none, and
the `effort` option still reads back the level that was asked for (probed:
`max` was asked, `high` sent). OAR cannot confirm the level a turn runs, so
it cannot keep its rule that a requested effort runs exactly or the open
fails. Set effort in oi's config instead. If oi reported the applied level,
or listed each model's levels over ACP, the adapter could pass it through.
`listModels` is unsupported: oi lists models only in a session's config
options and its `_oi/models` extension, neither of which carries effort
levels.

### Session MCP servers

OAR accepts credential-free stdio and HTTP entries; oi refuses SSE. oi
starts a server the first time one of its tools is needed and loads MCP
tools through its `tool_search` tool: the model searches, and the tool it
found (`mcp__<server>__<tool>`) is callable on its next request (probed with
a stdio echo server). Entries with `env` or `headers` are refused
(`mcpServerCredentials`) because their isolation is unverified. The servers
in oi's own `mcp.json` files serve the session too.

### Authentication and environment

OAR has no login or account usage for oi. oi signs in with a provider's
environment variable (such as `ANTHROPIC_API_KEY`), a key in its config or
keychain, or `oi login codex` / `oi login grok` for a subscription; each
reaches oi through `SessionOptions.env`, the environment OAR runs in, or
oi's own files. `OI_KEYCHAIN_FILE` replaces the OS keychain with a file, for
hosts without one. `oi rpc` does not update itself.

### Installation

`oi` on `PATH` (or `OAR_OI_BIN`), else `$OI_INSTALL_DIR/oi` or
`~/.local/bin/oi` (`%LOCALAPPDATA%\Programs\oi\oi.exe` on Windows), where
the installers put it, for hosts that do not have that folder on `PATH`.
Its `oi rpc --help` must list the ACP agent and the `--no-save` flag.
`oar install oi` runs `curl -fsSL https://oi.egoist.dev/install.sh | sh` on
macOS and Linux, which checks the release binary against its checksums and
moves it into `~/.local/bin` (or `OI_INSTALL_DIR`) without prompting. There
is no Intel macOS build. On Windows, `oar install oi` shows egoist's
PowerShell line instead of running it.

## Known gaps

- **Refused options**: the list and each reason are in
  [options.ts](../../packages/oar/src/community/oi/options.ts).
  `appendSystemPrompt` and `systemPrompt` are refused: oi has no
  instruction channel over ACP. `launchArgs` are refused: the adapter owns
  `--yolo` and `--no-save`, and `OI_MODEL` or `SessionOptions.model` picks
  the model.
- **Effort** is refused until oi reports the level it runs.
- **Manual compaction**: oi compacts on a `/compact` prompt, but answers it
  like any prompt and sends no compaction marker OAR could settle on; not
  wired.
- **No turn token usage**: the prompt answer carries none.
- **No login, account usage, model listing, update check or session
  listing** through OAR.
- **No CI job**: no CI runner installs `oi`; the behavior suite is a local
  run.

## Evidence and verification

- Windows x64 oi 0.1.22, 2026-12-25, against a local scripted provider.
  The [vendor tests](../../sea-trial/vendor/oi-approvals.vendor.test.ts)
  check file contents and saved settings across approval, rejection,
  cancellation, abort, resume, ephemeral sessions, read-only mode and
  existing allow and deny rules. Run with `OAR_TEST=oi-aimock pnpm exec
  vitest run sea-trial/vendor/oi-approvals.vendor.test.ts`. The shared
  behavior suite passed 16 cases and skipped five undeclared capabilities.
  The [scripted peer](../../tests/community/oi/oi-approval-open.test.ts)
  checks wire order and failed opens. The [adapter tests](../../tests/community/oi/oi-approvals.test.ts)
  cover version checks and malformed mode reports.
- Linux x64 oi 0.1.22 against aimock, 2026-12-14, with a fresh home per
  session. The default `bash` call wrote a file in a temporary directory
  without an ACP permission request. With `nativePermissions: "inherit"`,
  oi requested permission, OAR selected `reject_once` and the file stayed
  absent. The tool failed and the model completed the turn. The
  [ACP peer tests](../../tests/acp/acp-permissions.test.ts) also cover
  requests without a one-time rejection.
- Raw ACP probe, 2026-12-10, against aimock: `initialize` capabilities, the
  config options, a shell tool turn, a provider 400, `session/list`,
  `session/close` then `session/resume` in another cwd, resume of an unknown
  id, `--no-save` and a later `session/list`, an effort above the model's
  levels, and that setting the model leaves `config.json` unchanged.
- Shared behavior suite: `OAR_TEST=oi-aimock pnpm sea-trial` (a fresh home
  whose `config.json` has one provider pointed at aimock, needs `oi`
  installed), 2026-12-10: 16 passed, 4 skipped for capabilities oi does not
  have through OAR (account usage, steer twice, model listing).
- The library against aimock, 2026-12-10: a shell tool writing a file in
  the session's cwd; a stdio echo MCP server's tool found through
  `tool_search` and called; a provider 400 reported as failed with status
  400; a resume after `dispose()` with the history sent again; a resume in
  another cwd refused; effort and an MCP entry with `env` refused; an
  ephemeral session that completes a turn, leaves no files and cannot be
  resumed; and a failed turn's input joined to the next prompt.
- Unit tests: [session](../../tests/community/oi/oi-session.test.ts) for
  the version reader, the installers' executable found off `PATH`, the
  install line, the permission and storage flags, the effort and ephemeral
  refusals, the resume rule, failure classification and the brand.
