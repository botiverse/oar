# MiniMax Code

**Community runtime**, maintained by [@wey-gu](https://github.com/wey-gu).
Not yet verified against the real `mcode acp` during adapter development: the
adapter and docs are read from the native source (`MiniMax-AI/minimax-code`
0.8.5) and the official quick-start docs, with no `mcode` process started.

It lives in `packages/oar/src/community/minimax-code/` and is exported from
`@botiverse/oar/community`, not `defaultRuntimes`; a host adds it with
`createRuntimeRegistry([...defaultRuntimes.list(), createMiniMaxCodeRuntime()])`.

Evidence baseline: `mcode` 0.8.5 (`@minimax-ai/code` latest 0.8.7),
`@agentclientprotocol/sdk` 1.3.0, and native source
[`MiniMax-AI/minimax-code`](https://github.com/MiniMax-AI/minimax-code) at 0.8.5.
Versions are evidence baselines, not a support range.

## Native concepts and calling interfaces

MiniMax Code is an open-source agentic coding CLI (`mcode [prompt]` interactive
TUI, `mcode exec [prompt]` headless, TypeScript and Python SDKs, and an ACP
server). Its state lives in a per-profile data directory
(`~/.minimax-code` default, `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR` override,
`~/.minimax-code-<profile>` under `--profile` / `MINIMAX_PROFILE`): the config
file, and the sessions every ACP resume reopens.

- A **model** is `provider:model` (for example `minimax/minimax-m4`).
  `BUB_MODEL`-style env selects the default; SessionOptions.model lists those
  ids plus the provider's model listing. `effort` is the `thinkingEffort`
  config option (category `thought_level`); its levels vary by model.
- Region is a data-dir profile, not a runtime variant: `MINIMAX_PROFILE`
  (default profile: the Hong Kong/global account) and `MCODE_PROVIDER_API_KEY`
  (BYOK key) in SessionOptions.env. One runtime serves both regions.
- Tools run behind the agent's own permission modes; the ACP surface exposes a
  `permissionMode` config option, which OAR does not map (YOLO default).

`mcode acp` comes from the TUI package. It serves ACP v1 over stdio for one
client connection and keeps an index of its sessions in the data directory;
each session's history is persisted and reopened by `session/resume` or
`session/load`. OAR uses this server.

## High-level mapping to OAR

| Native concept or owner | Current OAR mapping |
| --- | --- |
| Data dir / profile (`MINIMAX_PROFILE`), keys (`MCODE_PROVIDER_API_KEY`) | `SessionOptions.env`, or the environment OAR runs in. OAR writes nothing of its own there. |
| `mcode acp` process | The session's process; ending it detaches the session. |
| Session | `Session.id` is the ACP session id; `resume` is ACP `session/resume`, confirmed against `session/list` first. |
| Prompt | One ACP `session/prompt`, one turn. |
| Model | `SessionOptions.model` through the `session/set_model` request (`model` config option). |
| Effort | `SessionOptions.effort` through the `thinkingEffort` config option (category `thought_level`). |
| Usage | The prompt answer's `usage` (input and output tokens of the turn); context usage from `usage_update`. |
| Subagents | `capabilities.attribution: "opaque"`: no native subagent mapping is read. |

`capabilities` are `{ queue: { durable: false }, attribution: "opaque" }`;
images follow the server's advertised prompt capabilities (accepted). The
session has no `steer` and no task stop.

## Capability details

### Open, resume and dispose

`session()` checks the declared refusals, then runs the shared ACP opening:
`initialize`, `session/new` (or `session/resume`) and the model and effort
settings. `session/new` and `session/resume` list the provider's models, so the
open's request timeout is 30 seconds.

MiniMax Code lists sessions per workspace (`session/list` with `cwd`). The
profile sets `resumeKeepsSessionCwd`: before resuming, OAR reads
`session/list` and refuses (`ResumeCwdError`) an id that is not listed or a cwd
other than the listed one. A listed session resumed in its own cwd keeps its
history, model and effort.

MiniMax Code advertises `session/close`, but `close` ends the attachment (and
clears the session's MCP servers). The profile sets `detachOnDispose`, so
`dispose()` ends the `mcode acp` process without it and the session stays
listed.

### Prompt, queue and abort

MiniMax Code queues a prompt sent during a turn and answers it after that turn,
but input given during a turn is held by OAR and sent when the turn ends
(`queue.durable: false`). `abort` is ACP `session/cancel`; the turn ends with
stop reason `cancelled`, and the next turn works.

### Models and effort

The `model` option lists `provider:model` ids (managed, API-key and BYOK
providers); forced variants shape the selectable ids. An id it does not list is
refused by MiniMax Code and surfaces as `model_unavailable`. Effort levels are
the selected model's `thinkingEffort` options, whose support depends on the
model. Both settings are stored with the session. `listModels` is unsupported:
MiniMax Code has no model listing outside a session's config options.

### Session MCP servers

OAR accepts credential-free stdio and HTTP entries; `mcode acp` binds the
entries to that session only, in memory. Entries with `env` or `headers` are
refused (`mcpServerCredentials`) because their isolation is unverified.

### Authentication and environment

OAR has no login or account usage for MiniMax Code. A key reaches MiniMax Code
through the environment: `SessionOptions.env`, the environment OAR runs in,
or the data-dir config. `mcode login` sets the managed account up
interactively. Failures are standard ACP errors: an unconfigured account reads
`auth`, and a model the provider does not list reads `model_unavailable`.

### Installation

`mcode` on `PATH` (or `OAR_MINIMAX_CODE_BIN`), else the official installer's
`~/.minimax-code/bin/mcode`. Its `mcode acp --help` must describe the ACP
server. `oar install minimax-code` runs `npm install -g @minimax-ai/code`,
the documented npm route. The official installer script
(`https://filecdn.minimax.chat/public/install.sh`) is the other documented route.

## Known gaps

- **Refused options**: the list and each reason are in
  [options.ts](../../packages/oar/src/community/minimax-code/options.ts).
  `launchArgs` are refused: `mcode acp` takes only transport and protocol
  flags.
- **Context window**: when the provider reports none, `usage_update` carries the
  `contextWindow` the server reports; there is no OAR-level override.
- **No steer, login, account usage, model listing, update check, compaction
  or session listing** through OAR.
- **No live run yet**: this adapter has not been verified against the real
  `mcode` binary during development; the sea-trial runs against a real binary
  remain to be done before the first release.

## Evidence and verification

- Native source: `packages/tui/src/cli/program.ts` (acp command), `agent.ts`
  (handlers, `session/set_model`, `session/fork`), `control-state.ts`
  (`model` / `thinkingEffort` / `contextWindow` / `permissionMode` config
  options), `session-model-mutation.ts` (model and effort writes),
  `prompt-result.ts` (prompt usage shape), and `docs/installation.md`
  (install and data-dir routes).
- Official quick-start docs: `https://agent.minimax.io/docs/cli/quick-start`
  (CLI install verified by reading, never by running third-party code).
- Shared behavior suite: `OAR_TEST=minimax-code-aimock pnpm sea-trial` (a
  fresh `MINIMAX_DATA_DIR` with MiniMax Code's `openai` provider pointed at
  aimock, needs `mcode` installed).
- Unit tests: [session](../../tests/community/minimax-code/minimax-code-session.test.ts)
  for the version reader, the installer's bin probe, the install line, the
  `launchArgs` refusal, the resume and dispose rule and the brand.
