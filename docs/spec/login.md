# Runtime login

`runtime.login(installation, interaction, options?)` logs an installation in
through the runtime's own login, without a terminal.
`runtime.logout(installation, options?)` logs it out through the runtime's
own logout ([below](#logout)).
`runtime.authStatus(installation, options?)` says whether it is logged in.
All three are independent of sessions, like [account usage](account-usage.md) and
[updates](update.md). The
[TypeScript contract](../../packages/oar/src/contracts/login.ts) defines the
results; the interaction is the existing
[`ProviderLoginInteraction`](../../packages/oar/src/contracts/provider-auth.ts)
that pi's provider login already uses.

## Principles

- **The runtime's own login, its own store.** oar drives each runtime's login
  command, protocol or SDK call and never handles tokens: they land where the
  runtime keeps them (`~/.claude`, `$CODEX_HOME`, the macOS Keychain,
  `~/.cursor/sdk/auth.json`). Cursor's SDK saves through a store oar passes,
  which hands what it saves to the SDK's own file store unread; in Cursor's
  subprocess mode that store is in the login's child, and only the decision
  to save crosses to the host.
- **No secret leaves a login.** Events carry only what a person opens or
  types: a sign-in URL, a device code and its URL, guidance. A code the
  person pastes back is written to the runtime's stdin and nowhere else. A
  `detail` is one line in the runtime's own words (its failure message, never
  a log or stderr tail), with every pasted code and anything token-shaped
  redacted. Nothing a login process prints reaches the host's output:
  `OAR_CHILD_STDERR=inherit` does not apply to it. (Cursor's SDK, in the host
  process, prints nothing once oar takes its URL, except a warning, with no
  secret in it, when a backend lacks `POST /auth/poll`.)
- **Never log out first.** oar never drives a path that clears the stored
  credentials before the new ones exist (`codex login` does; oar uses codex's
  app-server instead). Kimi is an explicit native exception to preservation
  on failure: it may mark a rejected refresh invalid or save new credentials
  before model provisioning fails. After a failed, timed-out or cancelled
  Kimi login, re-read `authStatus`; the outcome does not promise unchanged
  credentials. OAR does not roll back native writes. Cursor's SDK ignores an abort once the browser sign-in
  is done and saves its new key anyway; the store oar passes it refuses that
  save once the login has ended.
- **Success is final.** Once the runtime reports success it has stored the
  new login, so a deadline or an abort that arrives after that (claude flushes
  telemetry for a few seconds before it exits; cursor's SDK may still be
  writing its key) yields neither `timed_out` nor `cancelled`: the status
  query decides, and when it cannot answer (it failed, or the caller aborted)
  the result is `logged_in` without an account.
- **The status decides.** A login that the runtime reports as successful is
  confirmed with the runtime's own status query: one that still reads logged
  out is `failed` / `not_logged_in`. The query honours the caller's abort.
- **Bounded and cancellable.** Each runtime has a deadline (the person's time
  in the browser included); `options.timeoutMs` overrides it. Aborting
  `interaction.signal` stops the login process and everything it started (its
  process group on POSIX, its process tree on Windows; for cursor, the SDK's
  poll and any save after it) and resolves `cancelled`. The deadline bounds
  the login, not the call: the status query after a success (up to 20 s) and
  the 10 s grace a process that ignores the stop signal gets can take a call
  past `timeoutMs`.
- **Not serialized.** oar does not stop two logins from running at once;
  whether a host allows that is its own policy.
- **`login` changes the machine.** oar never calls it on its own; a host
  calls it on a person's request. `authStatus` never starts a login flow and returns no secret; a native
  status query may contact its service or refresh stored credentials.
- **Status reads have a whole-call deadline.** `AuthStatusOptions.timeoutMs`
  bounds startup and the complete read. At that deadline `authStatus` returns
  `unknown` with a timeout `detail`, without waiting for process cleanup.
  Any processes it started continue their normal owned shutdown in the
  background, including the default 10 s grace and SIGKILL escalation. Native
  failures and unreadable configuration can still return `unknown`. This does
  not change the joined cleanup of `login`, `logout`, or Qwen provider settings.
- **Absent where oar never drives it.** A runtime whose login oar would
  refuse on every machine has no `login` member
  ([capabilities](../design/capabilities.md)).
  `unsupported` is only for what the machine decides, its
  installation or its version.

A reader that cannot use the installed CLI version returns `unknown`, never
`logged_out`, with optional `code: "version_unsupported"`, `installedVersion`
and `requiredVersion`. Antigravity checks its stable `1.5.0` floor before
`agy models`, independently of installation discovery. Missing version data
causes a bounded local version query within the status call's deadline.
See [adapter version requirements](orientation.md#adapter-version-requirements).

## Pi provider authentication

### Official external Pi

`createPiCliProviderAuth(installation, { env })` is available from both
`@botiverse/oar` and `@botiverse/oar/runtimes/pi`. Supply the official
standalone Pi probe result and the same environment as the RPC session.
Linux and macOS need the system `script` utility for an interactive terminal.
On macOS, OAR uses the system `/bin/bash` and `/bin/cat` to feed `script`
through a pipe because BSD `script` rejects Node's socket as standard input.
Windows is unsupported. This surface explicitly allows only Google's AI
Ultra plan in Pi 1.9.0 or later. An empty `loginProviders()` means the host
should hide the option. Unsupported installations and provider ids reject
operations without launching another installation.

```ts
const pi = createPiRuntime({ execution: "subprocess", command: "pi" });
const installation = await pi.installation({ env });
if (installation.kind === "available") {
  const auth = createPiCliProviderAuth(installation, { env });
  for (const provider of auth.loginProviders()) {
    const status = await auth.status(provider.providerId);
    // Offer auth.login(provider.providerId, "oauth", interaction) or
    // auth.logout(provider.providerId) at the user's request.
  }
}
```

`login` runs `pi auth login google-ai-ultra --no-browser`. Show the
`auth_url` privately and keep the following `info` disclosure and its terms
link visible in full. Treat the `manual_code` prompt as secret input for the
final browser URL. Close it when its signal aborts, including when a local
browser completes first. The login URL belongs only in the interactive
challenge. Neither URL belongs in chat, logs, traces or session events.
The CLI handles the exchange and saves the credential. OAR checks that Pi
reported a save and that the credential is configured. Cancelling after Pi
reports the save skips its catalog refresh. OAR still checks local status.

`status` uses `pi auth check --provider google-ai-ultra --json --no-refresh`.
Only an explicit missing credential means `configured: false`. An unreadable
check rejects. A stored credential can be expired or revoked. If Pi explicitly
requests another login during a turn, the outcome has `failure: "auth"` and
`credential: "rejected"`. A generic refresh error alone does not establish
rejection. `logout` runs `pi auth logout google-ai-ultra`.

### Embedded SDK

`createPiProviderAuth({ authPath?, modelsPath? })` is available from both
`@botiverse/oar` and `@botiverse/oar/runtimes/pi`. The Pi entry loads no other
runtime adapter. The facade uses Pi's provider registry, login flows and
credential store; it is separate from `Runtime.login`.

`login(providerId, method, interaction, options?)` accepts
`ProviderLoginOptions.getDeviceId` and `agentName`, passed to Pi's
`ModelRuntime.login` unchanged. The host owns a stable installation UUID and
returns it from `getDeviceId`; OAR neither generates nor persists one. Pi's
"Sign in with ChatGPT" requires it and rejects a missing or invalid UUID.
Other flows call the getter only if they need it. `agentName` is the host's
login identity hint, with Pi's native default when omitted.

`ProviderLoginPrompt.signal` carries cancellation for that specific prompt,
including Pi closing a manual-code prompt after a browser callback wins.
Pi prompts also receive the host's `interaction.signal`; either cancellation
rejects a pending prompt even if the host callback does not settle. Hosts
should close the corresponding input UI when that signal aborts. Aborting
the host signal cancels the whole login; closing one prompt does not by
itself cancel the whole flow. Provider login rejects on cancellation, unlike
the separate runtime-login result union.

API keys supplied to `setApiKey` or secret prompts in `login(..., "api_key", ...)`
are literal values. Before Pi stores them, OAR escapes every `$` as `$$` and
a leading `!` as `$!`, using Pi's native config-value syntax. Resolving the
stored value yields exactly the supplied key, without shell execution or
environment expansion. OAuth answers and non-secret provider settings keep
their native semantics. Existing hand-written credentials and `models.json`
are not rewritten; resolved reads of those files retain Pi's command and
environment-reference behavior. Stored metadata reads
(`listProviders({ resolve: false })`) remain non-resolving.

`subscription` is optional in the contract, on an OAuth `LoginProviderMethod`
and on `ProviderAuthStatus`, and absent when the backend does not say. Pi
always says: each OAuth method carries Pi's `isSubscription`, and an OAuth
status Pi's subscription check (`false` for an API key). `status(id)` of a
provider the backend does not know is `{ providerId, configured: false }`
on both facades, never an error.

## OpenCode provider authentication

`createOpencodeProviderAuth(installation, { env?, timeoutMs?, loginTimeoutMs?, idleMs?, loopback? })`
is available from both `@botiverse/oar` and `@botiverse/oar/runtimes/opencode`,
for OpenCode 2 only (OpenCode 1 is refused with `OpencodeProviderAuthError`
kind `version_unsupported`). It returns a `ProviderAuthFacade` with `close()`,
backed by an owned `opencode serve` and OpenCode's own `integration.*` and
`credential.remove` operations; OAR never touches OpenCode's credential
files. `timeoutMs` (30 s) is one budget for startup and readiness and bounds
each request, `loginTimeoutMs` (10 minutes) bounds the wait for the person,
`idleMs` (5 s) is the idle shutdown. The server runs in the user's home, so
it loads their global OpenCode configuration and plugins (it may install
plugins and start MCP servers; OAR turns off its update check and model
catalog fetch), and every call after an idle shutdown starts a new one
first (1.4 to 2.5 s on 2.2.7). It stops when OAR's process dies, SIGKILL
included. Cancellation, prompts and secrets follow the Pi facade above: an
aborted `interaction.signal` rejects with its reason, and keys and pasted
codes never appear in a result or an error. OpenCode does not say whether
an OAuth sign-in is a subscription, so `subscription` is always absent. A
completed sign-in, OAuth or key, replaces the integration's earlier stored
credentials; when removing one fails the sign-in still succeeds and an
earlier credential may remain. `logout` removes them and leaves environment
variables alone. `loopback: "refuse"` rejects, with kind
`loopback_required`, an OAuth attempt whose browser must return to a
loopback address on the server's machine, for hosts whose person signs in
from elsewhere. The mapping, process lifetime and evidence are on the
[OpenCode page](../runtimes/opencode.md#provider-authentication).

## Qwen provider configuration

`createQwenProviderAuth(installation, { cwd?, env?, timeoutMs? })` is separate
from `Runtime.login`. Its native `listProviders()` metadata and
`connect({ providerId, apiKey?, baseUrl?, protocol?, wireApi?, modelIds?, scope? })`
configure Qwen providers through ACP. It has no OAuth or logout operation.
Connect's `success: true` confirms configuration completion, not that the
provider accepts the key. Scope omission is the native runtime's choice,
not an OAR default. `existingConfig` is settings-file metadata, not login
status; use the runtime's `authStatus` for local credential observation.
See [Qwen's mapping](../runtimes/qwen.md#provider-setup) for coverage, process
costs, error codes, secret handling and indeterminate write outcomes.

## Environment

`LoginOptions.env`, `LogoutOptions.env` and `AuthStatusOptions.env` use the
same overlay as [`SessionOptions.env`](runtime-matrix.md#session-environment):
strings set variables, `null` removes them and omitted keys inherit. OAR does
not change the host's `process.env`. Pass the same map to authentication and
sessions to keep credential directories, proxies and executable lookup
consistent. Login and logout confirmation queries receive that map too.
OAR-owned overrides still win, including browser suppression and Claude's
`CLAUDECODE` removal.

Antigravity, Claude, Codex, CodeBuddy, Devin, Factory, Grok, Kimi, Muse and Qoder apply the overlay to their authentication processes, and Qwen applies it to its local `authStatus` reader.
Cursor's SDK runs in the host process by default: its three authentication
methods then reject any nonempty `env` with `UnsupportedOptionError`
(`option: "env"`) before loading the SDK, as its sessions do. An empty map is
a no-op. In Cursor's subprocess mode each method runs the SDK in a one-shot
Node child whose environment is the overlay over the runtime's `envBase`
([execution modes](../runtimes/cursor.md#execution-modes)). A runtime whose
sessions refuse `env` also refuses it for login, logout and authentication
status.

### Explicit login-shell environment

`userShellEnvironment({ command?, args?, timeoutMs?, signal? })`, from the Node entry
`@botiverse/oar`, runs the configured `$SHELL` once and returns
`{ env, changedVariables }`. Calling authentication or opening a session never
invokes it implicitly. There is no cache or mutation of the host environment.

```ts
import { claudeRuntime, userShellEnvironment } from "@botiverse/oar";

const { env, changedVariables } = await userShellEnvironment({ timeoutMs: 10_000 });
const installation = await claudeRuntime.installation({ env });
if (installation.kind !== "available") { throw new Error("Claude is unavailable"); }
// interaction presents the login URL and requests the user's pasted code.
await claudeRuntime.login(installation, interaction, { env, openBrowser: false });
const session = await claudeRuntime.session(installation, { cwd, env });
// changedVariables contains names only. Never log or record env.
```

The helper starts an interactive login shell with closed stdin and no terminal,
then captures a JSON snapshot between random delimiters. By default it runs
`process.execPath -e` to write the snapshot. Node SEA hosts and compiled Bun
binaries cannot evaluate that script, so the default path refuses them before
any shell starts. Bun detection uses its
[documented standalone flag](https://bun.sh/docs/bundler/executables#detecting-standalone-mode-at-runtime);
older Bun builds without that flag are also refused on the default path.

A single-file host can instead provide its own executable and capture subcommand:

```ts
import { userShellEnvironment, writeShellEnvironmentCapture } from "@botiverse/oar";

// Register this handler for the host's internal capture subcommand.
function captureEnvironment(marker: string): void {
  writeShellEnvironmentCapture(marker);
}

// In the parent host, when explicitly requesting the login-shell snapshot:
const snapshot = await userShellEnvironment({
  command: process.execPath,
  args: ["internal-capture-environment"],
  timeoutMs: 10_000,
});
```

The host routes `internal-capture-environment <marker>` to that handler before
starting its normal application, then lets stdout drain and exits successfully.
The exported writer only writes `marker + JSON.stringify(process.env) + marker`
to stdout; call it only inside the private capture subprocess. It does not
start a shell, exit the process, parse arguments or log anything else.

With `command`, OAR runs `command ...args <marker>` inside the configured login
shell, quoting the executable and every argument as literal words in that
shell's dialect. It does not evaluate a command or argument as shell code.
Arguments default to an empty array; nonempty `args` without `command` are a
`RangeError`. OAR skips Node/SEA/Bun eligibility checks for this explicit path
and does not inject `ELECTRON_RUN_AS_NODE`, so the host's own subcommand routing
remains in control. The default evaluator still enables Electron's Node mode
and removes or restores that helper override in its result. Both paths share
the same parser, deadline, cancellation, output limit and environment comparison.

Profile chatter outside the delimiters is ignored. Bash and Zsh use POSIX
quoting; fish, Nushell and PowerShell use their own quoting and invocation.
The approach follows [VS Code's shell-environment capture](https://github.com/microsoft/vscode/blob/main/src/vs/platform/shell/node/shellEnv.ts).
A startup script that waits for interaction is bounded by the default ten-second
deadline. Cancellation or the deadline kills the capture's process group.
The combined stdout/stderr limit is 2 MiB. No shell output is forwarded, even
with `OAR_CHILD_STDERR=inherit`, and no partial environment is returned.

`env` is the complete shell snapshot, plus `null` for inherited variables the
shell removed, so it can be passed directly as an overlay. It contains secrets.
`changedVariables` lists the names of changed variables selected by the
[shell environment reader](../../packages/oar/src/shared/shell-environment.ts).
Errors retain no output, environment values or native
error cause.

Failures reject with `UserShellEnvironmentError`; its `reason` is:

| Reason | Meaning |
| --- | --- |
| `no_node_runtime` | Node SEA or compiled Bun host, or a Bun version without a reliable standalone flag. Without `command`, the helper refuses before starting the shell. Supply a capture subcommand through `command`/`args`, or an env map directly. |
| `unsupported_platform` | Windows has no supported login-shell capture. Authentication env overlays still work on Windows. |
| `shell_not_set` | `$SHELL` is missing or blank. |
| `shell_unavailable` | The configured shell could not start. |
| `shell_failed` | The shell or capture command exited unsuccessfully or was signalled. A command not found inside a successfully started shell is also reported here; private shell diagnostics are not inspected. |
| `timed_out` | Shell startup or output collection exceeded the deadline. |
| `cancelled` | The caller aborted the operation. |
| `invalid_output` | No single complete, valid environment snapshot was returned. |
| `output_too_large` | Profile output and the snapshot exceeded the capture limit. |

The helper does not detect whether a user has a registered login session.
Under a service user without one, the returned environment may lack
`XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`. Availability of a keychain or
secret service is not guaranteed. The host decides whether and when to use the
snapshot. It can also supply its own env map without calling this helper.

A host-provided capture subcommand must call
`writeShellEnvironmentCapture(marker)` before the host's startup code modifies
`process.env`. This preserves the environment produced by the login shell.

Native Bash, fish and Nushell capture is repeatable with
[`experiments/user-shell-environment.ts`](../../experiments/user-shell-environment.ts).
The custom command path also has executable-script regressions, including literal
arguments under Bash, fish and Nushell when those shells are installed.
PowerShell invocation is covered by quoting tests; native PowerShell capture
has not been verified. Installation, usage, model and inventory readers and
`orient` accept the same explicit `env`; in-process readers refuse an override
they cannot isolate. See [reader environments](orientation.md#environment).

## Interaction

`options.openBrowser` permits the runtime to open a browser on the machine
where it runs, and defaults to `true`. Pass `false` for a remote web login:
the runtime opens no local browser, and the caller can present the URL on
the person's device. URL and code events, pasted-code input and login
results are unchanged. `true` permits opening; it does not make a runtime
that normally opens no browser start one.

The driver calls `interaction.onEvent` with:

| Event | When |
| --- | --- |
| `auth_url` | A URL to open and sign in at; `instructions` says what follows (a code to paste back, or nothing). |
| `device_code` | A code to enter at `verificationUri`. |
| `info` | The runtime's guidance, e.g. a setting the account needs. |

When the runtime needs a code pasted back, it asks
`interaction.prompt({ kind: "manual_code", message, placeholder })` and
writes the answer (whitespace removed) to the runtime's stdin. A code the
runtime rejects as malformed asks again. A prompt still open when the login
settles (the browser finished the sign-in on this machine) is moot; the
caller closes it. A prompt or event handler that throws stops the login with
`failed` / `interaction_failed`.

## Login results

| Kind | Meaning |
| --- | --- |
| logged_in | Logged in; `account` carries what the runtime's status reports (`email`, `plan`, `method`, and `expiresAt` when the stored credential expires and the runtime does not renew it: cursor's key). `plan` is the name the runtime shows the user for the plan (falling back to the native plan code when the runtime exposes no display name). |
| failed | Not logged in; `reason` below, `detail` one line in the runtime's words with secrets redacted. |
| cancelled | `interaction.signal` aborted before the runtime reported success; the login process was stopped. |
| unsupported | oar cannot drive this runtime's login; `reason` below. |

| Failure reason | Meaning |
| --- | --- |
| timed_out | The deadline passed before the runtime reported success; the login process was stopped. |
| rejected | The runtime reported that the login failed. |
| not_logged_in | The runtime reported success, yet its status says logged out. |
| interaction_failed | The caller's `prompt` or `onEvent` threw. |
| process_failed | The executable is no longer there (looked up as the installation probe does, before anything is spawned, so alike on every platform; `detail` names the command), the login process could not start, or it ended without a result. |

| Unsupported reason | Meaning |
| --- | --- |
| unsupported_installation | Not the installation the login runs on: a machine-installed executable for claude and codex, the bundled SDK for cursor. |
| browser_suppression_unavailable | OAR cannot prevent the runtime (Antigravity, Devin, Grok or Kimi) from opening a local browser on this host or safely place its private browser-suppression helper outside the working directory. Nothing is launched. |
| version_unsupported | The installed version predates the login path oar drives (for cursor, an SDK without `Cursor.auth`); `detail` names the floor. An unreadable version is tried, not refused. |

## Status results

`logged_in` (with `account` when the status names one), `logged_out`, or
`unknown` when the status query failed, answered in a way oar cannot read, or
found local configuration without establishing a login; never a guess either
way. `source` names the native command, SDK call or
configuration observed. `logged_out.detail` can give setup guidance and the
limits of that observation. A logged-out status may include `lastAccount`
with the email or display name the runtime still remembers. A host can label
it as the previous sign-in. It confers no session access.

The `unknown` variant has an optional `configured?: readonly string[]`. A
nonempty list means the reader observed local authentication configuration
from those sources without validating it. Each entry names only a source
kind and location, such as `environment: OPENAI_API_KEY` or
`user settings: security.auth.apiKey (openai)`, never a credential value.
These labels do not select an effective provider or prove remote validity.
Query failures omit `configured`; its absence does not mean no configuration
exists. Hosts can distinguish configured-but-unverified from unreadable
status without parsing `detail`. Readers omit the field rather than return
an empty list.

`LoginAccount.credential` optionally reports account versus API-key form;
`metering` independently reports plan versus usage billing; `trainingOptIn`
optionally reports an explicit local data-training opt-in or opt-out setting
when the runtime exposes one (for example Muse Code's local Contributor mode
setting in `$XDG_CONFIG_HOME/muse/settings.json` or `MUSE_CONTRIBUTOR_MODE`),
omitted when unset locally so OAR never guesses remote policy and never mutates
user settings; `accountId`
optionally reports a stable native account identifier (Claude's matched
`.claude.json` `oauthAccount.accountUuid` and Codex's `$CODEX_HOME/auth.json`
`tokens.account_id` when Codex is in file-store mode and, when email is known,
matches `tokens.id_token`, read without returning tokens). Unknown facts stay
absent. A configured key or stored login is not proof of remote validity.
Native status may refresh credentials; only `AuthStatusReader.localOnly: true`
declares no network, refresh or key-command execution. The
[orientation](orientation.md) local depth calls only declared readers.

## Per runtime

| Runtime | login drives | authStatus reads | Verification notes | Deadline |
| --- | --- | --- | --- | --- |
| claude | `claude auth login` over pipes: relays the URL, prompts `manual_code` for the `code#state` the page shows | `claude auth status --json` (`loggedIn`; exit 0 logged in, 1 logged out) | | 15 min |
| codex | app-server `account/login/start { type: "chatgptDeviceCode" }`: relays the device code; codex polls | `codex login status` (exit 0 logged in; exit 1 with `Not logged in` logged out) | | 16 min |
| cursor | `Cursor.auth.login({ openBrowser: false })` in process: relays the URL from `onLoginUrl`; the SDK polls; its save goes through a store oar passes, which refuses it once the login has ended | `Cursor.auth.status` (the stored login only, not `CURSOR_API_KEY`; `email` and the key's expiry) | `@cursor/sdk` 1.5.3 (the pinned peer) | 15 min |
| codebuddy | private stream-json `initialize` then `authenticate`, native URL callback | private `initialize.account`: object / null / absent; non-empty `CODEBUDDY_API_KEY` instead yields `unknown` with a configured source label | international 2.178.1, Linux arm64 verified; generic `auth_failed` is process failure, not user denial | 5 min |
| qoder | `qodercli login` over pipes: relays the authorization URL | `qodercli status --output json` (`logged_in`) | native 1.1.78 verified | 5 min |
| antigravity | `agy acp --login` over pipes: relays the Google URL, prompts `manual_code` for the code or landing URL ([login](../runtimes/antigravity.md#login)) | `agy models` (exit 0 logged in; exit 1 with `Please sign in` logged out; a remote call) | 1.5.5 verified | 15 min |
| kimi | `kimi login [--region mainland-cn\|global]`: relays the device code; Kimi polls and provisions models | ACP `initialize` then `authenticate {methodId: "login"}`, no session; readiness, not proof of remote credential validity | 2.3.3 verified | 16 min |
| qwen | none: native `qwen auth` removed; configure a provider externally | local user/system credential presence; configured means `unknown`, absent in scope means `logged_out` with a workspace caveat | 0.26.2 source verified | status: 20 s |
| devin | [Private terminal](../runtimes/devin.md#authentication), `auth_url` and `manual_code` on Linux and macOS. No Windows login. Existing credentials require status confirmation. | `devin auth status` (exit 0 across states; `Not logged in.` and server-rejected keys logged out; corrupt credentials or unreachable server checks `unknown`; non-empty `WINDSURF_API_KEY` yields `unknown` with `configured: ["environment: WINDSURF_API_KEY"]`) | 3000.12.57 floor, 3000.17.20 tested on Linux | login 10 min, status 30 s |
| grok | `grok login --device-auth` over pipes: relays the device code from its `accounts.x.ai` URL; Grok waits for the browser confirmation ([login](../runtimes/grok.md#login)) | `grok models` (`You are logged in with <method>.` logged in, with that method; `You are not authenticated.` logged out; neither `unknown`) | 1.0.77 verified | 15 min |
| factory | droid's own ACP entry `droid exec --output-format acp`: `initialize` declaring `elicitation.url`, then `authenticate {methodId: "device-pairing"}`; relays the URL from `elicitation/create` as `auth_url`, accepts it, and droid polls until the person confirms ([login](../runtimes/factory.md#login)) | the same entry's `auth/status` (`unauthenticated` logged out; `authenticated` logged in; a `FACTORY_API_KEY` droid reports without checking it is `unknown` with that configured label) | 1.12.1 verified up to the URL; 1.17.2 verified live OAuth `device-pairing` login (`auth.v2.file` + `auth.v2.key`), `auth/status` email readback, and OAuth logout | 15 min |
| muse | MSP `account/loginStart { type: "deviceCode" }` over `muse serve`: relays `{ verificationUrl, userCode }` as `device_code`, waits for `account/loginCompleted`, confirms with `account/read`, and sends `account/loginCancel` on abort ([login](../runtimes/muse.md#login-logout-contributor-mode-and-account-usage)) | MSP `account/read` (`loggedOut`, `envKey`, `apiKey`, `accountLogin`); for `accountLogin`, also reads local Contributor mode (`MUSE_CONTRIBUTOR_MODE` / `settings.json` `contributor_mode_enabled`) read-only into `trainingOptIn` when explicitly set | 1.4.25 binary verified for `loggedOut` and `envKey`, plus fake-MSP device-code login and Contributor mode tests; live Meta OAuth sign-in unverified | 16 min |
| opencode | none: OpenCode 2's per-provider sign-in is on `createOpencodeProviderAuth` | none | | |
| pi | not yet | not yet | | |
| dsh | none | none | | |
| bottega | none: keys come from env, `BOTTEGA_HOME/.env`, `settings.json` (`BOTTEGA_KEY_<ID>`), or Codex `CODEX_HOME/auth.json` | none | | |
| pi-durable | none: credentials belong to the host-owned `Harness` | none | | |

The verification notes describe observed versions. The minimum version
for Claude's pasted login flow is 2.1.126, for Codex device-code login it
is 0.118.0, and for the standalone Antigravity CLI it is 1.5.0.
[Claude](../../packages/oar/src/runtimes/claude/login.ts),
[Codex](../../packages/oar/src/runtimes/codex/login.ts),
[Antigravity](../../packages/oar/src/runtimes/antigravity/version.ts).
The [runtime pages](../runtimes/README.md) record each login path's caveats.
Claude normally attempts to open a browser; from its login floor (2.1.126),
`openBrowser: false` overrides `BROWSER` only for its login child process,
using a harmless executable. Codex's device-code login
never opens one, nor does Muse's MSP `deviceCode` login over `muse serve` or Factory's device pairing (droid hands the URL to OAR), and OAR always passes `openBrowser: false` to Cursor's SDK,
regardless of this option. Qoder suppresses its browser with a per-login
`BROWSER=www-browser` override. CodeBuddy uses a login-only `BROWSER=true`
override on POSIX and `<SystemRoot>/System32/hostname.exe` on Windows; its native
URL helper honors this setting without launching a browser. Devin's manual token
flow (`devin auth login --force-manual-token-flow`) still attempts to launch a
browser: with `openBrowser: false`, OAR runs it under `/usr/bin/sandbox-exec`
on macOS (blocking LaunchServices, `/usr/bin/open` and `/usr/bin/osascript`) or
places a private no-op `xdg-open`, `gio`, `gnome-open`, `kde-open` and
`wslview` directory first on `PATH` (and in `BROWSER`) on native non-WSL Linux.
Kimi ignores `BROWSER`: OAR places a private
no-op `xdg-open`, `open` or `powershell.exe` first on only the login child
PATH, then removes it after the child exits; Antigravity (which also ignores
`BROWSER`) gets the same `xdg-open` or `open`, and Grok a login-only
`BROWSER=true`. Neither is suppressed on Windows (agy starts `rundll32.exe` by
absolute path; Grok's use of `BROWSER` there is unverified). Unsupported platforms (including WSL or missing `sandbox-exec` for Devin) or an
unusable temporary location return `browser_suppression_unavailable` before
launch. The other runtimes have no runtime login member.
Pi's [provider logins](#pi-provider-authentication) use `createPiProviderAuth`
for SDK flows and `createPiCliProviderAuth` for the official application
([pi page](../runtimes/pi.md#process-ownership-installation-login-and-account-usage)).
OpenCode 2's are on `createOpencodeProviderAuth`, whose `loginProviders()`
lists OpenCode's integrations with their OAuth, key and environment methods
([OpenCode page](../runtimes/opencode.md#provider-authentication)).

Kimi accepts `KimiLoginOptions.region` (`"mainland-cn"` or `"global"`) on
`kimiRuntime.login`. Omission preserves native resolution: endpoint env
overrides, persisted OAuth reference, install marker, then mainland China.
The native login does not report the selected region or account identity, so
OAR invents neither. Login can also write managed provider/model configuration
and the default model. The ACP authentication gate reads cached credentials
without refreshing them; OAR has not established that the whole ACP startup
is local-only, so it has no `localOnly` declaration. See [Kimi](../runtimes/kimi.md#runtime-login-and-logout)
for side effects and the repeatable local OAuth test.

## Logout

`runtime.logout(installation, options?)` signs the installation out the way
the runtime itself does, and resolves a `LogoutResult`. It is absent on a
runtime oar does not sign in.

- **The runtime's own logout, never a file.** oar runs the runtime's logout
  command or SDK call (`claude auth logout`, `codex logout`,
  `Cursor.auth.logout`) and never deletes a credential file or Keychain entry
  behind its back. What a logout removes, and whether it also revokes the
  credential on the vendor's side, is the runtime's own behaviour; each
  runtime page says what it does.
- **The status decides.** After the logout ran, oar reads `authStatus`: when
  it reads logged out the result is `logged_out`, whatever the logout itself
  answered. A runtime that was logged out already answers in its own words
  (`Not logged in`), and the result is `logged_out`. A logout that succeeded
  while the status still reads logged in is `failed` / `still_logged_in`,
  with a `detail` saying what the status read; never `logged_out`. When the
  status cannot tell (`unknown`), the runtime's own report decides, as for a
  login: a logout that succeeded is `logged_out`, one that failed is its
  failure.
- **The environment is not touched.** A credential outside the runtime's
  own store, such as `ANTHROPIC_API_KEY` or `CURSOR_API_KEY`, stays. Where
  the runtime's status reads it (claude's does), the result is
  `still_logged_in`; where it does not (codex's and cursor's), the result is
  `logged_out` while the runtime may still use the variable.
- **No secret leaves a logout,** as for a login: nothing the logout process
  prints reaches the host's output (its stdin is closed, and
  `OAR_CHILD_STDERR=inherit` does not apply to it), and a `detail` is one
  line in the runtime's own words, redacted.
- **Bounded.** Each runtime has a deadline for its logout;
  `options.timeoutMs` overrides it. Past it the logout process and everything
  it started are stopped (its process group on POSIX, its tree on Windows),
  and the status still decides. The status query after it has its own
  deadline (20 s) when `timeoutMs` is not given, else the rest of
  `timeoutMs`, but at least one second; with that minimum and the kill
  grace a process that ignores its stop request gets, a logout can end
  slightly after `timeoutMs`. There is no abort signal: a logout is short.
- **`logout` changes the machine.** oar never calls it on its own, and does
  not serialize it against a login; that is the host's policy.

| Kind | Meaning |
| --- | --- |
| logged_out | The runtime's status reads logged out after its logout ran, or, when the status cannot tell, the runtime reported that its logout succeeded. |
| failed | The logout failed, or it succeeded and the status still reads logged in; `reason` below, `detail` one line with secrets redacted. |
| unsupported | oar cannot drive this runtime's logout: `unsupported_installation` or `version_unsupported`, as for a login. |

| Failure reason | Meaning |
| --- | --- |
| still_logged_in | The runtime's logout succeeded, yet its status still reads logged in: credentials from the environment or another source. |
| rejected | The runtime reported that the logout failed. |
| timed_out | The deadline passed before the logout finished; it was stopped. |
| process_failed | The executable is no longer there (looked up before anything is spawned), or the logout could not start or ended without a result. |

| Runtime | logout drives | Server side | Verification notes | Deadline |
| --- | --- | --- | --- | --- |
| claude | `claude auth logout`, stdin closed | revokes the stored claude.ai OAuth refresh token, best effort | 2.1.41 | 60 s |
| codex | `codex logout`, stdin closed | revokes a stored ChatGPT login's token, best effort (from 0.122.0); an API key is only deleted | 0.15.0 | 60 s |
| cursor | `Cursor.auth.logout()` in process, with the SDK's own store | nothing: the minted key stays valid until it expires or is revoked in the dashboard | `@cursor/sdk` 1.5.3 (the pinned peer) | 20 s |
| kimi | ACP `initialize` then `logout`; reads authentication again afterward | removes the native credential slot and managed model configuration; no server-side revocation | 2.3.3 verified | 60 s |
| antigravity | ACP `initialize` then `logout`; reads `agy models` afterward | removes its stored token file; server-side revocation not observed | 1.5.5 verified | 60 s |
| grok | `grok logout`, stdin closed; reads `grok models` afterward | clears its cached sign-in; server-side revocation not observed | 1.0.77 verified | 60 s |
| factory | ACP `initialize` then `logout`; reads `auth/status` afterward; a set `FACTORY_API_KEY` is `still_logged_in` | clears droid's stored sign-in; server-side revocation not observed | 1.12.1 verified (signed out) | 30 s |
| codebuddy | stream-json control request `{subtype: "logout"}`; reads `initialize.account` afterward | clears the local sign-in; no server-side revocation | 2.183.0 verified | 60 s |
| devin | `devin auth logout` | clears stored login, server revocation unverified | 3000.12.57 | 30 s |
| muse | `muse logout`, stdin closed; reads MSP `account/read` afterward | clears stored local login; server-side revocation unverified | 1.4.25 | 30 s |
| bottega, dsh, opencode, pi, pi-durable, qoder, qwen | no `logout` (pi's provider logouts are on its [auth facades](#pi-provider-authentication), OpenCode 2's on `createOpencodeProviderAuth`; qoder signs out only in its interactive UI) | | | |

## CLI

`oar account login`, `oar account status` and `oar account logout` run these from a
terminal; their flags, output and exit codes are in the
[CLI reference](../../packages/cli/README.md#commands).


## Machine/user status scope

`authStatus()` observes this user's authentication on this machine, rather
than whether a session in one particular workspace can run. It has no `cwd`
or `launchArgs` option. Qwen's local reader includes the session environment
(inherited plus `env` overlay), user and system `security.auth` and
`settings.env`, variables referenced by `modelProviders` entries' `envKey`,
user-level `.env` files independent of a workspace walk, and Vertex ADC file
existence. Project settings, workspace `.env` and `--openai-api-key` launch
arguments are excluded. Configured or offline-indeterminate sources return
`unknown` with `configured` source labels, never credential values. A query
failure returns `unknown` without `configured`. No source in that
scope returns `logged_out` with the explicit caveat that the excluded sources
may still supply credentials. Neither result validates a remote credential.
Qwen's OAuth free tier ended on 2026-04-15; use provider configuration instead.
See [Qwen authentication status](../runtimes/qwen.md#authentication-status) for
the source inventory and read-only regression evidence.
