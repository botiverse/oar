# Windows tool lifetime after host death

[Issue #1523](https://github.com/botiverse/oar/issues/1523), 2026-12-28.
The [original measurement](README.md) put a Node tool directly under a
Node agent. A shell between those processes changes the result. A tool
can outlive a killed Windows host even when it never requested detachment.
This also happened with Pi's built-in Bash tool in both SDK and RPC sessions.

## Results

Windows 10 build 19042, Node 24.19.0, Pi 1.9.0, Git for Windows 2.45.1
(Bash 5.2.26), OAR at `da1b9c76`. One fresh host per cell. Each entry is
**fixture parent / fixture child** three seconds after supervisor exit,
before fixture cleanup. The last column is a dedicated-host experiment.
The [captured JSON lines](windows-2026-12-28.jsonl) preserve each observation
without paths, process IDs or process tables.

| Path | Child spawn | Kill host | Dispose and exit | Kill host with outer job |
|---|---|---|---|---|
| ACP | ordinary | gone / gone | gone / gone | gone / gone |
| ACP | detached | gone / alive | gone / gone | gone / gone |
| cmd | ordinary | alive / alive | gone / gone | gone / gone |
| cmd | detached | alive / alive | gone / gone | gone / gone |
| Pi SDK | ordinary | alive / alive | gone / gone | gone / gone |
| Pi SDK | detached | alive / alive | gone / gone | gone / gone |
| Pi RPC | ordinary | alive / alive | gone / gone | gone / gone |
| Pi RPC | detached | alive / alive | gone / gone | gone / gone |

An unrelated process outside the dedicated host stayed alive in all 24
runs. The observer checked that both reported processes were gone after
cleanup in each case. This is a comparison of process shapes on one
machine. It does not estimate how often a production host leaks a tool.

## What was running

The last two nodes on each line are the two measured identities.
Only the final Node child varies its `detached` flag.

```text
acp   host -> Node fake ACP agent -> Node child
cmd   host -> cmd.exe -> Node tool -> Node child
sdk   host with Pi SDK -> Git Bash -> Node tool -> Node child
rpc   host -> bundled Pi RPC -> Git Bash -> Node tool -> Node child
```

The [host](host.ts) opens a real OAR ACP session on the scripted peer.
The cmd control uses `spawnLineProcess` with tree cleanup enabled, without
a model or an SDK. For Pi, a loopback aimock provider requests one
built-in Bash call. It launches the fixture and waits, with a trailing
shell command so Bash cannot simply replace itself with the fixture.
Both Pi placements use temporary settings and an explicit local model.

The [observer](windows-job.ts) waits for host readiness and a complete
[fixture report](../../tests/fixtures/agent-tree.mjs). It checks both
PIDs and creation times before asking the supervisor to act. On the crash
path the supervisor terminates only its direct child using the original
process handle. No tree walk runs. On the normal path the host awaits
`session.dispose()` (or the line process's tree stop and exit for cmd)
and writes a completion marker. The observer checks that marker only
exists for a normal stop. Neither a missing startup report nor a failed
job assignment counts as a successful cleanup.

## Why the shell matters

[Node 24.19.0's libuv](https://github.com/nodejs/node/blob/v24.19.0/deps/uv/src/win/process.c#L60-L102)
explicitly assigns ordinary children to a job with both kill-on-close
and silent breakaway. A Node agent that starts an ordinary child can give
that child the same protection through its own libuv job. A shell can
launch a command outside that chain. This explains why the cmd control
exhibits the same gap without Pi. The probe measures liveness, not the
membership of every intermediate process in a job.

[WindowsHost.cs](WindowsHost.cs) compares the same launcher with and
without an anonymous outer [job object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects).
It holds the only handle, sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
and grants no breakaway. The host waits for a signal on stdin before
opening any session. The launcher releases that barrier only after
successful assignment. Closing its handle after host exit also ends
descendants that left an inner job but stayed in the outer one under
[Windows nesting rules](https://learn.microsoft.com/en-us/windows/win32/procthread/nested-jobs).

## Reproduce

On Windows with Node 24, the repository dependencies, the .NET Framework
64-bit C# compiler used by the process fixtures, and Git Bash for Pi, run
from the repository root.

```powershell
pnpm exec tsx experiments/host-death-cleanup/probe.ts
pnpm exec tsx experiments/host-death-cleanup/probe.ts cmd sdk
pnpm exec vitest run tests/process-host-death-windows.test.ts
```

The [probe](probe.ts) accepts any subset of `acp cmd sdk rpc` and prints a
platform header followed by one JSON line per cell. A true `parentAlive`
or `childAlive` means that the original identity survived the observation
window. The [Windows tests](../../tests/process-host-death-windows.test.ts)
cover ordinary Node ownership, explicit cmd cleanup and the outer job
with detached children. Two additional tests check the observer protocol.
Early host exit must fail without waiting for a stop command. Observer
EOF must stop the test tree and return a distinct abandonment code.
Neither case contributes a measurement. The tests never require a leak.
An enclosing job on another machine can already prevent breakaway.

## Deployment boundary

The supervisor is a test fixture. OAR ships no new native binary and
changes no process policy. A desktop application can have unrelated
children, user-launched background work, or several independent sessions.
Putting that application in this job would tie all those lifetimes
together. Even the fixture gates session creation, not Node bootstrap.

A production design needs a dedicated ownership boundary before a tool
can start, a policy for hosts already in restrictive jobs, and a way to
surface assignment failure. The in-process SDK has no separate runtime
PID to assign. Until those decisions are made, hosts should await disposal
whenever possible and avoid assuming RPC placement alone contains every
Windows tool after abrupt host death.

The [two-worker follow-up](isolation.md) tests assignment during process
creation, a failed launch into a full job and independent worker lifetimes
under one supervisor.
