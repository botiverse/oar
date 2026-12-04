# Runtime updaters

Probed on 2026-10-01 (Linux x64, Node 24.19.0) in sandboxed homes, with no
terminal and stdin closed. Versions then: claude 2.1.286 (stable 2.1.285),
codex 0.159.3, grok 1.0.46, kimi 2.1.1, Antigravity ACP server 1.2.1 in
the registry. The contract built on these
facts is [runtime updates](../spec/update.md).

## What every updater shares

Each runtime that has an updater runs it without a prompt, except kimi
without `-y`. None of them can be judged by its exit code; each reported
success for a copy it did not change:

| Runtime | Exit 0, nothing upgraded |
| --- | --- |
| claude | `DISABLE_UPDATES` set; a Homebrew or mise copy (prints the `brew upgrade` instruction); an npm update that went to another npm prefix |
| codex | Standalone download failed (`curl \| sh` hides it, then "Update ran successfully!"); an npm update to another prefix |
| grok | A copied binary, a `GROK_BIN_DIR` install, or an npm prefix mismatch: the updater updates its own managed copy instead |
| kimi | No `-y` and no terminal; Homebrew; an npm layout it does not recognize (prints the manual command) |

So oar reads the executable's `--version` before and after.

## Per runtime

**claude.** Installs: native (`~/.local/bin/claude` links into
`~/.local/share/claude/versions/<v>` on POSIX; on Windows, Claude 2.1.292
copies the binary into `%USERPROFILE%\.local\bin\claude.exe` instead of
symlinking, and its own native-path check accepts both `<versions>/` and
`<home>/.local/bin/claude.exe`, `[sym]`), npm, Homebrew, WinGet, mise, asdf,
and Linux system packages (apt/dpkg, dnf/rpm, apk, pacman). Linux system packages
install to standard paths such as `/usr/bin/claude` with no distinctive path
segment; Claude 2.1.292 identifies them via `/etc/os-release` and `dpkg -S`,
`rpm -qf`, `apk info --who-owns` or `pacman -Qo` (`[sym]`) and prints a
package-manager notice while exiting 0 without changing the binary. On an
unrecognized standalone copy not owned by a package manager (`[env]` Linux
2.1.292), `claude update` rewrites `.claude.json` `installMethod` to `"native"`
and attempts to download a native copy into `~/.local/share/claude`. OAR
therefore never defaults unrecognized layouts to `"native"`: Linux
system-package copies and path-matched package managers report
`package_manager`, unrecognized layouts report `unmanaged_installation`, and
`upgrade` returns `unsupported_installation` without running `claude update`.
`claude update` runs only for recognized native and npm copies. Channels
`latest` and `stable` (settings `autoUpdatesChannel`); on `stable`,
`claude update` can move to an older version. No check only mode; the native
updater reads `downloads.claude.ai/claude-code-releases/{latest,stable}`, the
npm one the dist tags. Background auto update runs only in interactive
sessions; `DISABLE_AUTOUPDATER` stops it but not `claude update`.

**codex.** Installs: standalone (`$CODEX_HOME/packages/standalone/releases`,
`current` link), npm (a Node launcher), Homebrew on macOS. `codex update` never
checks; it reruns the installer or `npm install -g` every time. It refuses
(exit 1) for any binary outside the known layouts, including a standalone
binary run under another `HOME` or `CODEX_HOME`. `codex doctor --json` gives
the check: row `updates.status`, `latest version` and `latest version status`.
The CLI only shows an update banner; the app server daemon updates its own,
separate copy.

**grok.** Installs: official script (versioned files linked from
`~/.grok/bin`), npm (which creates a second copy), WinGet. `grok update` never
prompts; `--check --json` reports `currentVersion`, `latestVersion`,
`updateAvailable`, `installer` (`internal`, `npm`, `gh-release`), `channel`
and `error`, and always exits 0. `--alpha`/`--stable` persist the channel even
with `--check`. Any `npm_config_user_agent` (set by `npm run`, `pnpm run`)
makes it treat a script install as npm. It auto updates on launch from
`~/.grok/bin`, including `grok agent stdio`; see [grok](grok.md).

**kimi.** Installs: official script (`~/.kimi-code/bin/kimi`), npm, pnpm,
yarn, bun, Homebrew. `kimi upgrade -y` (from 0.43.0) upgrades without a
prompt; before 0.43.0 only a terminal prompt upgrades. A native upgrade stages
the binary and swaps it in at the next start of any command, `--version`
included. It reads `code.kimi.com/kimi-code/latest` (`code.kimi.ai` for the
`global` region) and ignores the staged rollout. Auto update runs only in the
interactive TUI.

**antigravity.** OAR runs `agy acp` (CLI 1.5.0+). `checkUpdate` reads
Google's CLI platform manifest, the source the official installer uses
([update.ts](../../packages/oar/src/runtimes/antigravity/update.ts)). The
native `agy update` is exposed as `upgrade`, including located executables
refused for an old version. The [2026-11-16 isolated probe](../../experiments/old-cli-upgrade/README.md)
upgraded 1.4.9 to 1.5.9 and confirmed availability afterwards. The 2026-10-01
antigravity results on this page measured the former separate ACP server
([migration evidence](../../experiments/antigravity-cli-acp-2026-11-05.md)).

**factory and devin** were not in these probes. Factory's `checkUpdate`
reads `droid update --check` and `upgrade` runs `droid update`
([Factory](factory.md#installation-and-updates)). Devin has only
`checkUpdate`, from the manifest its `distribution` marker names; OAR omits
`upgrade` because `devin update` prompts without a `--yes` flag
([Devin](devin.md#process-ownership-installation-and-update-checks)).

**bottega.** Built-in as `@botiverse/bottega` optional dependency or external `bottega` CLI.
`checkUpdate` reads `https://registry.npmjs.org/@botiverse/bottega/latest`; there is no `upgrade` because bottega has no self-update command ([Bottega](bottega.md#installation-models-and-credentials)).

**pi and cursor.** In process through their SDKs: the Pi SDK packages are
[optional dependencies of OAR](../../packages/oar/package.json) (and direct dependencies of the oar CLI), and `@cursor/sdk` (proprietary, subject to Cursor's Terms of Service) is an optional peer dependency of both `@botiverse/oar` and `@botiverse/oar-cli` that users install separately and hand to `createCursorRuntime` (or let the CLI detect when installed). Both in-process installations are `via: "bundled"`; neither in-process runtime
has `checkUpdate` or `upgrade`, so `oar upgrade` reports each as bundled with
oar and moving with the oar version.
Pi's optional RPC process (`createPiRuntime({ execution: "subprocess" })`)
launches the bundled package's RPC entry (which must match the bundled version)
or an explicit host command (checked against stable `>= 1.4.0`, `PI_RPC_MINIMUM_VERSION`,
still requiring the host Pi packages). With `command: "pi"` (and no `args`), that standalone `pi` runtime exposes `checkUpdate` (`https://pi.dev/api/latest-version`) and `upgrade` (`pi update --self --no-approve`)
([pi](pi.md#optional-native-rpc-process)).

## oar runs

`oar upgrade <runtime>` against older sandbox installs, 2026-10-01:

| Runtime and install | Result |
| --- | --- |
| claude native 2.1.280 | upgraded to 2.1.286 (4 s) |
| codex npm 0.155.0 | upgraded to 0.159.3 (7 s) |
| codex standalone (official script) 0.155.0 | upgraded to 0.159.3 (4 s) |
| grok script 1.0.44, under `npm_config_user_agent` | upgraded to 1.0.46, no npm copy created |
| kimi native 2.1.0 | upgraded to 2.1.1 (23 s, staged then swapped) |
| kimi npm 2.1.0 | unchanged: kimi did not recognize the npm layout and printed the manual command; `kimi upgrade -y` run directly in the same sandbox refused the same way |
| kimi native 0.38.0 | unsupported: requires_terminal |
| antigravity 1.3.0 | check: no update (registry lists 1.2.1); no updater |
