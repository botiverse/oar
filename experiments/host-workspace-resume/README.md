# Host-owned workspace resume across unmount

Demonstrates the host-owned workspace lifecycle decided in
[`docs/design/decisions.md`](../../docs/design/decisions.md#host-managed-workspaces-2026-12-13)
([#1485](https://github.com/botiverse/oar/issues/1485)): resuming a native
conversation after a real unmount and remount at the same absolute `cwd`,
without adding a workspace provider interface to OAR.

[`probe.ts`](probe.ts) is provider-neutral. The host supplies two shell
commands (`--restore` and `--release`) that receive `WS_REF` and `WS_CWD`.

## Lifecycle and checks

1. **Refuse before any host command when `cwd` is already mounted, and refuse
   before `session()` when unmounted.** An empty directory is not enough:
   `probe.ts` checks that `cwd` is a mount point (`lstat.dev` differs from its
   parent) and requires `not_a_mount_point` with no sentinel. If `cwd` is
   already mounted, it stops without calling `--restore`, `--release`, or
   `session()`.
2. **Refuse before `session()` when the wrong tree is mounted.** It mounts
   `--wrong-ref` at `cwd`, requires an actual mount (`isMountPoint: true`) with
   `.workspace-id === wrongRef` (`sentinel_mismatch`), releases that owned
   mount, confirms it is unmounted, and stops before calling `session()`.
3. **Restore and verify the target workspace**, checking both mount state and
   `.workspace-id === ref`.
4. **Open and persist state together.** Saves `{ workspaceRef, cwd, runtimeId,
   nativeSessionId }` as JSON, keeping the exact `cwd` string (no `realpath`).
5. **Turn 1.** Asks the agent to write `marker1` to `marker.txt`; requires
   `outcome.kind === "completed"` and confirms the file on disk matches
   `marker1`.
6. **Dispose and account for writers.** Both session opens are wrapped in
   `try/finally` so `dispose()` runs before any owned-mount release on errors
   (including state-save, disk-mismatch, and resumed-ID failures). Scoped to
   the tested `dsh` process runtime (`execution: "process"`). If `dispose()`
   fails (writer shutdown is uncertain), the probe retains the mount for
   recovery instead of calling `--release`.
7. **Rotate `marker.txt` out-of-band.** The host replaces `marker.txt` with
   `marker2` (never shown to the agent in Turn 1) and checks the rotation
   strictly. This prevents Turn 2 from passing by recalling `marker1` from
   conversation memory.
8. **Persist and unmount.** Runs `--release` (which must commit/persist any
   overlay without publishing changes, then unmount). Asserts `marker.txt` is
   no longer visible and `cwd` is no longer a mount point.
9. **Reload state, restore at the exact saved `cwd`, and re-verify** both mount
   state and `.workspace-id`.
10. **Resume and Turn 2.** Opens `runtime.session(installation, { cwd: saved.cwd,
    resume: saved.nativeSessionId })`, requires `resumed.id === saved.nativeSessionId`,
    asks the agent to read `marker.txt` with a tool, and requires
    `outcome.kind === "completed"`, both the reply and a `tool_call_ended`
    output containing `marker2`, and no stale `marker1` in the reply.
11. **Final release.** Disposes the resumed session, releases the owned mount,
    and confirms it is unmounted. Unmounting does not decide whether the
    workspace is published or discarded; a failed probe must not implicitly
    publish changes.

`summary.passed` requires every step above (including marker rotation,
`completed` on both turns, no stale `marker1`, matching native session ID, and
clean final release).

## Run

```bash
pnpm tsx experiments/host-workspace-resume/probe.ts dsh \
  --cwd /abs/path/to/ws \
  --ref ws \
  --wrong-ref other \
  --restore '<host command mounting $WS_REF at $WS_CWD>' \
  --release '<host command persisting then unmounting $WS_CWD>'
```

## Limits and caveats

- **Single-attempt release & failed restore.** `probe.ts` tracks
  `releaseAttempted` per mount (set before invoking `--release`, reset on each
  new mount) so catch-block cleanup never repeats a persistence command that
  may have already committed or unmounted before exiting non-zero. If
  `--restore` exits non-zero while leaving `cwd` mounted, it reports the
  remaining mount for manual recovery without claiming ownership.
- **Distinct-device mount check.** `isMountPoint()` compares
  `lstatSync(cwd).dev` with `lstatSync(dirname(cwd)).dev`. That works for
  distinct-device mounts (such as FUSE or tmpfs) but cannot detect same-device
  bind mounts.
- **Scoped to `dsh` (`execution: "process"`).** `probe.ts` rejects other
  runtime IDs so disposal and cleanup semantics match what was tested.
- **Local runtimes only.** Remote runtimes such as
  [Cybion](../../docs/runtimes/cybion.md) run on the server and never receive
  the host's local `cwd`.
- **`dispose()` may only detach.** For a borrowed harness such as Pi Durable,
  [`dispose()`](../../docs/spec/runtime-matrix.md#what-abort-stops) ends OAR's
  observation while the harness may continue writing. `probe.ts` rejects
  `pi-durable` and `cybion`; a host supporting borrowed harnesses must confirm
  no writers remain before unmounting.
- **Publish vs. discard is separate from unmount.** Unmount ends the mount
  view; keeping, publishing, or discarding the workspace changes is a separate
  host decision.
- **Discard vs. `ephemeral`.** Discarding the workspace tree leaves native
  conversation history intact. [`ephemeral`](../../docs/spec/runtime-matrix.md#refused-session-options)
  controls native persistence (offered by Codex `>= 0.169.0` and the community
  `oi` adapter).
- **Isolation comes from the filesystem layer, not runtime defaults.** Do not
  rely on a runtime's default permission flags as filesystem isolation.

## Verification

Selected, redacted output is in [`results.json`](results.json) (run
2026-12-13 on Linux x86_64 / WSL2, Node `v24.22.2`):

- **OAR:** `33b27b4` (`docs(design): keep workspace lifetime with the host (#1486)`)
- **Runtime:** `dsh` `0.2.2-rc.5` (model route redacted as `redacted-local-route`)
- **Host implementation:** [LayerFS](https://github.com/Ephemeral-AI-Lab/layerfs)
  `v2.0.0` (`1a8d46c`) host-mode FUSE mount (non-root `fusermount3`, ext4
  Store). LayerFS-specific commands stay outside OAR in
  [Mola-maker/oar-layerfs-demo](https://github.com/Mola-maker/oar-layerfs-demo).

Observed results (`passed: true`):

- `failure-unmounted-dir`: rejected with `not_a_mount_point`, `sessionOpened: false`
- `failure-wrong-ref-release`: `exitCode: 0`, `stillMounted: false`, `retainedRef: null`
- `failure-wrong-ref`: rejected with `sentinel_mismatch` (`isMountPoint: true`, `sentinel: "other"`), `released: true`, `sessionOpened: false`
- `restore-and-verify`: passed (`isMountPoint: true`, `sentinel: "ws"`)
- `turn-1-write`: completed, `diskMatchesMarker1: true`
- `dispose`: `execution: "process"`, `error: null`
- `host-rotate-marker`: `marker2` differs from `marker1`
- `release-and-verify-unmounted`: `exitCode: 0`, `markerVisibleAfterUnmount: false`, `stillMountedAfterUnmount: false`
- `remount-and-verify`: passed (`isMountPoint: true`, `sentinel: "ws"`)
- `resume-session`: `sameNativeSessionId: true`
- `turn-2-read-after-remount`: completed, `replyHasMarker2: true`, `toolSawMarker2: true`, `replyHasStaleMarker1: false`
- `dispose-resumed`: `execution: "process"`, `error: null`
- `final-release`: `exitCode: 0`, `stillMounted: false`, `retainedRef: null`

Negative controls (offline, logging host commands):

- **Empty directory + no-op restore:** `failure-wrong-ref` failed with `not_a_mount_point`, `passed: false`, exit non-zero, and `--release` was not called.
- **Pre-existing mount (`/tmp` on tmpfs):** `failure-unmounted-dir` failed with `isMountPoint: true` (`missing_sentinel`), `passed: false`, exit non-zero, and zero host commands were invoked.
