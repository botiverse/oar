# Devin

`devin acp` over stdio, one process per session. Facts below were measured on
`devin 3000.12.57` (macOS arm64, 2026-11-13/14; skills on Linux) in temporary
homes with synthetic servers and no real account
([ACP probes](../../experiments/devin-acp/README.md),
[skills](../../experiments/devin-skills/README.md)). The adapter in
[`packages/oar/src/runtimes/devin/`](../../packages/oar/src/runtimes/devin/)
is the reference for what OAR does; its declarations (`refusedSessionOptions`
with a reason for each, `sessionCapabilities`, the members present) are the
list of what is supported. This page keeps what the code cannot say: how
Devin behaves, and why OAR maps it this way.

## Where Devin differs from the contract

- **Steering is native when advertised.** `initialize` advertises
  `cognition.ai/midTurnPrompts`, and a second `session/prompt` mid-turn joins
  the running turn; `Session.steer` exists only when that capability is
  there ([steering](#steering)).
- **No manual compaction.** `/compact` appears in the command list, but on
  `3000.17.16` `session/prompt` answers `{ stopReason: "end_turn" }` immediately
  before async compaction begins or before emitting prose `"Nothing to compact."`,
  leaving no RPC completion or refusal boundary. OAR still observes native
  compaction notifications ([compaction notifications](#compaction-notifications)).
- **Resume stays in the saved directory.** Devin ignores a different `cwd` on
  `session/load`, so OAR confirms the directory through `session/list` first
  and refuses a mismatch ([resume in another directory](resume-cwd.md)).
  A missing session fails `session/load` with `-32016` and
  `data["cognition.ai/errorKind"] = "session_not_found"`.
- **Refused options.** Each reason is in `refusedSessionOptions`. One is not
  obvious: `initialize` advertises `additionalDirectories`, but whether the
  primary `cwd` and tool scoping honor it is unverified.
- **Turn failures.** Only sign-in failures have been measured for Devin
  (logged out: `-32000`; bad key at open: `-32603` "Authentication
  required"). Rate-limit, quota and billing payloads need a live account to
  capture.
- **Login and logout.** [Manual code login](#authentication) uses a private
  terminal on Linux and macOS. An expired login requires explicit logout.
- **No account usage, limit resets or provider settings.** Devin has no
  native surface for them. Native cumulative ACU and `/session-stats` estimates
  (`usage_update._meta["cognition.ai/totalAcuCost"]` and
  `_meta["cognition.ai/sessionStats"]`) remain in `Frame.body.native` rather
  than on `Session.usage()` ([monitoring ACU](#monitoring-acu),
  [decision](../design/decisions.md#no-vendor-cost-or-billing-unit-estimates-on-sessionusage-2026-12-29)).

## Shell commands

Devin runs its commands in terminals it asks OAR to host (`terminal/create`).
The request carries the tool's whole command line in `command` and omits
`args` (3000.14.30821), so OAR starts it through a shell
(`terminalShellCommand`, as for Grok). Spawned as an executable, the line is
one long file name and every command fails
(`Internal error: spawn echo … ENOENT`); in the run below Devin found only
single words (`true`, `id`) working and routed the rest through a `Makefile`.

**Verified:** Linux x64, CLI 3000.14.30821, real account, one turn per run.
Without the flag the turn's `terminal/create`
(`command: "echo shell-line-ok > shell-marker.txt"`, no `args`) was answered
`{"error":"Internal error: spawn echo shell-line-ok > shell-marker.txt ENOENT"}`
and the marker file was never written; with it, `command: "echo shell-line-ok
> shell-marker.txt ; cat shell-marker.txt"` was answered with a terminal id
and the turn reported `shell-line-ok`
([test](../../tests/acp/acp-session-devin.test.ts)).

## Steering

`initialize` advertises
`agentCapabilities._meta["cognition.ai/midTurnPrompts"]`, and Devin folds a
second `session/prompt` sent during a turn into that turn: it answers both
requests with the same final result (`stopReason`, usage and
`cognition.ai/userMessageId`), and the turn ends once, when the last request
answers. OAR sends the steer's text as that prompt (`steerParams` adds no
fields), and without the advertised capability the session has no `steer`
(`steerParamsAdvertised`): a second prompt would then start a turn of its own.

Both answers repeat the same `usage` object. Do not sum them, or treat even
the closing reply as the whole turn: a tool turn's reply reports just its
last model call ([token accounting](#token-accounting)).

**Verified:** Linux x64, CLI 3000.14.30821, real account, one turn. A turn
running `sleep 12` through `terminal/create` took "Before you finish, also
reply with the single word BANANA in your final answer." as a second
`session/prompt`; the steer answered `accepted`, both prompt frames carried
the same `stopReason: "end_turn"` and the same usage, exactly one
`turn_ended` was recorded, and the turn's reply was `DONE BANANA`
([test](../../tests/devin/steering.test.ts)).

## Token accounting

`Session.usage().value.total` is `null` (unknown), not zero. On Devin
3000.18.2 and 3000.18.13 a tool-using turn's standard `session/prompt` reply
reported only the **last model call**. After two file reads, the .13 reply
reported 28,033 input / 7 output; the three request rows totaled 82,638 /
252. Steering can duplicate a reply, and even a cancelled reply can contain
last-call tokens. A context-window snapshot is not a spend counter.

The native replies, context updates and any explicitly requested
[`/session-stats`](https://docs.devin.ai/cli/reference/commands) remain in
`Session.records()`. Its request ledger includes prior opens; the command is a
visible prompt, not an automatic query. For since-open totals OAR would need
whole-turn counts (once per turn, including cancellations), uniquely keyed
per-call counts scoped to this open, or a trustworthy lifetime counter with
a synchronous opening baseline. See the [measured rows and reproduction
steps](../../experiments/devin-token-accounting/README.md).

## Monitoring ACU

On an ACU-based plan, a host can watch Devin's estimated spend for one
**native session**, including work done before a resume. Subscribe when the
session opens, before prompting. This JavaScript example replays any retained
opening frames and then receives untrimmed live frames:

```js
let estimatedAcu = null;
const unsubscribe = session.rawEvents(record => {
  if (record.kind !== "frame" || record.sessionId !== session.id ||
      record.body.type !== "usage_update") return;
  const acu = record.body.native?.update?._meta?.["cognition.ai/totalAcuCost"];
  if (typeof acu === "number" && Number.isFinite(acu) && acu >= 0) {
    estimatedAcu = acu;
  }
}, { sessionId: session.id, afterSeq: -1 });
// Keep observing while the session runs; call unsubscribe() when done.
```

Replace the estimate, even when a later reading is lower. Replays are not
new spend. No valid ACU reading means unknown (`null`), not zero; do not
substitute a credits balance. If retention already evicted or elided the
opening frames, a late subscriber may see no reading until the next update.
Without a verified pre-turn baseline, spend **since this open** is unknown.

The host can warn or defer the next prompt at its threshold, or call
`session.abort()` on an active turn. This is not a hard cap: readings and
cancellation can arrive after more work has run. To stop terminals owned by
the aborted turn as well, opt into [process cleanup](#ending-a-turns-processes-on-abort).

## Compaction notifications

Devin emits the Cognition ACP extension notification `_cognition.ai/compaction`
(`{ status: "started" | "completed" | "failed", sessionId, summary? }`). OAR
subscribes to this method, records every notification verbatim, and projects
`started` to `compaction_started`, `completed` to `compaction_ended`
(`outcome: "completed"`), and `failed` to `compaction_ended`
(`outcome: "failed"`). Unrecognized status values stay raw-only.

**Verified:** macOS arm64, CLI `3000.17.16` (`fd34b432f577`), real account,
2026-12-10, running `/compact` after two short turns both without and with
`clientCapabilities: { session: { compaction: {} } }`:

- In both cases Devin emitted `_cognition.ai/compaction` and did not emit ACP
  `compaction_update` or `compaction_summary_chunk`.
- `session/prompt` for `/compact` returned `{ stopReason: "end_turn" }`
  immediately; `_cognition.ai/compaction` `{ status: "started" }` arrived 1 to
  2 ms later, followed by `{ status: "completed", summary }` and display message
  `"Context compacted"` (~4.5 s later), or `{ status: "failed" }` and
  `"Compaction canceled."` when a follow-up prompt arrived while compaction was
  still running.
- On an empty session (Linux x64 `3000.17.16`, logged out), `/compact` returned
  `{ stopReason: "end_turn" }` and emitted only the display message
  `"Nothing to compact."` 1 ms later with no `_cognition.ai/compaction`.
- Because `/compact` has no RPC completion or refusal boundary,
  `manualCompaction` remains unsupported. `sessionCapabilities.compactionEvents`
  stays unset because automatic compaction has not yet been triggered live
  ([test](../../tests/devin/compaction.test.ts)).

## Ending a turn's processes on abort

**What native leaves:** `session/cancel` ends the Devin turn (the prompt
answers `{"stopReason":"cancelled"}`) but the command the turn started keeps
running in the terminal OAR hosts, and the session takes the next prompt
either way.

**Mapped (opt-in):** `SessionOptions.endTurnProcessesOnAbort: true` opts into
the shared ACP cleanup, as for Grok: OAR associates each `terminal/create`
with the turn that asked for it; once an accepted abort's turn closes as
`aborted`, OAR stops that turn's terminals (their process groups) and records
one `cleanup` response on the abort request with the number signalled. Devin
can still read and release the terminals; an earlier turn's terminals and
child sessions are spared.

**Verified:** Linux x64, CLI 3000.14.30821, real account, one turn per run.
With the option, the turn's `terminal/create`
(`command: "sleep 8; touch <marker>"`, no `args`) was answered, the abort
answered `accepted`, the native turn ended `aborted`, and the abort request
recorded `{"kind":"cleanup","result":{"kind":"completed","signalled":1}}`;
the marker never appeared (11 s later) and the next prompt completed. Without
the option the same run's marker appeared and no cleanup was recorded.
Attribution and the record shape are also covered against a fixture
([test](../../tests/devin/turn-terminals.test.ts)).

## Authentication

`devinRuntime.login` runs the CLI's [manual code flow](https://docs.devin.ai/cli/troubleshooting)
in a private terminal. On Linux and macOS the system `script` utility supplies
the terminal. OAR relays the native `auth_url` and asks once for a
`manual_code`. Only the CLI exchanges the code and writes credentials. With
`openBrowser: false`, OAR supplies private browser launchers on Linux and
blocks the macOS launcher through `sandbox-exec`. It refuses this option under
WSL or without the required suppression mechanism. Windows login is unsupported.

Use `devinRuntime.logout` to run `devin auth logout` explicitly. A login
never signs out first. The CLI reports an existing login even for rejected
credentials. OAR checks status and requires a confirmed account for that
case. As elsewhere, `logged_out` describes authentication status. A failed
logout can leave a rejected credential on disk and still read logged out.
If the next login reports the same problem, check the CLI logout directly.
Clear an overriding `WINDSURF_API_KEY` before changing the stored login.

[Reproduce](../../experiments/devin-acp/README.md) with a fresh home and
synthetic authorization server. Linux x64 CLI 3000.17.20 completed the OAR
code exchange, confirmed the account, refused the stale login, logged out
and cancelled without opening a browser. The macOS 3000.12.57 evidence
covers the native flow only.

On 2026-11-21, OAR 0.125.0 read `logged_in` on Devin Pro with CLI
3000.14.30821 (Linux) and listed 169 models. One prompt without a model
override completed on `swe-2-high`, the value of the opening model events
and of `Session.model()` before and after the turn. In a separate open
without a prompt, both the `session/new` reply and `config_option_update`
notifications reported the same model. The completed turn returned
`usage().value.total === null`.

`WINDSURF_API_KEY` is the only environment credential Devin reads;
`DEVIN_API_KEY` is ignored. `devin auth status` exits 0 in every state and
does not see the environment key, so with the key set OAR reports `unknown`
with the key as configured, without checking it.

Devin 3000.12.57 showed the signed-in user in `devin auth status`, then omitted the user section after the server rejected the login and after explicit logout. [Account controls](../../experiments/remembered-accounts/README.md).

## Session MCP servers

OAR accepts credential-free stdio and HTTP entries. It refuses entries with
`env` or `headers` because the native tool environment and storage boundary
are unverified. An earlier check covered only the SQLite store.

## Process ownership, installation, and update checks

The official installer is `curl -fsSL https://cli.devin.ai/install.sh | bash`
(macOS and Linux; Windows has a PowerShell command OAR does not run). Two
installer behaviors shape OAR's plan:

- it refuses to overwrite a regular file at `~/.local/bin/devin`, so OAR
  refuses that case before downloading;
- without a terminal its trailing `devin setup` exits 1 after linking the
  binary, so OAR judges the result by probing the installation again, not by
  the exit code.

Update checks resolve the real executable, read the `distribution` marker
at `../distribution` relative to its directory, and fetch that channel's
manifest. A missing or unrecognized marker makes the installation
unsupported for update checks; Homebrew, desktop and enterprise-portal
installs update through their own channel. There is no
`upgrade`: `devin update` asks for confirmation and has no `--yes`.

## Side effects of reading

`orient()` at its default depth reads neither of the following. Depth
`models` runs `listModels`; `include: ["customization"]` runs the skill
catalog.

Model listing opens a native session in the listing `cwd` without
prompting it, then sends `session/delete` when `initialize` advertises
`delete`, `session/close` when it advertises only `close`, and neither
otherwise. On 3000.12.57, `session/delete` removes the entry from
`session/list` and `sessions.db`; `session/close` unloads it but leaves the
row. Listing creates Devin's session database, config and a lock file. The
skill catalog can create config, telemetry and plugin-lock files and attempts
feature-flag and telemetry connections even without an account; no switch to
disable them was found.

## Verification and open gaps

CI has no `aimock` backend for Devin because it talks ConnectRPC to
Cognition's servers; live verification covers one Linux `3000.14.30821`
`logged_in` read, model list, an `swe-2-high` turn, the
[shell command line](#shell-commands), [steering](#steering),
[abort cleanup](#ending-a-turns-processes-on-abort), and the macOS `3000.17.16`
[compaction notifications](#compaction-notifications) above. On `3000.17.16`,
`initialize` still does not advertise `sessionCapabilities.systemPrompt` (passing
`systemPrompt` on `session/new` deserializes per ACP schema without persisting or
applying it).
Still open: automatic compaction trigger, rate-limit and quota payloads,
tool-call detail, child attribution, installer runs on Linux and Windows, and
skill queries on macOS and Windows.

## Failures

ACP `-32000` maps to `auth` as for every ACP runtime (`[env]` observed on a
logged-out `session/prompt`: "Please log in to use Devin."). Any other JSON-RPC
error (`[env]` observed `-32603` at `session/new` with an invalid key) whose
message says authentication is required, the API key is invalid or the user is
not logged in also maps to `auth`: a `RuntimeFailureError` at open or model
selection, or a failed turn on `session/prompt`
([classifier](../../packages/oar/src/runtimes/devin/session.ts),
[failure evidence](../spec/runtime-matrix.md#failure-evidence)). `devin acp`
speaks ConnectRPC, so `aimock` cannot script its provider and no other failure
cause or reset time has been observed.
