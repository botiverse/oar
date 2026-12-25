# MiniMax Code

**Community runtime**, maintained by [@wey-gu](https://github.com/wey-gu).
The adapter is read from the native source (`MiniMax-AI/minimax-code`) and its
README, and checked against a real `mcode acp` 0.8.8 with the shared behavior
suite (`minimax-code-aimock`, a loopback provider and no account); what that
run does not cover is under [Known gaps](#known-gaps).

It lives in `packages/oar/src/community/minimax-code/` and is exported from
`@botiverse/oar/community`, not `defaultRuntimes`; a host adds it with
`createRuntimeRegistry([...defaultRuntimes.list(), createMiniMaxCodeRuntime()])`.
The `oar` CLI includes it. Hosts can also import `createMiniMaxCodeRuntime`
directly from `@botiverse/oar/community/minimax-code`.

Evidence baseline: `mcode` 0.8.5 (source) and 0.8.8 (live run, `@minimax-ai/code`),
`@agentclientprotocol/sdk` 1.3.0, and native source
[`MiniMax-AI/minimax-code`](https://github.com/MiniMax-AI/minimax-code) at
`328e8f73de9a`. Versions are evidence baselines, not a support range.

## Native concepts and calling interfaces

MiniMax Code is an open-source agentic coding CLI (`mcode [prompt]` interactive
TUI, `mcode exec [prompt]` headless, TypeScript and Python SDKs, and an ACP
server).

- **Profile.** Each profile is a data directory: `~/.minimax` by default,
  `~/.minimax-<profile>` under `--profile <profile>` or `MINIMAX_PROFILE`, and
  `MINIMAX_DATA_DIR` (then `MAVIS_DATA_DIR`) overrides the path. It holds the
  account sign-in, `config.yaml` (custom providers and their keys, the
  permission mode) and the sessions every resume reopens. The installer's
  `~/.minimax-code` is the installation directory, not user data.
- **Region** belongs to the account signed in to a profile: `mcode login --region cn`
  signs in to a China account, `mcode login --region global` to a Global one.
  A host that uses both signs each in to its own profile and picks one per
  session with `MINIMAX_PROFILE` in `SessionOptions.env`. One runtime serves
  both regions.
- **Model** ids are `providerId/modelId`, with a `#variant` suffix when a
  model has several variants (for example `minimax/MiniMax-M4` and
  `minimax/MiniMax-M3#thinking`); a custom provider's models read
  `custom_provider:<name>/<model>`; `session/set_model` also takes an unambiguous
  bare model id (for example `MiniMax-M4`). The profile's config chooses the
  default model.
- **Permission mode** is `default` (ask), `auto` or `bypassPermissions`, from
  the profile's config and the ACP `permissionMode` config option.

`mcode acp` serves ACP v1 over stdio for one client connection. It accepts
`--profile`, `--ptc` and the system-prompt flags (`--system-prompt`,
`--system-prompt-file`, `--append-system-prompt`,
`--append-system-prompt-file`) for the whole process; OAR uses the append file flag.
It keeps an index of its sessions in the data directory; each
session's history is persisted and reopened by `session/resume` or
`session/load`.

## High-level mapping to OAR

| Native concept or owner | Current OAR mapping |
| --- | --- |
| Profile and its account (`MINIMAX_PROFILE`, `MINIMAX_DATA_DIR`) | `SessionOptions.env`, or the environment OAR runs in. OAR writes nothing of its own there. |
| `mcode acp` process | The session's process; ending it detaches the session. |
| Session | `Session.id` is the ACP session id; `resume` is ACP `session/resume`, confirmed against `session/list` first. |
| Prompt | One ACP `session/prompt`, one turn. |
| Model | `SessionOptions.model` through ACP `session/set_model` (the `model` config option). |
| Effort | `SessionOptions.effort` through the `thinkingEffort` config option (category `thought_level`). |
| Permission mode | OAR keeps the profile policy unless the host requests [approvals](#permissions). |
| Appended instructions | `SessionOptions.appendSystemPrompt` via a private `--append-system-prompt-file`. |
| Usage | The prompt answer's `usage` (input and output tokens of the turn); context usage from `usage_update`. |
| Plan quota | `runtime.accountUsage`: MiniMax's documented `remains_percent` query with the profile's sign-in (see [Account usage](#account-usage)). |
| Subagents | `capabilities.attribution: "opaque"`: no native subagent mapping is read. |

`capabilities` are `{ queue: { durable: false }, attribution: "opaque" }`;
images follow the server's advertised prompt capabilities. The session has no
`steer` and no task stop: MiniMax Code's `mcode/session/steer`, queue and goal
extension methods are not mapped.

## Capability details

### Open, resume and dispose

`session()` checks the declared refusals, then runs the shared ACP opening:
`initialize`, `session/new` (or `session/resume`), then any model, effort and
approval settings. `session/new` and `session/resume` list the provider's models, so the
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

MiniMax Code also advertises `session/fork`. This adapter refuses `fork` until
it is checked against a live `mcode acp`.

### Prompt, queue and abort

The CLI reads the appended instructions on startup. OAR removes the private
file once the session opens or fails to open. Supply the instructions on
every open. On resume, a new value takes effect immediately and omission
restores the native default. Blank files are refused. Replacing the complete
system prompt remains unsupported.

Input given during a turn is held by OAR and sent when the turn ends
(`queue.durable: false`). `abort` is ACP `session/cancel`; the turn ends with
stop reason `cancelled`.

### Models and effort

The `model` config option lists `providerId/modelId` ids from the profile's
providers (the MiniMax account, its API key and custom providers). An id it
does not list is refused by MiniMax Code and surfaces as `model_unavailable`.
Effort levels are the selected model's `thinkingEffort` options, whose support
depends on the model. Both settings are stored with the session: a resume
that names no effort keeps the one stored, and `default` (offered by models
such as `MiniMax-M3.1-Flash`) resets it.

`listModels` opens a session it never prompts and reads the `model` option of
the `session/new` answer, then closes the session and ends `mcode`. Ids keep
their variant suffix (`minimax/MiniMax-M3#thinking`). Each choice's effort menu
and default are read from its own `_meta["minimax-code/model"].thinking`; only
the model in effect falls back to the session's `thinkingEffort` menu, and a
model with neither lists no effort levels. A session nothing was prompted in
is not listed by `session/list` afterwards (mcode 0.8.8). Without a sign-in
`session/new` answers `-32000 Authentication required`, reported as
`unauthenticated`. A profile signed in to no MiniMax account still lists the
account's models beside its custom providers' (mcode 0.8.8).

### Permissions

Without `approvals`, OAR keeps the profile's permission mode. A fresh
profile started in `auto` on mcode 0.8.8. The unattended ACP client prefers
`allow_always`, then `allow_once`, and otherwise cancels.
`nativePermissions: "inherit"` and `userQuestions: "host"` remain refused.

With mcode `>= 0.8.8`, set `approvals: "host"` or `approvals: "decline"`
on each open, including resume. Older or unreported versions refuse both
policies before launch. Each OAR session owns one mcode process. After model
and effort selection, OAR requires a unique `permissionMode` selector with
`_meta["minimax-code/scope"] === "process"`. It selects `default` (Ask) via
`session/set_config_option` and checks the scope and current value in the
reply. Missing or ambiguous options, a different scope or an unconfirmed
change block opening. The separate ACP plan mode is left alone.

**One-time grants are unavailable.** In native probes on 0.8.8 and 0.9.2,
selecting `allow-once` for a protected write let two later turns write other files
in the same directory without another prompt. `approvalOf` preserves the
native menu for inspection. Hosts should hide the misleading one-time
choice for MiniMax Code. Both `{ kind: "allow_once" }` and an explicit
selection of `allow-once` return `unsupported` without sending a reply.
The same request stays pending for another decision.

- `"host"` holds each ACP permission request. Use the OAR request ID with
  `session.answerApproval`. For a write, `reject` selects `deny` and
  `cancel` sends ACP `cancelled`. To grant standing permission, a host must
  deliberately select the exact native `allow-always` ID when offered.
  Never use this as a fallback for an unavailable one-time grant.
- `"decline"` sends the unique `reject_once` option or cancels and exposes
  no `answerApproval`. mcode can retain a matching denial in the session
  and block subsequent attempts without another request.

These controls apply only when mcode requests permission. Ordinary workspace
writes can proceed without a prompt in `default` mode. A rejected write can
also be followed by a completed turn. Inspect the tool result separately.

### Session MCP servers

OAR accepts credential-free stdio and HTTP entries; `mcode acp` binds the
entries to that session only. Entries with `env` or `headers` are refused
(`mcpServerCredentials`) because their isolation is unverified.

### Authentication and environment

`runtime.login` runs the [native login command](https://github.com/MiniMax-AI/minimax-code/blob/eccd4e06eef3dac11878fecdc33c034ef215b9f3/packages/tui/src/cli/auth-command.ts).
Set `openBrowser: false` on a remote machine to pass `--no-browser`. Present
the `device_code` event (verification URI and user code) privately. The CLI
waits for authorization, stores the login itself, and can also confirm an
existing login without issuing a challenge. OAR requires the explicit native
success message. Neither exit zero alone nor an active OAuth provider proves
sign-in. To choose the account region, pass `region: "cn"` or `region: "global"`
to the adapter's login method. Omit it to use mcode's own selection.
Use the same profile environment for login and sessions.

OAR does not call ACP `authenticate`. A session uses the account and keys already in its profile:
`mcode login` (once per profile, with `--region global` for a Global account)
or `mcode provider add`, which stores a custom provider's key in the profile's
`config.yaml`. `MCODE_PROVIDER_API_KEY` is read by `mcode acp` only for its
API-key `authenticate` method, which OAR never calls, so setting it in
`SessionOptions.env` does not sign a session in. An unconfigured profile reads
`auth`.

### Account usage

`runtime.accountUsage` sends MiniMax's plan usage query
([M Plan FAQ](https://platform.minimax.io/docs/m-plan/faq),
[usage rules](https://platform.minimax.io/docs/m-plan/usage-rules)):
`GET https://api.minimax.io/backend/account/token_plan/remains_percent`
(`https://api.minimaxi.com` for a China account) with
`Authorization: Bearer` and the access token of the profile's `mcode login`.
MiniMax documents the query with an M Plan API key; that it accepts the login's
token is observed on a Global account (see the evidence below), not documented.
mcode's ACP server reports no quota (`/status` has none and `/usage` counts the
session's tokens), so the query is the only source.

The sign-in is the one mcode 0.8.8 itself would use, read where it keeps it
and never written or refreshed. A `MINIMAX_PROFILE` mcode refuses (its name
rule, even beside a data directory) is `auth_configuration_unavailable`. The data
directory is `MINIMAX_DATA_DIR`, else `MAVIS_DATA_DIR`, else
`~/.minimax-<MINIMAX_PROFILE>`, else `~/.minimax`. The region is `MAVIS_REGION`,
else `preferences/mcode-region.json` at version 1, else the one region whose
state is signed in, else `cn` for a China time zone (`TZ`, then the host's) and
`en` otherwise. Its `auth/prod/<region>/mcode-public/auth-state.json` must be
one mcode accepts (schema 1 or 2, client `mcode-public`, audience
`agent-backend`, a known status, this build and region, and `storeKind`
`file`, an absent or non-negative `rotationConflictGeneration`, and no secret
under any key, nested ones included). A state that carries a refresh lease or a
device authorization is declined too, conservatively. Anything else is
`auth_configuration_unavailable`, and a schema-1 OS
keyring store is `unsupported_auth_storage`, all without a request.

`auth.json` is then read as mcode's file store reads it, without changing it.
On POSIX, a symlink (the file or any directory from `auth/` down), a file that
is not this user's, one group or other can write or read, or such a directory
that is not this user's `0700` is `unsupported_auth_storage` (mcode refuses the first ones and repairs the
others with chmod, which this reader does not do). The store must be schema 1
with every record valid as mcode's validator requires (schema 1, access and
refresh tokens, `Bearer`, client, audience, `agent.default` among the scopes,
an expiry, a generation); otherwise `auth_configuration_unavailable`. The token
is sent only when mcode itself would send it without a refresh: the state is
`authenticated`, the region's record has the state's generation, and it has not
expired. A refresh or scope upgrade under way, mcode's `expired` state, another
generation and an expired token are `access_token_expired`, which asks for no
sign-in: mcode settles it the next time it runs. No state is
`not_authenticated`, and no record `credentials_missing`.

The answer's `general` row gives two account-scoped windows: `interval`
("5-hour limit") and `weekly` ("Weekly limit"), `usedRatio` from
`*_used_percent` over `*_total_percent` (a boost raises the total). Native
status 2 (exhausted) is a full window, status 3 (no limit) is left out, and an
unused window that reports its whole length remaining has not started, so it
carries no `resetsAt`. `rateLimited` stays false: a full 5-hour window does not
stop the models counted only weekly, and a full weekly window (every model of
the plan) still leaves purchased credits
([spec](../spec/account-usage.md#failure-reasons)). The answer names no plan or
email, so the snapshot has neither.

### Installation

`mcode` on `PATH` (or `OAR_MINIMAX_CODE_BIN`), else an official installer's
launcher: `bin/mcode` (POSIX) or `mcode.cmd` (Windows) in `MCODE_INSTALL_DIR`,
then in `~/.minimax-code` (`%USERPROFILE%\.minimax-code`). Its
`mcode acp --help` must describe the ACP server.

`oar install minimax-code` runs `npm install -g @minimax-ai/code`. The upstream
README's npm line adds flags (`--ignore-scripts=false --include=optional
--allow-scripts=...`) that matter only when the user's npm config skips install
scripts or optional dependencies; OAR's line uses npm's defaults. The official
installer scripts (`https://filecdn.minimax.chat/public/install.sh`,
`install.ps1`) are the other documented route.

## Known gaps

- **Refused options**: the list and each reason are in
  [options.ts](../../packages/oar/src/community/minimax-code/options.ts).
  `launchArgs`, `systemPrompt` and `fork` have native
  channels this adapter has not wired or verified yet.
- **Context window**: when the provider reports none, `usage_update` carries the
  `contextWindow` the server reports; there is no OAR-level override.
- **No steer, auth status, logout, update check, compaction
  or session listing** through OAR. Account usage reads only an OAuth sign-in
  stored in a file; a custom provider's API key in `config.yaml` is not used.
- **Not covered by the live run**: `fork` and an authenticated China
  account. Opening is slow
  under load: run the suite with `OAR_TEST_CONCURRENCY=1` on a busy machine,
  where concurrent `session/new` calls can pass the 30-second request timeout.

## Evidence and verification

- Windows x64, 2026-12-25, mcode 0.8.8 and 0.9.2. The
  [vendor tests](../../sea-trial/vendor/minimax-code-approvals.vendor.test.ts)
  use an isolated profile and a loopback provider. They call `write`
  through the advertised `run_code` tool and compare ordinary
  writes with writes under an empty disposable `.git` directory. The tests
  inspect the actual files, host decisions and saved `permissionMode`
  after disposal. mcode may refresh unrelated provider data on startup.
  Run with `OAR_TEST=minimax-code-aimock pnpm exec vitest run sea-trial/vendor/minimax-code-approvals.vendor.test.ts`.
  The [menu tests](../../tests/community/minimax-code/minimax-code-approvals.test.ts)
  cover malformed scope and version checks. The [wire tests](../../tests/community/minimax-code/minimax-code-approval-open.test.ts)
  verify the order of configuration, no reply on refusal, and cleanup of
  private instructions even when a setter fails.

- Linux mcode 0.8.8 issued a device challenge with browser opening disabled.
  A Global login succeeded remotely. With `permissionMode: default`, the
  signed-in ACP session used a tool to write the exact file contents from
  appended instructions. This did not elicit a permission request. The
  permission mode alone does not establish a filesystem boundary.

- Linux, mcode 0.8.8 and a loopback provider. A `run_code` tool call wrote a
  test file and the turn ended under both `auto` and explicit `default`.
  Neither run emitted a permission request. The [scripted ACP
  test](../../tests/community/minimax-code/minimax-code-prompt.test.ts)
  checks the reply to that request and prompt file cleanup. The provider
  saw the appended text once in the system message, only its replacement
  on resume and neither value on another resume without the option.

- Native source at `328e8f73de9a`: `packages/tui/src/cli/program.ts` and
  `cli/contract.ts` (the `acp` command and its flags), `acp/agent.ts`
  (handlers, `session/set_model`, `session/fork`, auth methods and
  `MCODE_PROVIDER_API_KEY`), `acp/control-state.ts` (`model` /
  `thinkingEffort` / `contextWindow` / `permissionMode` config options),
  `acp/model-selection.ts` (model ids), `acp/extensions.ts` (`mcode/session/*`
  methods), `application/permission-mode.ts`, `runtime/profile.ts` and
  `runtime/data-dir.ts` (profiles and data directories), and `README.md`
  (install routes and launchers, regions).
- Official quick-start docs: `https://agent.minimax.io/docs/cli/quick-start`.
- Shared behavior suite against the real binary:
  `OAR_TEST=minimax-code-aimock pnpm sea-trial` (a fresh `MINIMAX_DATA_DIR`
  whose `config.yaml` holds one `openai-completions` custom provider pointed at
  aimock, as `mcode provider add` writes it; needs `mcode` installed). On macOS
  with mcode 0.8.8, run serially: 18 passed and 2 skipped (`steer`, declared
  unsupported); account usage reads the aimock profile, which holds no
  sign-in, and never the host's account. The backend lists models in the
  aimock profile and keeps only its custom model, the one model that profile
  can run.
- macOS, mcode 0.8.8, a Global MiniMax account: `listModels` answered in
  about 3 s with `MiniMax-M4` (low to max, default max), `MiniMax-M3.1-Flash`
  (the default model; `default` and low to max), and both `MiniMax-M3`
  variants without effort levels. A session opened on M4 at `low` and resumed
  at `high` reported each level; a Flash session run at `high` kept it on a
  resume without an effort and reported `default` once resumed with it; M3
  refused an effort at open.
- macOS, mcode 0.8.8, a Global MiniMax account signed in with `mcode login`:
  `accountUsage` answered `available` with the 5-hour window unused (0%, no
  reset time, as the answer reported its whole five hours remaining) and the
  weekly window at 2% with its reset instant. The China host answers the same
  path (an unsigned request returns `base_resp.status_code` 1016); no China
  account was tried.
- Unit tests: [account usage](../../tests/community/minimax-code/minimax-code-account-usage.test.ts)
  for the data directory, profile and region rules (time zone, preference
  version), the state, store, record and private-file checks and each answer
  without a request, with complete synthetic records in a fixture
  home that drops inherited MiniMax variables and fails any unarranged request, the windows (unused, full, without a limit, boosted, damaged), the
  typed HTTP and `base_resp` answers, and rejections that quote neither the
  token, the answer nor the credential path; [list-models](../../tests/community/minimax-code/minimax-code-list-models.test.ts)
  for the projection of a recorded `session/new` answer, the fallback rule,
  closing the probe session, sign-in, early exit and timeout;
  [session](../../tests/community/minimax-code/minimax-code-session.test.ts)
  for the version reader, the installer launchers, the install package, the
  `launchArgs` and `fork` refusals, the resume and dispose rule and the brand.
