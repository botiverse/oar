# Runtime install

`runtime.installPlan(options?)` says what installing a runtime would run on
this machine, or why it would run no installer. `runtime.install(options?)` runs
the runtime's own installer when the runtime's installation probe finds no
copy. Both are independent of sessions, like [updates](update.md), and both
are optional members that come together; the [table below](#per-runtime)
says which runtime has them. The
[TypeScript contract](../../packages/oar/src/contracts/install.ts) defines the
results. The [runtime evidence](../runtimes/install.md) records how each
installer behaved when run.

## Principles

- **Only official vendor sources run.** For each runtime, OAR runs the
  installation method its vendor documents (with the installer's own switch for
  skipping prompts, if it has one), plus an official Node.js 24 LTS user-space
  toolchain prerequisite stage from `nodejs.org/dist/latest-v24.x` (verified
  against `SHASUMS256.txt`) when an npm-packaged runtime needs `node`/`npm` and
  no compatible toolchain is available on `PATH`. Each adapter and runtime page
  cites the vendor page that documents its package or script. No third party
  mirrors or unofficial packages.
- **The method is the one the runtime's updater expects.** Each method puts
  the copy where the runtime's own updater recognizes it, so `checkUpdate()`
  and `upgrade()` work on it afterwards: never a copy that `checkUpdate()`
  would answer `unmanaged_installation` or `package_manager`. CodeBuddy is an
  explicit exception: its stable documented method is npm, its independent
  installer remains Beta, and OAR does not expose its updater. DSH and Bottega
  use npm as their documented method (`bottega` exposes `checkUpdate` without `upgrade`),
  and standalone `pi` (`createPiRuntime({ execution: "subprocess", command: "pi" })`)
  installs via npm with `--ignore-scripts` and exposes both `checkUpdate` and `upgrade`.
- **The probe decides, not the exit code.** `install` probes first and runs
  no installer when the probe finds an available installation. After the installer
  ran, it probes again, with the same discovery sessions use: the result is
  `installed` only when that finds an available installation, whatever the
  installer exited with. An installer that puts the binary where the probe
  does not look is a probe to fix, so the probes also look where the
  installers put them (claude's `~/.local/bin`, codex's `~/.local/bin`, grok's
  `~/.grok/bin`, kimi's `~/.kimi-code/bin`, muse's `$MUSE_INSTALL_DIR/muse`,
  `~/.local/bin/muse`, and Windows `%LOCALAPPDATA%\Programs\muse`, opencode's
  `~/.opencode/bin`, qwen's `$QWEN_INSTALL_BIN_DIR/qwen` / `~/.local/bin/qwen`,
  qoder's `~/.local/bin/qodercli`, antigravity's `~/.local/bin/agy`, factory's
  `~/.local/bin/droid`, devin's `~/.local/bin/devin`, standalone `pi`'s
  `~/.local/bin/pi`, `<agentDir>/bin`, and `<agentDir>/install`),
  which a GUI or service process's PATH can miss. The npm-packaged runtimes
  (Bottega, CodeBuddy, DSH, standalone `pi`, and community Dim and MiniMax Code)
  also check OAR's user-space managed npm directory (`<oarData>/npm`) and query
  npm's configured global prefix when ordinary discovery finds nothing.
- **`installPlan` does not change installations or user configuration.** It
  looks up the installer's tools on PATH, checks any declared `node --version`
  floor for npm-packaged runtimes, and checks that the directories it writes are
  writable. When a compatible `node` and `npm` are on PATH, npm plans run
  a bounded, local `npm prefix -g` configuration query with logging, timing
  files and update checks disabled. OAR creates a private cache in the system
  temporary directory and removes it after the query, including failures. It
  leaves HOME and Node's installation unchanged and never runs an installer
  or downloads packages while planning. When `npm` or `node` is missing on PATH
  or `node` falls outside the package's `engines.node` requirement, `installPlan`
  plans a two-stage user-space installation (bootstrapping official Node.js 24
  LTS into `<oarData>/toolchains/node` when not already present, then installing
  into `<oarData>/npm/packages` with Node-bound launchers) whenever an archive
  extractor (`tar`, or PowerShell on Windows) and glibc/macOS/Windows binaries
  are available. When `node` and `npm` on PATH are compatible but the default
  unconfigured global prefix (such as `/usr/local`) is not writable by this
  user, `installPlan` targets `<oarData>/npm/packages` without elevated rights;
  an explicit unwritable `NPM_CONFIG_PREFIX` still returns `requires_privileges`.
  A failed prefix query returns
  `unsupported / location_unknown`, with the failure category in `detail`
  and the vendor's `steps` and `source`, instead of guessing the destination
  or rights. Categories distinguish a timeout, a non-zero exit code, an
  invalid path response and other local query failures, without native output.
  The plan gives the same `unsupported` that `install` would.
- **Never over another copy.** A runtime whose vendor ships parallel
  release lines of one command (opencode 1 and 2) declares them in
  `installLines`; the host passes one as `line`, since oar never chooses a
  line for the person, and a found copy of either line is
  `already_installed`, never replaced by the other.
- **`install` changes the machine.** oar never calls it on its own; the host
  calls it on a person's request. It runs like an [upgrade](update.md): with
  no stdin and no terminal (its own session and process group on POSIX),
  under a timeout (10 minutes by default) that stops the installer with
  everything it started, in the host environment minus package script
  markers. It never uses sudo and involves no credentials.

**Probe cost.** `installation()` locates the executable without starting
anything, then runs the runtime's readiness check (when it has one) and
`--version`. That run is remembered for the life of the process while the
resolved file keeps its identity (real path, inode, size, modification and
change times) and the probe's environment is the same, so a host that probes often (before every
usage read or inventory) pays the start once: on 2026-11-18, CodeBuddy's probe
took about 3.6 s and Kimi's about 1.7 s per call on a real machine. Upgrades by
npm, uv, Homebrew, the vendor installer or a staged self-update replace that
file, so the next probe runs again; OAR's own `install()` and `upgrade()` clear
the memory too. Not remembered: version-manager shims (a `shims` directory,
Volta's `bin` directory, or a resolved `volta-shim`, `mise`, `rtx` or `asdf`
binary), whose file stays the same while the tool behind it changes; a
`not_found` result; a failed readiness check or a missing version; and probes
with an unkeyed custom version reader whose launcher file can stay unchanged
across upgrades (muse's `readMuseVersion`, and community `minimax-code`, `dim`,
`vibe` and `bub`). Two cases can report a
stale version: a launcher that is neither recognized nor rewritten on upgrade
(an `OAR_*_BIN` pointing at a wrapper script, an editable `pip install -e`)
until the host restarts or calls `install()`/`upgrade()`; and kimi's staged
native update, which kimi swaps in at its next start, until a session or
usage read starts it.

Every `unsupported` installation carries a typed `code` and a plain-text
`reason` (`packages/oar/src/contracts/installation.ts`). Executable probes
check readiness, vendor identity and any declared per-line version policy in
one shared rule (`packages/oar/src/shared/installation.ts`), skipping failed
candidates until a usable fallback wins or returning the first candidate's
refusal. Bundled and SDK probes check host-environment requirements through
`packages/oar/src/shared/host-environment.ts`.

| `code` | Meaning | Admitted to `checkUpdate` / `upgrade`? |
| --- | --- | --- |
| `version_unsupported` | Identified vendor executable whose version falls outside the adapter's floor or per-line range (`via: "executable"`, `command`, optional `installedVersion` and `requiredVersion`) | Yes, on an explicit request |
| `unrecognized_executable` | Located program did not identify as this runtime's vendor CLI (`via: "executable"`, `command`) | No |
| `readiness_failed` | Located program exited non-zero on the runtime's readiness probe (`via: "executable"`, `command`) | No |
| `unsupported_platform` | Host OS/arch lacks a required native package (`@cursor/sdk` ships darwin/linux arm64/x64 and win32 x64) | No |
| `unsupported_node_version` | Host Node version is below the runtime's minimum (`@cursor/sdk` 1.5.3 `engines.node`: `>=22.13`) | No |
| `unsupported_host` | Host build cannot spawn the runtime's Node subprocess (Node SEA / Bun standalone for Cursor subprocess or default Pi RPC; Electron for default Pi RPC) | No |
| `dependency_missing` | Required JS module or entry point is not resolvable on disk (`sdkModule` for Cursor subprocess; optional dependencies `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` for Pi SDK and Pi RPC, plus `@earendil-works/pi-coding-agent/rpc-entry` for default Pi RPC) | No |

None of these admit sessions or other readers: those still require
`AvailableInstallation`. `Runtime.minVersion` exposes a single numeric floor
before discovery when a runtime has one; it grants no install or upgrade
action. See [version requirements](orientation.md#adapter-version-requirements).

## Lines

`runtime.installLines` lists `{ line, description }` for a runtime with
parallel release lines (opencode: `v1`, `v2`) and is absent otherwise, so a
host offers the choice before it plans. `installPlan({ line })` and
`install({ line })` take one; without it they answer `line_required`, and
a line the runtime does not list (any line, for a runtime without lines) is
`unknown_line`. `installed` and `already_installed` carry the `line` of the
installation found, when its version tells (`already_installed` with
`line: "v2"` after asking for `v1`: nothing ran).

## Plan and progress

`plan` carries the ordered `steps` (`stage`, `label` and `reason` metadata on
multi-stage or managed plans; `command`: the direct program and arguments for
non-script steps; for `curl`-piped vendor script installers, `install` runs
`curl -fsSL` into a private temporary file, checks for a leading `#!` shebang,
and feeds the file to the vendor shell on stdin rather than running a raw
`curl | sh` pipeline; `display`: the stage as a person reads it before pressing
Install), the `source` page, and two constants: `network: true` (every
installer downloads) and `privileges: false` (an installer that needs more
rights than the user has is `unsupported` instead).

`install({ onProgress })` emits `InstallProgress` observations for each planned
stage (`stageIndex`, `totalStages`, `step`, `phase`: `"started" | "progress" | "completed" | "failed"`,
and optional `message`). Quantitative fields (`completed`, `total`, `unit`:
`"bytes" | "packages" | "percent"`) appear only when measured from the HTTP
transfer, `npm` dependency placement/extraction, or percentage frames on the
installer stream; stages without a countable metric omit them. Synchronous
throws and rejected promises from `onProgress` are isolated. `oar install`
renders an in-place determinate or indeterminate progress bar on TTY `stderr`
(and milestone lines on non-TTY `stderr`), suppressed with `--json` or `--plan`.

Pass an `AbortSignal` to `runtime.install({ signal })` to cancel. An already
aborted signal skips the initial probe. Aborting during a download or install
stops the active transfer or installer process tree and prevents later stages
from starting. An in-flight probe or planning query may finish first. The
promise rejects with `signal.reason`. Cancellation leaves any files already
installed in place. Probe again before deciding whether to retry.

When oar knows the vendor's step but will not run it here
(`requires_privileges`, `missing_tool`, `location_unknown`), the
`unsupported` answer still carries the `steps` and `source` the plan would
have had, so a host can show the person the vendor's documented command to
run themselves once they have the rights or the tool, or have checked the
installer's location configuration. oar runs none of them. Every other
reason carries neither.

## Install results

| Kind | Meaning |
| --- | --- |
| installed | The probe after the installer finds an available installation (`installation`), whatever the installer exited with; `output` is the installer's stdout and stderr verbatim. |
| already_installed | The probe found an available installation first; no installer ran. |
| failed | Downloading or checking a script failed before running it, or the probe after the installer did not produce an available installation. Carries optional `reason` (`InstallFailureReason`, an open enum), `exitCode`, `output`, and (when `reason === "unusable_after_install"`) `probeCode`. |
| unsupported | No installer ran; `reason` below, `detail` in plain words. For `requires_privileges`, `missing_tool` and `location_unknown`, `steps` and `source` are the plan's, for the person to run themselves; `install` returns the same answer as `installPlan`. |

`InstallFailureReason` is an open string union; hosts should treat unrecognized values as generic install failures (when the installer exited `0` and the post-install `probe()` itself throws, `reason` is omitted and `output` includes the probe error):

| `reason` | Meaning | `exitCode` | Extra fields |
| --- | --- | --- | --- |
| `download_failed` | Downloading an installer script (`curl -fsSL`) or a Node.js toolchain archive/checksum manifest failed before execution; post-install probe skipped | `curl` exit code (or `null` on HTTP fetch / spawn failure / signal) | |
| `non_script_response` | Downloaded payload did not begin with `#!` (empty, HTML, or text); shell and post-install probe skipped | `null` | `output` explains `#!` refusal (and HTML if detected) |
| `checksum_mismatch` | Downloaded Node.js toolchain archive failed SHA-256 verification against official `SHASUMS256.txt`; extraction and later stages skipped | `null` | `output` states expected and actual SHA-256 |
| `timed_out` | Download or installer exceeded `timeoutMs` (pre-shell timeouts skip post-install probe; shell timeouts still probe first) | `null` | |
| `installer_failed` | Shell or package installer exited non-zero (or failed to spawn / received signal) and post-install probe did not find an available installation | installer exit code (or `null` on spawn failure / signal) | |
| `not_found_after_install` | Installer exited `0` and post-install probe reported `not_found` | `0` | |
| `unusable_after_install` | Installer exited `0` and post-install probe found an `unsupported` installation | `0` | `probeCode` (`UnsupportedInstallation["code"]`) |

| Reason | Meaning |
| --- | --- |
| platform | The installer does not run here. Script installers run on macOS and Linux (x64, arm64); on Windows their detail names the vendor's command, which oar does not run. The npm installers (Bottega, CodeBuddy, DSH, standalone Pi, and community Dim and MiniMax Code) run on Linux, macOS and Windows. |
| requires_privileges | A directory the installer writes is not writable by this user (an install location variable naming `/usr/local`, say). oar never uses sudo. `steps` and `source` carry the vendor's command, for the person to run with the rights it needs. |
| requires_gui | The vendor installs the runtime only from inside an app. No built-in runtime returns it. |
| missing_tool | A required program (`curl`, `bash`, `sh`, or `npm`/`node (<range>)` when user-space Node bootstrapping is unavailable, for example without `tar`/PowerShell or on musl Linux) is not on PATH; `detail` names it. `steps` and `source` carry the vendor's command, for the person to run once the tool is installed. |
| location_unknown | OAR cannot determine where the installer would write. `detail` gives the failure category without native output; `steps` and `source` carry the vendor's command, for the person to run after checking the installer's location configuration. This does not establish missing tools or insufficient rights. |
| configuration | An existing executable or pinned location needs manual adjustment before the installer can provide a usable runtime (antigravity: an existing `agy` OAR cannot use, which the installer would not replace, or an `OAR_ANTIGRAVITY_BIN` override naming a missing or unusable CLI; devin: a regular file at `~/.local/bin/devin`, which its installer refuses to overwrite, an existing `devin` OAR cannot use, or an `OAR_DEVIN_BIN` override naming a missing or unusable CLI; muse: an existing `muse` OAR cannot use that the installer would not replace, or an `OAR_MUSE_BIN` override naming a missing or unusable CLI; standalone `pi`: an existing `unsupported` installation such as `dependency_missing` or a copy npm would not replace). No installer or download starts; `detail` explains what to update or correct. |
| bundled | Nothing to install: the runtime comes with the package that carries it. No built-in runtime returns it, since bundled ones have no `install` at all. |
| line_required | The runtime has `installLines` and no `line` was given; `detail` lists them. |
| unknown_line | `line` is not one of the runtime's `installLines`. |

## Per runtime

The script methods are the ones the runtime's updater recognizes afterwards: claude's
native install is what `claude update` updates (`installMethod: native`),
codex's standalone install is what `codex update` reruns (doctor's update
action `standalone installer`), grok's script install is its `internal`
installer, kimi's native copy is what `kimi upgrade` stages updates for, and
each opencode line's `opencode upgrade` takes its script install as the `curl`
method and stays on the line.

| Runtime | install runs | Documented at | Puts it at |
| --- | --- | --- | --- |
| claude | `curl -fsSL https://claude.ai/install.sh \| bash` | [code.claude.com/docs/en/setup](https://code.claude.com/docs/en/setup) | `~/.local/bin/claude` → `~/.local/share/claude/versions/<v>` (native) |
| codex | `curl -fsSL https://chatgpt.com/codex/install.sh \| CODEX_NON_INTERACTIVE=1 sh` | [github.com/openai/codex](https://github.com/openai/codex#installing-and-running-codex-cli) | `$CODEX_INSTALL_DIR/codex` (default `~/.local/bin/codex`) → `$CODEX_HOME/packages/standalone/current` |
| codebuddy | `npm install -g @tencent-ai/codebuddy-code` (or 2-stage Node 24 LTS + `<oarData>/npm`) | [codebuddy.ai/docs/cli/installation](https://www.codebuddy.ai/docs/cli/installation) | npm's configured global prefix or `<oarData>/npm`: `bin/codebuddy` on POSIX, `codebuddy.cmd` on Windows |
| devin | `curl -fsSL https://cli.devin.ai/install.sh \| bash` | [docs.devin.ai/cli](https://docs.devin.ai/cli) | `~/.local/bin/devin` → `$XDG_DATA_HOME/devin` (default `~/.local/share/devin`); on Windows the vendor's PowerShell command is returned for manual installation |
| dsh | `npm install -g @deepseek-ai/dsh` (or 2-stage Node 24 LTS + `<oarData>/npm`) | [npmjs.com/package/@deepseek-ai/dsh](https://www.npmjs.com/package/@deepseek-ai/dsh) | npm's configured global prefix or `<oarData>/npm`: `bin/dsh` on POSIX, `dsh.cmd` on Windows; found through `OAR_DSH_BIN`, PATH, Desktop's bundled launcher on macOS and Windows, `<oarData>/npm`, or `npm prefix -g`, and judged against the version floor |
| factory | `curl -fsSL https://app.factory.ai/cli \| sh` | [docs.factory.ai/cli/getting-started/quickstart](https://docs.factory.ai/cli/getting-started/quickstart) | `~/.local/bin/droid`, the release binary checked against its published SHA-256 |
| grok | `curl -fsSL https://x.ai/cli/install.sh \| bash` | [docs.x.ai/build/overview](https://docs.x.ai/build/overview) | `$GROK_BIN_DIR/grok` (default `~/.grok/bin/grok`) → `~/.grok/downloads/grok-<v>-<platform>` |
| kimi | `curl -fsSL https://code.kimi.com/kimi-code/install.sh \| bash` | [github.com/MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code#install) | `$KIMI_INSTALL_DIR/bin/kimi` (default `~/.kimi-code/bin/kimi`) |
| muse | `curl -fsSL https://dev.meta.ai/install.sh \| bash` | [Meta](https://dev.meta.ai/docs/muse-code) | `~/.local/bin/muse` and `$XDG_DATA_HOME/muse` (default `~/.local/share/muse`). Windows plans give the manual PowerShell command. |
| opencode `v1` | `curl -fsSL https://opencode.ai/install \| bash` | [opencode.ai/docs](https://opencode.ai/docs/#install) | `~/.opencode/bin/opencode` (1.x) |
| opencode `v2` | `curl -fsSL https://opencode.ai/v2/install \| bash` | [opencode.ai/v2/docs](https://opencode.ai/v2/docs/) | `~/.opencode/bin/opencode` (2.x) |
| qwen | `curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh \| bash -s -- --method standalone --no-modify-path` | [qwenlm.github.io/qwen-code-docs](https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/) | `$QWEN_INSTALL_BIN_DIR` (default `~/.local/bin`) and `$QWEN_INSTALL_LIB_DIR` (default `~/.local/lib/qwen-code`) |
| qoder | `curl -fsSL https://qoder.com/install \| bash -s -- --skip-path` | [docs.qoder.com/cli/troubleshoot-install](https://docs.qoder.com/cli/troubleshoot-install) | `~/.local/bin` and `~/.qoder` |
| antigravity | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | [antigravity.google/docs/cli](https://antigravity.google/docs/cli) | `~/.local/bin/agy`; on Windows the vendor's PowerShell command is returned for manual installation |
| bottega | `npm install -g @botiverse/bottega` (when bundled `@botiverse/bottega` is not used; or 2-stage Node 24 LTS + `<oarData>/npm`) | [npmjs.com/package/@botiverse/bottega](https://www.npmjs.com/package/@botiverse/bottega) | npm's configured global prefix or `<oarData>/npm`: `bin/bottega` on POSIX, `bottega.cmd` on Windows; checked alongside PATH on single-file and Electron hosts |
| pi | bundled / in-process: no `install` (optional dependencies `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`). Standalone `createPiRuntime({ execution: "subprocess", command: "pi" })`: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` (or 2-stage Node 24 LTS + `<oarData>/npm`) | [github.com/earendil-works/pi#getting-started](https://github.com/earendil-works/pi#getting-started) | standalone `pi`: `<oarData>/npm`, npm global prefix, `~/.local/bin/pi`, `<agentDir>/bin`, or `<agentDir>/install` |
| pi-durable | no `install`: `@earendil-works/pi-durable` is the host's to install | | |
| cursor | no `install`: `@cursor/sdk` is the host's to install | | |

Codex, grok, kimi and antigravity also add their folder to PATH in the shell
profile, opencode only in a profile that exists, and claude prints the line instead;
qwen (`--no-modify-path`) and qoder (`--skip-path`) leave profiles unchanged.
Grok links itself into `~/.local/bin` or `/usr/local/bin` when one is on
PATH and writable; kimi renames an older Python `kimi-cli` it finds first on
PATH to `kimi-legacy`.

With an `OAR_<RUNTIME>_BIN` variable set to a non-empty value, the probe looks only there: for `antigravity`, `devin` and `muse`, an override naming a missing or unusable CLI returns `unsupported` (`reason: "configuration"`) before running any installer; on other runtimes, an
install elsewhere ends `failed`.
