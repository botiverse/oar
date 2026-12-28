# What a killed host leaves running (2026-12-17)

[Windows follow-up with cmd and Pi SDK/RPC](windows.md) (2026-12-28):
ordinary shell-launched descendants can also survive. The original Windows
rows below cover a Node agent spawning a Node child directly.

[#1523](https://github.com/botiverse/oar/issues/1523): a host that dies without running any cleanup
(SIGKILL, a crash, the OOM killer) never calls `dispose()`, and the Node `exit` hook does not run.

## Setup

A host process opens an ACP session through `acpSession` on `tests/fixtures/fake-acp-agent.mjs`,
loaded with `tests/fixtures/agent-tree.mjs` so the agent starts one tool, a Node process sleeping
60 s. Three shapes: plain; the agent ignores EOF and SIGTERM; and the same with the tool in a session
of its own (`setsid` on POSIX, `detached: true` on Windows). Once the tree runs, the host is killed
outright (SIGKILL on POSIX, `taskkill /F` on the host's pid on Windows). Three seconds later the agent
and the tool are checked by pid and start time. Node 24, `OAR_KILL_GRACE_MS=1000`. All clones and
fixture processes were removed afterwards.

## Result

Agent / tool three seconds after the host was killed:

| Shape | macOS main | Linux main | Windows main | macOS guarded | Linux guarded |
|---|---|---|---|---|---|
| plain | alive / alive | alive / alive | gone / gone | gone / gone | gone / gone |
| agent ignores EOF and SIGTERM | alive / alive | alive / alive | gone / gone | gone / gone | gone / gone |
| same, tool detached | alive / alive | alive / alive | gone / **alive** | gone / gone | gone / gone |

macOS 26 (Darwin 27.2), Linux 6.8 (x86-64), Windows 11 build 26200; main at `0ce9a819` and
`6314e41`, guarded = this change applied to main.

On POSIX nothing ends a runtime once its host is gone: each leads a process group of its own. On
Windows, Node puts the ordinary direct child in a job that ends with the host.
The Node agent in this fixture also assigns its ordinary child to a job.
With `detached: true` the agent skips that assignment and the child survives here.

## Why the guardian holds the runtime's stdin

The runtime's stdin is a socket pair (libuv). The host's `end()` is a `shutdown`, which reaches the
runtime as EOF even while another process holds a duplicate, so graceful shutdown is unchanged. A dead
host only closes its descriptors: while the guardian's duplicate is open the runtime sees no EOF.
Without it, a runtime that exits on EOF would be gone before a watcher could walk its tree, and a tool
that left its group would be reparented with nothing tying it back. In a prototype, the guardian woke
at host death and the runtime saw EOF only when the guardian exited one second later.

A `/bin/sh` guardian costs about 2 MB resident on macOS, against about 40 MB for an idle Node process
doing the same, and does not depend on the host's executable, so compiled hosts are covered as well.
