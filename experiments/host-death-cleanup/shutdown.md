# When can a host replace a Windows worker?

[Issue #1523](https://github.com/botiverse/oar/issues/1523).
A desktop host wants to retire a worker, keep unrelated work alive
and start another worker in the same directory. The decision needs
three independent facts.

1. Did session disposal return?
2. Did the worker exit and did its job become empty?
3. Does the host still want another worker after observing that result?

A successful answer to one question cannot answer the others. The
[production placement decision](../../docs/design/system.md#lifetime-of-a-host-owned-worker)
belongs to the application. This is a runnable host experiment. It adds
no binary, launcher, public option or process policy to OAR.

## Choose the owner before launch

| Requirement | Where the work belongs | What can end it |
|---|---|---|
| Background work may end with one session | A dedicated worker and its own job | That worker's owner, after requesting disposal |
| Sessions share a server or SDK process | A worker owned by the whole group | Retire the worker only when all tenants can end |
| A service must survive a session or worker restart | A separate service owner from the outset | That owner's independent shutdown policy |
| Ownership is uncertain or the host cannot create the required job | Decline the requested guarantee and report the failed operation | Never guess by name, reused PID or working directory |

The [shared desktop observation](enclosing.md) includes a completed
command that left a detached task alive. Forcibly ending the shared job
would also end the desktop helper. Deciding by process ancestry after
the command returned cannot recover the user's intent. The [parent
quota control](enclosing.md#a-worker-can-start-and-still-lack-room-for-a-tool)
also shows why admission and tool startup need separate error handling.

## Stop and verify

The [supervisor](WorkerShutdown.cs) creates a fresh, private, kill-on-close
job under an enclosing job with a 32-process quota. The [launcher](WorkerJobs.cs)
assigns the worker at creation and checks membership. Only the supervisor
holds the job handle. Each worker starts an unreferenced, detached child
before loading OAR. The old job and process handles stay open throughout
the handover.

1. **Stop accepting new work.** The host should serialize stop and
   replacement for this worker. The fixture refuses a premature request
   and checks that the original identities are still alive.
2. **Offer a graceful stop.** The host calls for disposal over its own
   control channel. Wait on the worker handle with a host-owned deadline.
   A timer in the worker cannot interrupt a blocked event loop. On this
   fixture the normal allowance is 20 seconds and the deliberately
   blocked cases use 1.5 seconds.
3. **Check the whole job.** Read
   [`ActiveProcesses`](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_accounting_information)
   even after a clean root exit. If members remain, use
   [`TerminateJobObject`](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-terminatejobobject)
   on this dedicated job. The supervisor needs no process table, helper
   launch or PID from the worker.
4. **Verify while holding the handles.** Require the worker handle to be
   signaled and the job to report zero active processes within a separate
   five-second verification budget. On query, wait or termination failure,
   or an expired budget, report the failure and withhold replacement.
   Closing the handle is still the last fallback. It cannot retroactively
   confirm cleanup.
5. **Make a new decision.** Only a verified stop makes the supervisor
   issue a fresh identifier. The observer checks the original process
   identities independently, then echoes that identifier to authorize
   one fresh launch. The supervisor checks the old job again and starts
   the replacement in a new job. The identifier correlates the request
   with this observation. A production application must secure its own
   control channel.

The replacement opens a new session in the same directory, completes a
fresh scripted turn and disposes. Nothing replays the prior input. Job
accounting says nothing about writes already committed, requests sent to
external services, or native resume state. A host that loses the supervisor
itself loses this confirmation path. See [the owner-crash control](isolation.md)
for the independent last-handle fallback.

## How to read the results

Each [observation](drain.ts) checks PID and start time, independently of
the job query. The observer has an unrelated child that must survive.
All checks precede fallback fixture cleanup and must finish before the
tool's own 60-second safety timer. Scratch files order the fixture and
record disposal. They cannot authorize termination or replacement. The
fixed commands, simulated failures and time budgets are test inputs.

## Captured run

[Windows 10 build 19042, Node 24.19.0, 2026-12-30](shutdown-2026-12-30.jsonl),
OAR base `44aafa5c`. The ACP agent is scripted. Pi 1.9.0 uses its real
in-process SDK and Bash tool with a local aimock provider. Counts are
job members immediately before and after cleanup in this run. Helpers
can exit on their own, so only the final zero is an invariant.

| Placement | Case | Disposal returned | Worker exit code | Job members | Fresh turn |
|---|---|---|---:|---|---|
| ACP | cooperative | yes | 0 | 2 to 0 | yes |
| ACP | blocked | no | 73 | 6 to 0 | yes |
| ACP | linger | yes | 73 | 4 to 0 | yes |
| ACP | startup | no | 17 | 1 to 0 | no |
| ACP | disconnect | no | 73 | 6 to 0 | no |
| ACP | stale | yes | 0 | 2 to 0 | no |
| Pi SDK | cooperative | yes | 0 | 1 to 0 | yes |
| Pi SDK | blocked | no | 73 | 9 to 0 | yes |
| Pi SDK | linger | yes | 73 | 4 to 0 | yes |
| Pi SDK | background | yes | 0 | 3 to 0 | yes |

- `cooperative` asks a responsive worker to dispose and exit. The
  detached bootstrap child still requires job cleanup.
- `blocked` stops the worker event loop while the fixture is live.
  `linger` instead finishes disposal, spawns a new detached child after
  the initial inventory and then blocks. The observer verifies the late
  child's identity too. Exit code 73 is the fixture's termination code.
- `startup` injects exit 17 after the bootstrap child starts. The
  supervisor notices while the control pipe is still open. `disconnect`
  closes the observer's control pipe while the worker is running.
- `stale` queues a replacement request without the new identifier. The
  worker exits cleanly and the job empties, but the request is refused.
- `background` waits for a completed Pi turn whose Bash command
  deliberately left a detached tool running. The old job still held
  three processes after worker exit in this sample.

## Reproduce

Use the [Windows prerequisites](windows.md) from the repository root.
Run each probe separately. The CLI takes an optional `acp` or `sdk`
filter. The Windows tests cover the six ACP cases without Pi.

```powershell
pnpm exec tsx experiments/host-death-cleanup/shutdown.ts
pnpm exec vitest run tests/process-host-death-windows.test.ts
```
