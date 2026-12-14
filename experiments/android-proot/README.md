# Android Linux/proot readiness

Run on 2026-12-14 from an Omalauncher Android host: Arch Linux ARM64 under
proot, Android 15 kernel, Node 26.14.0, OAR commit `3fb9d258`. This is one
host integration observation, not a new CI platform claim and not a security
sandbox evaluation.

The host application supplied a stable `PATH` and a mode-0700 temporary
directory on the Linux filesystem. The probe itself did not install software,
start a login, list models, submit a prompt or invoke a tool. Session tests
opened and immediately disposed a native session serially in a trusted cwd.
Native startup could still read existing configuration and create empty
session metadata. No account identifiers, tokens, environment values, command
paths or native session IDs were retained.

## Reproduce

From the repository root, after `pnpm install`:

```sh
# Host checks and installation probes only; no sessions.
pnpm tsx experiments/android-proot/probe.ts

# Open and dispose only the named existing installations. No prompt or model request.
OAR_ANDROID_PROOT_SESSION=open-dispose pnpm tsx experiments/android-proot/probe.ts pi kimi opencode

# Omit runtime names to try every default runtime; unavailable ones stay skipped.
OAR_ANDROID_PROOT_SESSION=open-dispose pnpm tsx experiments/android-proot/probe.ts
```

[`probe.ts`](probe.ts) checks private-temp creation/write/atomic rename and
symlink support, IPv4 loopback listen/connect, and `/proc/self/stat`. Its
`prootLikely` field is deliberately heuristic: an Android kernel plus tracing,
`NoNewPrivs` or seccomp evidence is not a general proot detector. The checks
are independent; a loopback failure must not disable an in-process SDK that
does not need it.

## Observed host

- `platform=linux`, `arch=arm64`; the Android kernel and proot heuristics were true.
- Private Linux temp operations, IPv4 loopback and `/proc/self/stat` all passed.
- All nine installed CLI/SDK candidates passed OAR installation discovery.
- A deliberately reduced `PATH=/usr/bin:/bin` initially missed Node and most
  runtime launchers. Supplying the Node directory, user bin directory and
  version-manager shims restored discovery without runtime-name branches.
- Native proxy/launcher guards were left intact. Pinning an `OAR_*_BIN` around
  such a guard would change the host's network and credential policy, not
  merely fix discovery.

## Session open/dispose results

These are protocol-startup observations with existing native configuration,
not model-generation, tool-use or long-running-session certification. The
JSONL reports only `session: "failed"` without native error text. The two
explanations below come from separately reviewed native output and are not
copied into the shareable report. Installation versions are emitted only as
validated semver tokens; invalid banners are omitted.

| Runtime | Native version observed | Installation | Open/dispose | Total probe elapsed |
| --- | --- | --- | --- | --- |
| Pi | bundled SDK 1.9.1 | `available / bundled` | passed | 2.07 s |
| Kimi | 2.9.1 | `available / executable` | passed | 4.67 s |
| OpenCode | 2.4.6 | `available / executable` | passed | 1.29 s |
| DSH | 0.2.2-rc.5 | `available / executable` | passed | 2.43 s |
| Codex | 0.174.0 | `available / executable` | passed | 0.51 s |
| Grok | 1.0.106 | `available / executable` | passed | 2.77 s |
| Claude | 2.1.339 | `available / executable` | passed | 1.15 s |
| Bottega | bundled 0.3.11 | `available / bundled` | failed: no provider configured | 1.10 s |
| Antigravity | 1.5.28 | `available / executable` | failed: authentication required | 2.73 s |

Bottega's native error asked for a provider or key. Antigravity's native error
was `Authentication required`. Neither result indicates an ARM64/proot spawn
failure, and neither should be rewritten as a successful or unsupported
installation. No OAuth flow, installer for an absent runtime, model request or
tool execution was attempted.

## Host integration guidance

1. **Keep discovery and session environments consistent.** Pass the same
   non-secret `env` overlay to `orient`, login and `session`. Set configuration
   needed by an in-process SDK in the backend process itself; its session `env`
   applies to tool children, not retroactively to provider initialization.
2. **Use native Linux storage for temporary and state directories.** OAR and
   native runtimes create private files, sockets, FIFOs, symlinks and locks.
   Android shared storage is not a substitute for these filesystem semantics.
3. **Scope capabilities to the runtime that needs them.** Kimi KAP and
   OpenCode model discovery use loopback; process-tree observations use
   `/proc`. Pi's default SDK mode does not prove subprocess spawn, ACP,
   loopback or process-group cleanup works for the other runtimes.
4. **Relay login instead of assuming a desktop browser.** With
   `openBrowser: false`, present `auth_url` and `device_code` events in the
   host UI. Device-code and manual-code flows avoid assuming that an Android
   browser can complete a localhost OAuth callback into proot; test that
   callback separately before promising it.
5. **Keep a real process owner.** A bounded orientation call or a short UI
   action cannot own a long-lived session. Keep the host process alive and
   dispose on normal exit and termination signals. A terminal multiplexer can
   reattach a display, but does not restore a killed runtime or provide native
   session resume.
6. **Do not confuse non-interactive permissions with isolation.** Runtime
   bypass/always-approve options and proot itself are not a security sandbox.
   Native nested sandbox modes need separate evidence on the host.

The contract-level readiness rule is in
[orientation](../../docs/spec/orientation.md#readiness-is-host-policy).
