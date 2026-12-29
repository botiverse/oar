# Owning independent Windows workers from launch

[Issue #1523](https://github.com/botiverse/oar/issues/1523), 2026-12-29.
An application that already runs OAR in dedicated workers can tie the
tools of each worker to that worker's lifetime while keeping other
workers usable. The application needs to own a separate Windows job for
each independent worker and close it when that worker exits. If the
application dies first, Windows closes both handles.

The [single-host experiment](windows.md) assigned a running Node process
to a job and used a pipe to defer session startup. That leaves Node
bootstrap outside the guarantee. It also says little about an application
that must keep serving other sessions after one worker crashes.

## What changed

The [supervisor](WorkerJobs.cs) creates two anonymous jobs with
[`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_limit_information)
and no breakaway flags. It supplies one job to each `CreateProcessW` call
using [`PROC_THREAD_ATTRIBUTE_JOB_LIST`](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute).
This [launch-time assignment](https://devblogs.microsoft.com/oldnewthing/20230209-00/?p=107812)
removes the window between starting a worker and assigning it to a job.
The supervisor passes no inheritable handles and checks each worker's
membership in **both** jobs with `IsProcessInJob`.

```text
observer
  unrelated Node process
  supervisor (sole owner of both job handles)
    job A   Node worker -> early detached child
                        -> ACP, cmd, Pi SDK or Pi RPC -> fixture tree
    job B   Node worker -> early detached child
                        -> scripted ACP agent -> detached tool
```

Each [worker](worker.ts) starts its early child before importing OAR.
That child is outside OAR's cleanup registry. Each worker has a
private working directory. Their detached fixture children have no
terminal or control pipe keeping them alive. The supervisor watches kernel
process handles. An exit releases just the corresponding job. The
observer's file markers order the experiment and carry no job handles.

## Measurements

Windows 10 build 19042, Node 24.19.0, Pi 1.9.0, Git Bash 5.2.26,
OAR base `ea9f6a22`. One fresh pair per cell in the
[captured run](isolation-2026-12-29.jsonl). Pi used its built-in Bash
tool and a loopback aimock provider. The ACP peer used a scripted agent.

| Worker A | A killed | A disposed and exited | Supervisor killed |
|---|---|---|---|
| ACP | A gone, B answered | A gone, B answered | Both gone |
| cmd | A gone, B answered | A gone, B answered | Both gone |
| Pi SDK | A gone, B answered | A gone, B answered | Both gone |
| Pi RPC | A gone, B answered | A gone, B answered | Both gone |

The [observer](pair.ts) verifies eight distinct live identities by PID
and process start time before acting. For each worker it tracks the
worker, early child, fixture agent or tool, and detached grandchild.
Intermediate shells and the Pi RPC process are not sampled individually.
All four tracked identities must disappear within the cleanup check
before fixture teardown. Each run must finish before the fixture's own
60 second lifetime expires. The unrelated process survived every run.

After A exits, the observer waits for the supervisor to release A's job
and checks that all of B's identities are still live. Only then does it
request a new turn on B's existing ACP session. An answer requires a
completed turn, followed by normal disposal and a clean exit. When the
supervisor itself is killed, neither worker disposes or receives a new
prompt. In the JSON lines, `peerTurn: false` denotes this case.

A separate control fills a one-process job with an idle process and
requests another worker with the same launch code. Windows rejected
creation with error 1816 (`ERROR_NOT_ENOUGH_QUOTA`). The original member
was still running, the supervisor reported the error and there was no
worker startup report. This exercises one real resource limit. Other
[enclosing jobs and UI restrictions](https://learn.microsoft.com/en-us/windows/win32/procthread/nested-jobs)
can affect admission and have not been tested here.

## How an embedding application can use the result

1. Choose the lifetime before launch. Keep unrelated desktop tasks
   outside the job. Give independently disposable sessions separate
   workers. A shared runtime and all its tenants form one lifetime.
2. Have the long-lived owner create the job and start the worker in it.
   Keep the job handle private. A copy held by a worker could prevent
   the last handle from closing when the owner dies.
3. If setup or process creation fails, close the handles, report the
   failed operation and native error to the caller, and decline startup.
   Retrying without the job would silently drop the requested guarantee.
4. On normal shutdown, await session disposal for protocol cleanup and
   persisted state. Release the job on worker exit even if disposal
   failed. An abrupt exit cannot flush messages or restore a session.

The fixture uses fixed commands and runs on Windows with the job-list
attribute. It does not install a launcher or change OAR's defaults.
An SDK running in the desktop process has no separate worker to contain.
A worker that hangs without exiting also needs a shutdown policy from
its owner. This experiment neither defines that policy nor prevents
work delegated to an independent service.

## Reproduce

Use the [Windows prerequisites](windows.md) and run from the repository root.

```powershell
pnpm exec tsx experiments/host-death-cleanup/isolation.ts
pnpm exec tsx experiments/host-death-cleanup/isolation.ts cmd
pnpm exec vitest run tests/process-host-death-windows.test.ts
```

The CLI accepts any subset of `acp cmd sdk rpc`. It checks admission
first and prints a row only after all assertions for that case pass.
The Windows tests run the capacity control and the three cmd/ACP pair
cases without requiring a Pi installation or a provider.
