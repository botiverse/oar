# fx

**Community runtime**, maintained by [@wey-gu](https://github.com/wey-gu).
Verified against the real `fx acp` with a scripted model provider (the
shared behavior suite, a raw ACP probe and library checks), 2026-12-10; not
yet against AI Gateway, a Codex or Grok subscription, or Google.

It lives in `packages/oar/src/community/fx/` and is exported from
`@botiverse/oar/community`, not `defaultRuntimes`; a host adds it with
`createRuntimeRegistry([...defaultRuntimes.list(), createFxRuntime()])`.
The `oar` CLI includes it. The scripted unit tests are in
`tests/community/fx/`; set `OAR_COMMUNITY_TESTS=1` to include them in a
local unit run.

Evidence baseline: fx 0.0.20 (`fx-macos-aarch64` from the official release)
and native source [`vercel-labs/fx`](https://github.com/vercel-labs/fx) at
`e5583bec`, read-only, with its ACP reference
([fx.sh/docs/using-fx/acp](https://fx.sh/docs/using-fx/acp)). Versions are
evidence baselines, not a support range.

## Native concepts and calling interfaces

fx is Vercel Labs' coding agent: a terminal app, a JavaScript library
(libfx) and an ACP server (`fx acp`). Its state lives in `~/.fx`, or
`FX_HOME` when set: `settings.json`, saved logins and `sessions/`.

- A **provider** is AI Gateway (`gateway`), `google`, a Codex or Grok
  subscription (`codex`, `grok`), or a custom connection the user adds under
  `providers` in `settings.json` (OpenAI chat completions, OpenAI responses
  or Anthropic messages). `FX_PROVIDER` and `FX_MODEL` override the saved
  choice for one process.
- A **permission mode** is `ask`, `auto` (an automatic safety review) or
  `full-access`. A mode changed over ACP is saved to `settings.json` for
  every later fx; the `--permission-mode` flag holds for one process only.
- fx reads the project's instructions (`AGENTS.md` and the like), its
  approved `.mcp.json` servers, and hooks.

`fx acp` serves ACP v1 over stdio. Each connection runs one session and one
prompt at a time; every session it creates is saved, listed by
`session/list` and resumable from any process. OAR uses this server.

## High-level mapping to OAR

| Native concept or owner | Current OAR mapping |
| --- | --- |
| `FX_HOME`, provider, keys | `SessionOptions.env` (`FX_HOME`, `FX_PROVIDER`, `AI_GATEWAY_API_KEY`, ...), or the environment OAR runs in. OAR writes nothing of its own there. |
| `fx acp --permission-mode full-access` | The session's process. `nativePermissions: "inherit"` starts `fx acp` without the flag, so fx's saved mode applies. |
| ACP `session/request_permission` | If a request reaches OAR, the default prefers `allow_always`, then `allow_once`. With [inherited permissions](../spec/runtime-matrix.md#native-permissions) OAR selects only an unambiguous `reject_once`. Both paths return `cancelled` when no suitable option exists. |
| Session | `Session.id` is the ACP session id; `resume` is ACP `session/resume`. |
| Prompt | One ACP `session/prompt`, one turn. |
| Steer | A text `session/prompt` with `_meta.fx.steer: true`, when `initialize` advertises `_meta.fx.steering`. |
| Model | `SessionOptions.model` through the `model` config option, read back from the answer. |
| Effort | `SessionOptions.effort` through the `effort` config option (category `thought_level`). |
| Instructions | `SessionOptions.appendSystemPrompt` as `_meta.fx.systemPrompt` on `session/new`. |
| Usage | The prompt answer's `usage` (every model call of the turn); context usage from `usage_update`. |
| Subagents | `capabilities.attribution: "opaque"`: fx's subagents run inside its `subagent` tool call. |

`capabilities` are `{ queue: { durable: false }, attribution: "opaque" }`;
images follow the server's advertised prompt capabilities. The session has
`steer` when fx advertises it (0.0.20 does), and no task stop.

## Capability details

### Open, resume and dispose

`session()` checks the declared refusals, then runs the shared ACP opening:
`initialize`, `session/new` (or `session/resume`) and the model and effort
settings. fx's `initialize` needs a usable provider: with none (no key, no
login, no custom connection) it fails, and the open fails with it.

A resume that names another cwd moves the session there: fx reopens it in
the new directory and its tools run there (probed). An unknown id is fx's
`-32602 Session not found`, reported as `SessionNotFoundError`.
`session/close` ends this connection's session and leaves the saved one
resumable, so `dispose()` sends it. Session MCP servers are given again on
resume.

### Prompt, steer, queue and abort

Input given during a turn is held by OAR and sent when the turn ends
(`queue.durable: false`). `steer` sends the text as a prompt with
`_meta.fx.steer: true`; fx adds it to the running turn at its next model
boundary, and the steer's answer arrives when that turn ends. A steer the
turn ended before taking fails with `-32600`, and OAR reports it dropped.
`abort` is ACP `session/cancel`.

### Failures

fx ends a failed turn it leaves out of its history with stop reason
`refusal`, after one agent message that says why. The generic ACP reading
of `refusal` is a model declining, so this adapter reads that message
instead: `HTTP <status>: <body>`, fx's report of a provider's HTTP error,
gives the status and the class (by the body's error code, else the status;
a 401 is `auth`); fx's content-filter message is `model_refused`; any
other message is classified from its words; no message is `unknown`. A
failed turn fx keeps in its history ends with `end_turn` and reads as
completed. Model requests that fail with a server error are retried by fx
itself (with backoff, reported in `session_info_update`) before the turn
ends.

### Models and effort

The `model` option lists the active provider's models. On a custom
connection fx takes any model id the client sets and sends it to the
server, which decides whether it exists; the answer reads back the id as
set, and an unknown model fails the first turn with the server's error. The
`effort` levels are the model's own (for a custom connection, its
`reasoning_efforts`); a level the model does not offer is refused at open.
Provider, model and effort are saved with the session and restored on
resume. `listModels` is unsupported: fx lists models only in a session's
config options.

### Instructions

`appendSystemPrompt` goes to `session/new` as `_meta.fx.systemPrompt` (one
text block, at most 64 KiB, not blank); fx places it after its own system
prompt and saves it with the session. A resume restores the saved
instructions and ignores new ones (probed), so `appendSystemPrompt` on a
resume is refused; omit it to keep the saved ones. `systemPrompt` is
refused: fx supports append mode only.

### Session MCP servers

OAR accepts credential-free stdio and HTTP entries. fx needs an absolute
`command` for a stdio entry and an HTTPS or loopback URL for an HTTP one,
and refuses the open otherwise; it does not take SSE. The model sees each
tool as `mcp_<server>_<tool>` on every turn. Entries with `env` or
`headers` are refused (`mcpServerCredentials`) because their isolation is
unverified. Profile servers from `~/.fx/mcp.json` are not included; the
project's approved `.mcp.json` servers are.

### Authentication and environment

OAR has no login or account usage for fx. fx signs in with
`AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN` or `fx login vercel`, `GEMINI_API_KEY`, `fx login`
for a subscription, or a custom connection's own auth; each reaches fx
through `SessionOptions.env`, the environment OAR runs in, or `FX_HOME`.

### Installation

`fx` on `PATH` (or `OAR_FX_BIN`), else `$FX_INSTALL_DIR/fx` or
`~/.local/bin/fx`, where the installer puts it, for hosts that do not have
that folder on `PATH`. Its `fx acp --help` must describe the ACP server and
its `--permission-mode` flag. `oar install fx` runs
`curl -fsSL https://fx.sh/setup.sh | bash`, which downloads the release for
this platform into `~/.local/bin` (or `FX_INSTALL_DIR`) without prompting.
fx publishes macOS and Linux builds only.

## Known gaps

- **Refused options**: the list and each reason are in
  [options.ts](../../packages/oar/src/community/fx/options.ts).
  `launchArgs` are refused: the adapter owns `--permission-mode`, and the
  other flags (`--provider`, `--model`, `--effort`, the speed flags) have
  env or session-option equivalents.
- **Manual compaction**: fx compacts on a `/compact` prompt, but answers it
  like any prompt and sends no compaction marker OAR could settle on; not
  wired.
- **Failed turns fx keeps** end with `end_turn` and read as completed; only
  the ones fx leaves out of its history are reported as failed.
- **No login, account usage, model listing, update check or session
  listing** through OAR.
- **No CI job**: no CI runner installs `fx`; the behavior suite is a local
  run.

## Evidence and verification

- Linux x64 fx 0.0.20 against aimock, 2026-12-14, with a fresh home per
  session. The default `shell` call wrote a file in a temporary directory
  without an ACP permission request. With `nativePermissions: "inherit"`,
  fx requested permission, OAR selected `reject_once` and the file stayed
  absent. The tool failed and the model completed the turn. The
  [ACP peer tests](../../tests/acp/acp-permissions.test.ts) also cover
  requests without a one-time rejection.
- Raw ACP probe, 2026-12-10, against aimock: `initialize` capabilities, the
  config options, a shell tool turn, a provider 400 and 500, `session/list`,
  `session/close` then `session/resume` in another cwd, resume of an unknown
  id, `_meta.fx.systemPrompt` on `session/new` and on a resume, the default
  permission mode without the flag, and an unknown model id.
- Shared behavior suite: `OAR_TEST=fx-aimock pnpm sea-trial` (a fresh
  `FX_HOME` with one custom connection pointed at aimock, needs `fx`
  installed), 2026-12-10: 18 passed, 2 skipped for capabilities fx does not
  have through OAR (account usage, model listing).
- The library against aimock, 2026-12-10: appended instructions in the
  provider's system prompt, effort `low` in the request, a provider 400
  reported as failed `provider` with status 400, an unknown resume id as
  `SessionNotFoundError`, a shell tool writing a file in the session's cwd,
  a stdio echo MCP server's tool called, a resume after `dispose()`, and an
  MCP entry with `env` refused.
- Unit tests: [session](../../tests/community/fx/fx-session.test.ts) for
  the version reader, the installer's executable found off `PATH`, the
  install line, the permission flag, instructions on open and resume,
  steering, the resume rule, token usage, failure classification and the
  brand.
