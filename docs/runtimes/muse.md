# Muse Code

Meta's standalone **Muse Code** CLI (`muse`), driven over its native **Muse
Session Protocol (MSP)** stdio JSON-RPC 2.0 server (`muse serve`).

Evidence baseline: official Linux x64 binary **Muse Code 1.4.25
(`1.4.25-R9361.1`)** and the public MSP schema in
[`meta-models/muse-code-sdk`](https://github.com/meta-models/muse-code-sdk)
at commit `e6ef4a64473d9865d3dfb385688ec2caab09e5dc` (probed 2026-12-08).
Session lifecycle, `mcpServers` (`stdio` and `streamableHttp`), `session/rename`,
`session/resume`, `session/fork` (including `cutPoint.lastTurnId`),
`nativeSessionFile`, `authStatus`, `accountUsage`, and `skills` were probed
against the real `1.4.25` binary (`--provider echo` for local sessions) and
verified in unit tests against a fake MSP server. Authenticated live Meta model
turns, live device-code completion, live `accountUsage` window readback, and
live `session/compact` remain unverified until exercised against an active Meta
account.

## Native concepts and calling interface

Muse Code exposes a persistent JSON-RPC 2.0 server over stdio via `muse serve`
(subcommand before its flags). Every mutating MSP command requires an RFC 9562
**UUIDv7** `commandId` for idempotency.

OAR speaks MSP directly with zero added runtime dependencies:

- Handshake: `initialize` with `capabilities: { experimentalApi: true, requestedCapabilities: ["sessionMcp", "sessionRename"], userInputDialogs: options.userQuestions === "host" }`, followed by `initialized`.
- Session open: `session/start`, `session/resume`, or `session/fork` (`cutPoint: { lastTurnId }`).
- Post-open sync: `session/setApprovalMode`, `session/setModel`, `session/setReasoningEffort`, and `session/rename` when requested on resume/fork or when naming a new session.
- Turns: `turn/start` (`ifBusy: "queue"` for `queue()`), `turn/steer` (passing `expectedTurnId`), `turn/unqueue` (`withdraw()`), `turn/interrupt` (`abort()`), `subagent/stop` (`stopTask()`), and `session/compact` (`compact()`).
- Clean shutdown: `session/leave` when idle, then closing stdin; process tree kill when disposing during an active turn.

## Installation, update, and credentials

- Discovery: `OAR_MUSE_BIN` override, `muse` on `PATH`, `$MUSE_INSTALL_DIR/muse`, `~/.local/bin/muse`, or `%LOCALAPPDATA%\Programs\muse\muse.cmd|exe`. Verified by running `muse --version` (`Muse Code X.Y.Z`) and `muse serve --help`.
- Installer (`installPlan` / `install`): Meta's documented Unix installer (`curl -fsSL https://dev.meta.ai/install.sh | bash`), placing a self-updating launcher in `~/.local/bin/muse` and runtime payloads under `$XDG_DATA_HOME/muse` (PowerShell documented on Windows: `irm https://dev.meta.ai/install.ps1 | iex`). OAR refuses to install over a broken or missing `OAR_MUSE_BIN` override.
- Update check: queries Meta's public stable channel endpoint (`https://api.meta.ai/muse-code/channels/muse-stable`) and compares the base semver prefix of `version` (for example `1.4.25-R9361.1` -> `1.4.25`).
- Credentials: `META_API_KEY` environment variable, plus `$XDG_CONFIG_HOME/muse/auth.json` and `$XDG_CONFIG_HOME/muse/settings.json`.

## Login, logout, Contributor mode, and account usage

- `authStatus`: calls MSP `account/read` (`loggedOut`, `envKey`, `apiKey`, `accountLogin`).
- **Contributor mode (`LoginAccount.trainingOptIn`)**: Muse Code subscriptions enable Meta's Contributor mode by default unless turned off in account settings or local configuration. OAR **never mutates** the user's `settings.json` or Contributor mode setting. When `account/read` reports `accountLogin`, OAR reads `MUSE_CONTRIBUTOR_MODE` and `$XDG_CONFIG_HOME/muse/settings.json` (`contributor_mode_enabled`) read-only and surfaces `LoginAccount.trainingOptIn` when explicitly set locally; when unset locally, OAR omits `trainingOptIn` rather than guessing account-side defaults or managed ZDR policy. Hosts should surface a clear disclosure before a user selects Muse Code.
- `login`: runs MSP `account/loginStart { type: "deviceCode" }`, relays `{ verificationUrl, userCode }` as a `device_code` event, waits for `account/loginCompleted`, confirms via `account/read`, and sends `account/loginCancel` on abort or timeout.
- `logout`: invokes `muse logout` and confirms with `account/read`.
- `accountUsage`: calls MSP `usage/refresh`, mapping `window` and `weekly` allowance buckets and `tierName`. When `usage/refresh` returns `usageRefreshUnavailable` (`-32081`), OAR calls `account/read` to distinguish `reauth_required` (`loggedOut`) from `unsupported` (`unsupported_auth_mode` for API keys).

## Models, skills, and session capabilities

- `listModels`: calls MSP `model/list`, projecting `modelId`, `displayLabel`, `variants` (`effortLevels`), `defaultReasoningEffort`, and `isDefault`.
- `skills`: runs `muse skills list --enabled-only --workspace <cwd> --trust-workspace --json` without opening a session or making model requests, mapping `bundled` -> `builtin`, `project` -> `project`, `user` -> `user`, and `plugin` -> `other`.
- `mcpServers`: passed in `session/start` and `session/resume` under `config.mcpServers` using `stdio` and `streamableHttp` transports (requires `sessionMcp` in `requestedCapabilities`). Verified on `muse 1.4.25` with both local HTTP (custom headers redacted from records) and stdio MCP servers.
- `userQuestions`: when `userQuestions: "host"`, OAR negotiates `userInputDialogs: true` and routes MSP `userInput/request` and `userInput/requested` through `userQuestionOf` / `answerQuestion` (`userInput/answer`, `userInput/cancel`, `userInput/settled`). Otherwise OAR passes `--disable-request-user-input` and `userInputDialogs: false`.
- `nativePermissions`: by default OAR passes `--disable-sandbox --trust-workspace` and `approvalMode: "allowAll"` and accepts `approval/request` server requests. Under `nativePermissions: "inherit"`, OAR omits those flags and declines unexpected `approval/request` prompts.
- `manualCompaction`: `session.compact()` wires MSP `session/compact` and observes `item/completed` (`kind: "compaction"`), but `manualCompaction` stays undeclared on `museRuntime` until measured on a live Meta model (`--provider echo` rejects with `compaction_unavailable`).
- Refused session options: `systemPrompt` (use `appendSystemPrompt` mapped to `config.developerPrompt`), `modelRequests`, `effortFallback`, `serviceTier`, `outputSchema`, `disallowedTools`, `userConfiguration`, `goals`, `endTurnProcessesOnAbort`, `nativeMemoryDefault`, `sessionLogUpload`, and `maxTokens`.
- Forking caveats: `session/fork` supports whole-session forks and `fork.through` (`cutPoint: { lastTurnId }`). Post-fork `model`, `effort`, `nativePermissions`, and `name` are applied via MSP setters (`session/setModel`, `session/setReasoningEffort`, `session/setApprovalMode`, `session/rename`); `appendSystemPrompt`, `mcpServers`, and `additionalDirectories` are rejected with `UnsupportedOptionError` on `session/fork` because MSP `SessionForkParams` carries no `config` or `workspaceRoots` override.

## Known upstream issues to track

- `meta-models/muse-code-sdk#157`: recursive JSON Schema definitions (`$defs` / `$ref`) on MCP tools may be rejected during tool registration.
- `meta-models/muse-code-sdk#152`: MSP stdio transport enforces a 10 MiB single-frame cap (`MAX_FRAME_BYTES`).
