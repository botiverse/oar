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
- After open, OAR applies approval, model and effort settings as needed. Only new sessions and forks receive a requested [session name](#session-names).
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
- `nativePermissions` controls the [launch flags and approval responses](#native-permissions) for this open.
- `approvals: "host"` opens MSP in `approvalMode: "promptUnmatched"` with the
  `:ask-me` permission profile and exposes `Session.answerApproval` for pending
  `approval/request` messages. `"decline"` uses `approvalMode: "denyUnmatched"`
  with the same human reviewer profile and selects only one-time denial choices.
- `manualCompaction`: `session.compact()` wires MSP `session/compact` and observes `item/completed` (`kind: "compaction"`, projecting `compaction_ended` with `outcome` and any reported `trigger`, `reason`, `tokensBefore`, and `tokensAfter`), but `manualCompaction` stays undeclared on `museRuntime` until measured on a live Meta model (`--provider echo` rejects with `compaction_unavailable`).
- Refused session options: `systemPrompt` (use `appendSystemPrompt` mapped to `config.developerPrompt`), `resumeCwdPageTimeoutMs`, `modelRequests`, `effortFallback`, `openReadbackTimeoutMs`, `serviceTier`, `outputSchema`, `disallowedTools`, `userConfiguration`, `goals`, `endTurnProcessesOnAbort`, `nativeMemoryDefault`, `sessionLogUpload`, `ephemeral`, and `maxTokens`.
- Forking caveats: `session/fork` supports whole-session forks and `fork.through` (`cutPoint: { lastTurnId }`). OAR can set the model, effort, approval mode and name on the copy. OAR refuses nonblank `appendSystemPrompt`, nonempty `mcpServers` and extra `additionalDirectories` on a fork. It sends neither a configuration override nor workspace roots in `session/fork`.

## Native permissions

By default OAR passes `--disable-sandbox --trust-workspace`, requests
`approvalMode: "allowAll"` on start and sets that mode on resume or fork
when needed. For an MSP `approval/request` it prefers an offered `approved`
choice, then `approvedForSession`.

Explicit `approvals: "host"` or `"decline"` keeps the Muse sandbox enabled,
requests `:ask-me` on start and resume, and applies `:ask-me` after a fork when
the copied session reports another permission profile. Host mode uses
`promptUnmatched`, while decline mode uses `denyUnmatched`.

Pass `nativePermissions: "inherit"` on each open to omit both flags and both
mode overrides. **This preserves saved policy, including `allowAll`.** Muse
can run actions without asking OAR. For requests that reach OAR, the adapter
prefers `denied`, then `abort`. It never chooses a policy amendment. The
[MSP decisions](https://github.com/meta-models/muse-code-sdk/blob/98e9647d51652e3cc0a8cffc28b360617f14fe2c/rust/clients/sdk-rs/src/msp/view/approval/decision.rs)
distinguish a one-time refusal from saving a deny rule.

With `SessionOptions.approvals: "host"`, OAR requests `approvalMode: "promptUnmatched"`,
records the native `approval/request`, and leaves it pending until
`Session.answerApproval(requestId, decision)`. `allow_once`, `reject` and
`cancel` require unique one-time `approved`, `denied` or `abort` choices. A
`reject` falls back to a one-time `abort` choice when no `denied` choice is
offered. Nonblank rejection feedback is sent only when the selected choice
declares `acceptsFeedback`.
An exact `option` decision is accepted only for a current choice ID. OAR never
selects `approvedForSession`, `approvedPolicyAmendment` or
`deniedPolicyAmendment` for the shorthand decisions.

The empty JSON-RPC receipt only acknowledges presentation. OAR answers
separately with `approval/decide` using the offered ID and current
requirement. It selects by decision, ignoring unknown values and ambiguous
IDs. Without a usable choice or requirement, OAR sends `turn/interrupt`.

Each native `toApp` request has one `answered` response. Its `native` field
contains the actual `method` and `params` of the command sent as the answer.
If Muse refuses a decision while the stage is pending, OAR interrupts the
turn for cleanup. The record retains the attempted decision. The session's
ten-second abort fallback stops an unresponsive host if the approval or
interruption stalls.

## Session names

OAR sends `session/rename` for `name` after opening checks on a new session
or a fork, using the new ID. A plain resume never renames the session. Its
metadata can omit `session.name`, so OAR preserves custom and automatic names
even when it cannot read one back.

## Verification on December 20, 2026

The experimental JSON schema exported by Linux x64 Muse Code 1.4.28
(`1.4.28-R10562.1`) matched the [published MSP schema](https://github.com/meta-models/muse-code-sdk/blob/98e9647d51652e3cc0a8cffc28b360617f14fe2c/schema/msp/experimental/msp.schema.json).
With a temporary home and `muse serve --provider echo`, an inherited start
reported `onRequest`. An inherited resume of a session started in
`allowAll` reported `allowAll` with source `replay`. Reopening after a
conflicting name confirmed that both custom and automatic names survived.
Naming a fork left the source unchanged.

The real Muse Code **1.5.1 (`1.5.1-R11278.1`)** was also probed against the
MSP schema revisions `98e9647d` and `4f27d3bd`. That probe verified the closed
approval modes `allowAll`, `promptUnmatched`, `onRequest`, and `denyUnmatched`,
the `:ask-me` permission profile, and the native ordering where
`approval/resolved` precedes the `approval/decide` result. The fixture mirrors
that ordering so host answers remain recorded as answered instead of being
withdrawn prematurely.

The opt-in vendor regression is
[`sea-trial/vendor/muse-host-approvals.vendor.test.ts`](../../sea-trial/vendor/muse-host-approvals.vendor.test.ts).
Run it with `OAR_TEST=muse-vendor` on a machine with Muse installed. It skips
when the proprietary binary is unavailable.

Echo issued no approval challenges. The [MSP fixture tests](../../tests/muse/permissions-and-name.test.ts)
cover decision selection, receipts, failed or missing replies and name
omission. These checks used no Meta account.

## Known upstream issues to track

- `meta-models/muse-code-sdk#157`: recursive JSON Schema definitions (`$defs` / `$ref`) on MCP tools may be rejected during tool registration.
- `meta-models/muse-code-sdk#152`: MSP stdio transport enforces a 10 MiB single-frame cap (`MAX_FRAME_BYTES`).
