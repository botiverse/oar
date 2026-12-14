# Account usage

`runtime.accountUsage(installation, options?)` reads account quota independently
of session token usage. Check for the reader on the runtime. The
[account usage contract](../../packages/oar/src/contracts/account-usage.ts)
defines snapshots, reset timestamps and reader options.

## Environment

`options.env` uses the [reader environment contract](orientation.md#environment).
Antigravity, Claude, Codex, Grok and Muse run their native usage queries in that
environment; Antigravity answers `unsupported_auth_storage` for a `GEMINI_HOME`
other than its default. Kimi runs its provider CLI with the overlay, and Kimi
and Factory resolve credential paths (`KIMI_CODE_HOME` and its home-directory
fallback; droid's `FACTORY_HOME_OVERRIDE`, `HOME` / `USERPROFILE` fallback,
`FACTORY_API_KEY`, `FACTORY_DISABLE_KEYRING`, `FACTORY_API_BASE_URL`, and
`FACTORY_API_BASE_URL_EU`) from the same map. The community MiniMax Code reader
resolves mcode's data directory (`MINIMAX_DATA_DIR`, `MAVIS_DATA_DIR`,
`MINIMAX_PROFILE`, `HOME`) and region (`MAVIS_REGION`) from it too and sends
direct HTTP. Kimi uses a native Web usage
query where native credential locking is available (disabled on POSIX when
`KIMI_DISABLE_OAUTH_LOCK=1`), and direct HTTP otherwise; Factory uses direct
HTTP. Both retain
the restriction on actual changes
(setting or deletion) to `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`
(including their lowercase forms), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`,
`SSL_CERT_DIR` and `NODE_TLS_REJECT_UNAUTHORIZED` before starting the CLI or HTTP.
Equal values and deleting an absent variable are not changes. The rejection is
`UnsupportedOptionError("env")` and names only the affected variables, never
values. Other environment changes remain supported. `orient` records this as
`unsupported`; explicit per-call proxy/CA handling is not provided.

The CLI inherits its process environment, so `KIMI_CODE_HOME=/home/b oar account
usage kimi` selects that home without a CLI flag. Use the same environment for
`oar account status kimi` and the agent session
([CLI examples, including PowerShell](orientation.md#cli-and-verification)).

A snapshot belongs to the account resolved by this read. It is not a quota limit
for every account on that runtime. A multi-account host retains its selected
account/configuration key and scopes scheduling decisions to that key plus the
runtime ID. Native email and display name fields can help identify the result,
but are optional and are not guaranteed unique keys.

`plan` (on both `AccountUsageSnapshot` and `LoginAccount`) is the name the
runtime itself shows the user for the plan, or the native plan code when the
runtime exposes no display name:

| Runtime | Readers | Source | Native display name |
| --- | --- | --- | --- |
| antigravity | `authStatus`, `login`, `accountUsage` | ACP `_meta.antigravity.tier.name` (e.g. `Google AI Ultra`) | yes |
| claude | `authStatus`, `login`, `accountUsage` | `oauthAccount.planDisplayName` in `.claude.json` (read-only, validated against Claude's native regex and matched to the signed-in email or `orgId`), else `subscriptionType` / `subscription_type` | yes (falls back to native code) |
| codex | `login`, `accountUsage` | `account/read` `account.planType` and `account/rateLimits/read` `planType` | no (native code only) |
| devin | `authStatus` | `devin auth status` `Account:` `Plan:` display text | yes |
| grok | `accountUsage` | ACP `_x.ai/billing/get_subscription_config` `subscription_tier` (e.g. `SuperGrok`) | yes |
| kimi | `accountUsage` | `/me` `user_level_name` and native Web `user.userLevelName` (e.g. `Vivace`) | yes |
| muse | `accountUsage` | MSP `usage/refresh` returns `tierName` or, as a fallback, `usage.tier` | yes (falls back to native code) |

## Windows

Each window carries a display `label`, `usedRatio` (0 to 1), and, where the
runtime gives them, `resetsAt`, `id` and `durationMs`. `id` is the runtime's
own key for the window and stays the same across reads, so a host storing
readings over time keys them by `id`, never by `label` (labels are reworded).
`durationMs` is the window's length; with `resetsAt` it places the window's
start, which an even-burn line needs. Sources:

| Runtime | `id` | `durationMs` |
| --- | --- | --- |
| antigravity | native `bucket.id` | 5 h for `5h`, 7 days for `weekly`; none for unknown window names |
| claude | the native key (`five_hour`, `seven_day`, `seven_day_oauth_apps`, `seven_day_opus`, `seven_day_sonnet`, `extra_usage`), and `model_scoped:<display name>` for a model-scoped week (claude names it only by display name) | 5 h for `five_hour`, 7 days for the weekly keys (claude's own `limits[].group` says session or weekly); none for extra usage |
| codex | `<limitId>:primary` or `<limitId>:secondary` | `windowDurationMins` as reported |
| factory | `standard.<bucket>` and `core.<bucket>` (`fiveHour`, `weekly`, `monthly`), droid's own bucket keys | 5 h for `fiveHour`, 7 days for `weekly`; none for `monthly` (droid gives its end, not its length) |
| grok, kimi | none | none |
| muse | `window`, `weekly` | Positive `windowDurationMins` converted to milliseconds for `window`, 7 days for `weekly` |
| minimax-code (community) | `interval` (the native `current_interval_*` 5-hour window), `weekly` | 5 h for `interval`, 7 days for `weekly` |

`scope` says what the runtime ties a window to: `{ kind: "account" }`,
`{ kind: "model", name }` for one model, or `{ kind: "models", name }` for a
group of models the runtime limits together (antigravity "Gemini Models").
It is omitted when the runtime says neither, which means unknown, not the
whole account (Claude's OAuth apps window is one). `name` is the runtime's
own, kept as given: it can be a quota alias (codex's `limitName` can be
`gpt-reserve`), OAR does not rewrite it from a related field such as codex's
`normalModelSlug`, and it is not promised to equal a `listModels` id or
display name. A host maps the native names to its selected model. Treat an absent scope
as unknown. Use the snapshot's `rateLimited` for availability, since extra
usage can carry an account past a full subscription window.

| Runtime | `account` | `model` / `models` (name) | no `scope` |
| --- | --- | --- | --- |
| antigravity | none | `models`: each bucket, by its group ("Gemini Models", "Claude and GPT models") | a bucket outside a named group |
| claude | `five_hour`, `seven_day`, extra usage | `seven_day_opus` ("Opus"), `seven_day_sonnet` ("Sonnet"), each `model_scoped` row (its display name, such as "Fable") | `seven_day_oauth_apps` (third-party apps' use) |
| codex | the unnamed `codex` bucket and the legacy single-bucket unnamed account view | a bucket with a `limitName` (such as "GPT-5.3-Codex-Spark") | any other unnamed bucket |
| factory | Standard Usage buckets | `models`: Droid Core buckets ("Droid Core") | none |
| grok | included usage, pay-as-you-go | none | none |
| kimi | timed windows, Extra Usage | none | a row with only a name |
| muse | `window` and `weekly` when they report `usedPercent` | none | none |
| minimax-code (community) | the `general` row's 5-hour and weekly windows | none | none |

Top-level `rateLimited` is account-wide: it is true only when no model can run
on the account (account-level windows are exhausted without usable extra usage
or credits, or every model group is exhausted). Single-model limits, individual
model groups, and unknown-scope windows stay in `windows` without setting
top-level `rateLimited`.

For Muse Code, either account window reaching 100% sets `rateLimited`.
The [MSP mapping](../runtimes/muse.md#login-logout-contributor-mode-and-account-usage)
has fixture coverage. Live subscription windows remain unverified.

For Codex, only the account bucket (`codex` or the legacy unnamed account view)
contributes to `rateLimited`, when its native `rateLimitReachedType` is non-null
and it has no reported usable credits. `credits.hasCredits === true` or
`credits.unlimited === true` permits continued use of the account. Missing or
unrecognized credits do not clear a native reached flag; OAR does not infer
availability or units from `balance`. A 100% window remains visible but does not
by itself imply `rateLimited`. A separate model bucket's limit shows in its
model-scoped windows and does not set top-level `rateLimited`.

An available snapshot may also carry `credits: { available, unlimited?, balance? }`
when the runtime reports extra usage credits. `balance` is the exact native
string, without unit or currency conversion. Missing or unrecognized credit
information omits this field; it does not mean `available: false`. Codex
currently supplies it from its default `codex` bucket (or the legacy unnamed
account view), never by adding model buckets' balances. A host can display
the full subscription window alongside remaining credits. Usable credits
clear the account bucket's limit flag even when its window remains full.
Antigravity supplies the numeric `remaining_credits` as a decimal string when
all model groups are exhausted and its separate `/credits` call returns a balance.

## Limit resets

Some subscriptions grant resets an account can spend to restore its usage
limits early. Codex reports its count and optional detail rows in
`limitResets`. Its row count can be capped. See the
[reset snapshot contract](../../packages/oar/src/contracts/account-usage.ts).
Only resets of codex's own limits are listed: a row of a kind Codex cannot
name is left out, since OAR cannot say what it would reset. A host that
polls and needs only the count passes `limitResetDetails: false`: Codex then
skips its detail lookup, still reports the count, and `resets` is omitted.
A Codex too old for that parameter (0.131.0 refuses any) is read without it.

`runtime.redeemLimitReset(installation, options)` spends one through the
runtime's own call (codex `account/rateLimitResetCredit/consume`, the call
its TUI makes; claude, see [below](#claude-limit-resets)). It is an
optional member: codex and claude have it. It uses up a reset that belongs
to the account owner, so OAR never calls it on its own, and its MCP server
offers no tool for it: a host calls it on the owner's explicit request.

- `idempotencyKey` is required and names one attempt. Make a fresh unique
  value (a UUID) when the person asks, and send the same value again when
  retrying that attempt. OAR does not make one, because a retry needs the
  first one.
- `resetId` picks a reset from `resets`; omitted, codex chooses. Claude
  requires a kind (`unsupported` / `reset_id_required` without one).
- The result is Codex's own outcome: `reset`, `nothing_to_reset` (no limit
  needed it; nothing spent), `no_reset` (the account holds none, or not the
  one named) or `already_redeemed` (this key's attempt already went through,
  as when a retry follows a call whose answer was lost). An API-key account
  is `unsupported` / `unsupported_auth_mode`, and no login is
  `reauth_required` / `not_authenticated`, as for the read. A Codex without
  the call is `unsupported` / `endpoint_unavailable`, and a non-executable
  installation is `unsupported` / `unsupported_installation`.
- A rejection (the deadline, default 20 s; Codex's own 10 s bound on its
  backend; a network error; an outcome OAR does not know) leaves unknown
  whether a reset was spent. Retry with the same key.

Read `accountUsage` again with the same environment after redemption to
learn the current limits. For Claude, an unrecognised screen after submission
leaves spending unknown. See the [redemption outcomes](../../packages/oar/src/contracts/account-usage.ts).

## Claude limit resets

Claude Code offers its resets only through the hidden `/limit-reset` command
of its interactive UI: not in `-p`, the SDK or the control protocol, whose
`get_usage` reads usage without them (2.1.322). OAR therefore starts the
installation's `claude` in a pseudo-terminal (the system `script`, on
Linux only), in a new empty
directory and the call's `env`, types the command, reads the screen, and
ends the process. Why OAR does this at all:
[decisions](../design/decisions.md#claude-limit-resets-through-its-interactive-ui).
One UI runs at a time per process; a call that finds two waiting is
`not_attempted` / `busy`, and one still waiting when its `timeoutMs`
(default 75 s) runs out, or whose turn comes with too little of it left, is
`not_attempted` / `deadline` and never starts. macOS and Windows are
`unsupported_platform`. On macOS, BSD `script` rejected Node's socket as
stdin (#752). The pipe used for [Pi sign-in](login.md#official-external-pi)
has not been verified with Claude's reset UI or its process cleanup.

Ending a call ends its processes: the shell under `script` runs the program
and, when it exits, ends its whole session; at the end OAR signals what it
finds below `script` while that runs, what it saw there earlier that is
still the same process, and the program's process group while a process
seen earlier is still in it; and it ends every process still carrying the
environment marker the UI was started with (as for Cursor's child). A
process that both left the session and cleared its environment is not
found.

What keeps it from spending a reset the person did not ask for:

- The command always names a kind: `five_hour`, `weekly`, `fable` or
  `full`, typed as `/limit-reset 5-hour` and so on. A bare `/limit-reset`
  can claim with no confirmation, so it is never typed.
- Every screen must match text recorded from Claude Code 2.1.322, 2.1.332 or
  2.1.336 word for word: the prompt under a `Claude Code v<version>` banner, the
  confirmation dialog for the kind asked (title, the effect line, the
  count line, an optional numbered or unnumbered early-use warning, the selected
  Yes row naming it, No below; only the dates, the count, the percentage and
  which of the known limits the effect line lists may vary, and the list must
  include the kind's own limit), the result lines (under either the 2.1.322
  space gutter or 2.1.332 no-break space gutter). There is no version list: a
  Claude Code that draws the same screens works, and one that changed them
  ends the attempt at the first unrecognised screen with Esc. A prompt without
  a version banner is `unsupported_version`.
- A key reaches a dialog only after the screen has held still for 600 ms
  (Claude Code drops keys for 250 ms after a dialog opens). Yes is sent at
  most once per call, only when at least 30 s are left for the answer;
  `inspectLimitResets` never sends it.
- On Claude's older reset program (one 5-hour reset a week, no kinds),
  opening any `/limit-reset` while the account is at its 5-hour limit spends
  that reset with no dialog, kind or no kind. So unless the caller passes
  `fiveHourLimitConsent: true` (the person accepted that), OAR reads usage
  through claude's own `accountUsage` right before the first command and
  types it only when the `five_hour` window is below 100%
  (`consent_required` at the limit, `not_attempted` / `usage_unread` when
  the read fails). A `five_hour` redeem skips this: asking to spend the
  5-hour reset is itself the consent. A redeem of any kind but `five_hour` also needs
  Claude Code's cached feature flags (`cachedGrowthBookFeatures` in its
  config, the one boolean) to say the newer program is on; a fresh flag
  fetch can still disagree, which is why the usage read stays.
- The claim carries no key OAR can make Claude Code reuse. OAR keeps each
  `idempotencyKey`'s outcome in memory for the life of the process, with no
  limit on how many: the same key gets the first call's answer, never a
  second Yes; the same key
  with another `resetId` rejects. After a restart a retry is a new attempt,
  so a host that got `unknown` reads usage before trying again. A call that
  sent nothing (`not_attempted`, a refusal) is not remembered.

A call that launches the interactive UI has a cost of its own: the UI sends
one model request at startup (a 1-token check, `max_tokens: 1`; OAR's
offline harness recorded it against a fake backend, and `-p` does not send
it). A call that returns before launching (a consent refusal, a queued
deadline, the same idempotency key answered again) sends nothing. On a
subscription that startup request is reported to count as usage and may
start the 5-hour window of an idle account: that is a third-party report
(magpie, for 2.1.316), which OAR has not measured. OAR does not suppress
the request: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is reported to stop
it but also usage reads, which `/limit-reset` needs.

Startup. Inspecting or redeeming may complete Claude's first-run onboarding:
OAR sends Enter once on the complete recorded default theme page (2.1.322 Dark
mode, 2.1.332 Auto match terminal) and once on the recorded Security notes (a
notice with no choices), after each has held still for 3 s. It accepts no additional text, changed option,
login choice, terms agreement or data-sharing consent. Such a page ends the
call as `startup_failed`, with `startup.screen: "onboarding"`, without any
key sent on that page. A repeated page is never accepted again. The first
startup cutoff includes onboarding; accepting it does not restart the clock.

Both result unions add optional `onboardingCompleted?: true`, set only when
the accepted notice has advanced to a recognised trust screen or empty main
prompt. It reports this call's observed completion, not a passive reading
of the config. It is omitted when onboarding was skipped or completion was
not observed, including a changed page after the notice. Claude itself
writes `hasCompletedOnboarding` and `lastOnboardingVersion`; the default
Dark theme adds no `theme` field. OAR never edits Claude's config. Ordinary
native initialization and profile updates can write other fields before
the theme screen. [Native evidence](../../experiments/claude-reset-onboarding/README.md).

OAR then answers the folder-trust screen of its new directory (Yes,
then Enter, only once that row shows selected). Reaching a settled main
prompt has one 30 s cutoff, counted from launch and again from the trust
answer: waiting for the prompt and waiting for it to hold still share it.
The main prompt is the input box (from the `❯` row to the rule under it,
every row of it) and its status line, no dialog over them, under a
`Claude Code v<version>` banner. Once that is showing and the screen has
held still for 3 s it decides at once: an empty box, or one holding only
the dimmed `Try "…"` suggestion, is ready; any other text in the box ends
the call as `not_attempted` / `startup_failed` right away, and nothing is
typed into it. (OAR also starts Claude Code with
`CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`.) A `startup_failed` result may
carry `startup`, a description of the last screen OAR recognised, in its
own words only: never any text from the screen, which can hold paths, the
account's email or conversation text.

```ts
{ kind: "not_attempted", reason: "startup_failed",
  startup?: { screen: LimitResetStartupScreen, version?: string } }
```

`version` is the banner's, when one was drawn. `screen` is one of:

| `screen` | The last screen was |
| --- | --- |
| `blank` | nothing drawn at all |
| `exited` | none: Claude Code exited before its prompt |
| `onboarding` | an unknown, changed, repeated or unfinished first-run page; no key sent on an unrecognised page |
| `trust_unrecognised` | the folder-trust screen, not as recorded, or its Yes row could not be selected |
| `dialog` | another dialog (one that takes Enter) |
| `prompt_with_text` | the main prompt with text in its input box |
| `no_banner` | an input box holding text and a status line, with no version banner (an empty one is `unsupported_version`) |
| `unsettled` | the main prompt, but the screen did not hold still for 3 s before the 30 s cutoff |
| `unknown` | anything else |

Values may be added; a host reads one it does not know as `unknown`. Not
signed in is `reauth_required`, not a `startup` value.

`runtime.inspectLimitResets(installation, options?)` (claude only) opens
`/limit-reset <kind>` for `weekly`, `fable`, `full` and, with
`includeFiveHour: true`, `five_hour`, reads each confirmation dialog, and
cancels it with Esc. It is not part of `accountUsage` and must not be
polled: it starts the CLI's UI, and on the older program it can spend (above).
For per-kind states, optional dialog fields and startup outcomes, see the
[inspection contract](../../packages/oar/src/contracts/account-usage.ts).
The older program can spend a 5-hour reset on opening the command;
`fiveHourSpent` reports that side effect when consent was given.

A redeem's `nothing_to_reset` is claude's "saved for when you reach a usage
limit" line, or the older program's "isn't available right now" for a
`five_hour` request; `no_reset` is its "No … reset to use", "Reset used · no
resets left", or the older program's "Weekly reset used" line. On
`inspectLimitResets`, 2.1.332 lines stating a held reset cannot be used right
now (for example, when blocked by another limit) are reported as `not_offered`
so inspection continues to the remaining kinds; `redeemLimitReset` still treats
them as `unknown`. On the older program, "Weekly reset used" reports
`program: "legacy"` with `five_hour: "none"` (and other kinds `not_offered`),
and the 2.1.336 non-5-hour limit refusal ("Claude Code can't reset your …
limit · …") reports `program: "legacy"` with all kinds `not_offered` (still
`unknown` on `redeemLimitReset`). `unknown` with `fiveHourSpent: true` is the
older program spending its 5-hour reset for a request of another kind (only
with consent).

Evidence: offline harnesses drove the real 2.1.322, 2.1.332 and 2.1.336 UIs
against fake backends (Raft team, 2026-11-10, 21 scenarios on 2.1.322;
2026-11-27 verification on 2.1.332; 2026-12-04 verification on 2.1.336); the
recognisers are tested against their recorded screens
([driver](../../packages/oar/src/runtimes/claude/limit-reset/driver.ts),
[tests](../../tests/claude/claude-limit-reset-driver.test.ts)). No real
account's reset has been spent through OAR, and the real server's labels
for the Fable and full kinds are not verified.

## Failure reasons

Unsuccessful account-usage snapshots use `kind: "unsupported"`,
`kind: "unavailable"` or `kind: "reauth_required"` and include a stable `reason`
from built-in readers.
Consumers should use `reason` rather than infer a cause from the runtime name.
The field remains optional on `unsupported` and `reauth_required` for
compatibility with older/custom adapters; absent reasons must be presented as
unknown rather than guessed. It is required on the new `unavailable` branch.

A `reauth_required` or `unavailable` snapshot may carry `lastAccount`
when the runtime identifies the previous sign-in. Its optional `email` and
`displayName` are display information for the host.

| Kind | Reason | Meaning |
| --- | --- | --- |
| unsupported | capability_unavailable | The runtime has no account-usage reader (reported by the CLI/embedding app). |
| unsupported | unsupported_installation | This reader cannot query this installation type. |
| unsupported | unsupported_auth_mode | The selected authentication mode is not supported by the usage reader. This is the adapter's decision, not proof that a token was rejected. |
| unsupported | version_unsupported | The reader cannot use the installed CLI version. Optional `installedVersion` and `requiredVersion` describe the refusal; an unreadable version omits `installedVersion`. |
| unsupported | unsupported_auth_storage | The configured credential storage is not supported. |
| unsupported | auth_configuration_unavailable | The reader could not resolve the provider/auth configuration; no more specific cause is known. |
| unsupported | endpoint_unavailable | The provider/runtime does not expose the queried usage endpoint. |
| unsupported | quota_unavailable | The response does not expose a quota configuration. |
| unavailable | access_token_expired | This read has no current access token and cannot safely refresh it. No sign-in action is requested; retry after the runtime refreshes it. |
| reauth_required | not_authenticated | The runtime requires a login. |
| reauth_required | credentials_missing | No usable persisted credential was found. |
| reauth_required | scope_missing | The credential lacks the scope needed for usage queries. |
| reauth_required | credentials_rejected | The usage endpoint rejected the credential (401/403), or the runtime persisted a native revocation marker. |

`unavailable` is temporary and requires no user action; it can recover when
the native runtime refreshes its token. It does not promise the refresh token
is valid. `reauth_required` requests a fresh login; `unsupported` means this
runtime/installation/account cannot provide the query. The additional union
branch requires exhaustive consumers to handle `unavailable`.

Operational failures (network errors, timeouts, malformed responses) still reject
the promise. `options.timeoutMs` bounds the whole read, every process and
request in it included. The call rejects at the deadline; processes it started
continue their normal owned shutdown in the background and may remain alive
for the stop grace period (10 seconds by default) before escalation to SIGKILL.
This also applies to Codex `redeemLimitReset` (a timeout is a rejection, see
above). Claude's limit-reset calls instead answer with a typed outcome
(`not_attempted` or `unknown`) when their `timeoutMs` runs out, after
ending the UI process. Reasons do not include tokens, credential values, or raw provider responses.

Kimi rejects an unreadable response body or invalid JSON. Absent or empty
quota data returns `quota_unavailable`; present but malformed quota data
still rejects when no usable windows remain
([mapping](../runtimes/kimi.md#process-ownership-installation-and-account-usage)).
A window with a malformed present usage metric is omitted;
other valid windows remain. A missing native `used` metric retains its zero
meaning, while an invalid value never becomes zero. Malformed Extra Usage data
does not supply a window or override exhausted subscription limits. An
absent credential file or an expired access token without a refresh token is
`credentials_missing`; file I/O failures and malformed
credential contents reject with a safe reason, without token bytes or file paths.

Grok's email lookup is optional. After billing has arrived, its identity query
ends 100 ms before the overall deadline, or is skipped when less time remains.
Failure or timeout of that query returns the billing result without an email;
process cleanup continues in the background. Failure to obtain billing before
the overall deadline still rejects.

Grok can return a valid billing configuration and subscription tier without
`creditUsagePercent` or legacy `used`/`monthlyLimit` metrics (observed with
Grok 1.0.46 on an unused account). OAR follows Grok's native `/usage`
[projection](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/src/app/effects/helpers.rs#L1582-L1596)
and defaults these omitted metrics to zero, preserving the plan and reset time.
An absent config still returns `quota_unavailable`; present but malformed
usage metrics still reject.

Antigravity account usage is agy's own `-p "/usage" --output-format json`
answer (agy 1.1.11 and later), which answers the read-only command with no
agent turn, quota or conversation (a signed-in 1.5.7 reported
`num_turns: 0`, zero tokens and an empty `conversation_id`). Unlike Claude's
`--safe-mode` usage query, `agy 1.5.18` offers no `--safe-mode` or `--no-mcp`
flag, and live probing on 2026-12-01 confirmed `agy -p "/usage"` starts
configured global stdio MCP servers (`~/.gemini/config/mcp_config.json`), while
measurements on `--print=/skills` showed the same print-mode startup path writes
local print-mode state (see
[Antigravity orientation query costs](../runtimes/antigravity.md#orientation-query-costs)). Each group's
buckets (`weekly`, `5h`) become windows: `usedRatio` is one minus
`remaining_fraction`, `id` the bucket's `id`. Signed out, that command
starts agy's interactive login and waits, so `agy models` is asked first:
its "Please sign in" refusal is `reauth_required` / `not_authenticated`, and
any other answer that does not confirm a login rejects without running
`/usage`. A confirmed login can still end before `/usage` runs; then that
command waits for a login and the read rejects at its deadline, while
the cleanup of its processes continues in the background (as for every
reader, above). A bucket with any quota left keeps `usedRatio` below 1.
`rateLimited` means no model can run on quota or credits: every group has a
used-up bucket and agy's own `/credits` answer (`-p "/credits" --output-format json`,
`command.data.remaining_credits`, recorded from the same signed-in 1.5.7)
reports none left (AI credits
can carry a model past its quota where the account turned them on). Only
when all groups are exhausted does OAR ask for `/credits`. A positive balance
sets `credits.available` to true. Zero or negative yields `{ available: false,
balance }` and sets `rateLimited` true.
When the reply lacks a numeric balance, OAR omits `credits` and leaves
`rateLimited` false. A stalled query rejects at its deadline. One used-up group shows in its windows, not in `rateLimited`.

MiniMax Code account usage (a community runtime) is
`GET <api>/backend/account/token_plan/remains_percent`, which MiniMax documents
with an M Plan API key. OAR sends it mcode's own OAuth access token instead;
that the query accepts it is observed on a Global account, not documented. The
token is read as stored and never refreshed; an expired one is
`access_token_expired` until mcode renews it. The token is sent only when mcode
itself would send it without a refresh, from a state and a private credential
file mcode accepts, for the region mcode would pick; anything else answers
without a request and changes no file. Only the `general` row is read; a
window whose native status is 3 (no limit) is left out, and status 2
(exhausted) shows that window full. `rateLimited` stays false. A full 5-hour
window does not stop the models MiniMax counts only against the weekly window. A
full weekly window covers every model of the plan, but purchased credits can
still cover some use, so it does not show that nothing can run either. A window not started yet (unused, its whole length remaining)
has no `resetsAt`. `base_resp.status_code` 1004 or 1016 is
`credentials_rejected`
([mapping](../runtimes/minimax-code.md#account-usage)).

Factory account usage is droid's own usage screen's `GET
<api>/api/billing/limits` (droid 1.12.1 bundle), sent with the credential
droid would use, read as stored and never refreshed: `FACTORY_API_KEY`, else
droid's keyfile login; a keyring-sealed login is `unsupported_auth_storage`.
`rateLimited` is a full Standard window with no Extra Usage to continue on.
Live `/api/billing/limits` shape and projections are verified on `droid 1.17.2`
under both `FACTORY_API_KEY` and OAuth `device-pairing`; droid has no limit
resets ([mapping](../runtimes/factory.md#account-usage-and-limit-resets)).

Claude account usage delegates to its native stream-json `get_usage` request
(with `skip_behaviors: true`). OAR does not read Claude credentials or call its
HTTP quota endpoint. A native `rate_limits_available: false` becomes
`quota_unavailable`; it does not prove invalid credentials. Older CLIs that
reject the control request return `endpoint_unavailable`. Query-process session
totals are not returned as account usage. `rateLimited` is true only when an
account-scoped subscription window (`five_hour` or `seven_day`) is at 100% and
Extra Usage is not usable (either disabled, or capped and at 100%; enabled Extra
Usage with `monthly_limit: null` and no utilization cap clears `rateLimited`).
Model-scoped windows (`seven_day_opus`, `seven_day_sonnet`, `model_scoped`) and
`seven_day_oauth_apps` stay in `windows` without setting `rateLimited`.
