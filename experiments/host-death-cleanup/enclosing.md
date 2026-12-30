# Two sessions in one Windows application

[Issue #1523](https://github.com/botiverse/oar/issues/1523), 2026-12-30.
The [two-worker experiment](isolation.md) gave each worker its own
Windows job. What happens when two sessions share a process, or when
an enclosing job already limits the application?

## Where a background command ends

The [desktop fixture](desktop.ts) is one Node process with two open
sessions and a detached helper of its own. Session B opens first in
its own directory. Session A starts the measured tree. For Pi both
sessions use the bundled SDK in that same process and the same local
aimock provider. The ACP control uses two scripted agents.

The [supervisor](WorkerJobs.cs) puts itself in a job with a 32-process
limit. It launches the desktop in a nested kill-on-close job and checks
membership in both. Only the inner job has kill-on-close enabled. An
unrelated child of the observer stays outside these two jobs.

```text
observer
  unrelated child
  supervisor in enclosing job
    desktop in inner job
      detached application helper
      session A -> measured process -> detached child
      session B -> fresh turn after A is disposed
```

On Windows 10 build 19042, Node 24.19.0, Pi 1.9.0 and OAR base
`9d96be3f`, the [recorded run](enclosing-2026-12-30.jsonl) gave the
following results. Each entry reports the **measured process / child**
before any observer cleanup.

| Session A | 3 s after A's disposal | After B answered | After desktop exit |
|---|---|---|---|
| Scripted ACP agent with a detached tool | gone / gone | gone / gone | gone / gone |
| Pi SDK running a foreground Bash command | gone / gone | gone / gone | gone / gone |
| Pi SDK after a command returned with a background task | alive / alive | alive / alive | gone / gone |

The foreground command runs a Node tool and waits. The background
variant launches the same tool detached with ignored stdio and returns.
We require A's turn to complete in the background case and verify the
tool and child are alive before requesting disposal. A background task
can be deliberate. This measurement alone cannot determine whether the
user wanted it to continue.

The application helper survived A's disposal and B's fresh turn in all
three cases. Two additional runs killed the desktop with both sessions
open, once with ACP and once with the foreground Pi command. Neither
ran disposal or a peer turn. After desktop exit the helper and both
tracked processes were gone in all five runs. The outside child survived.

For comparison the last run used the **same completed Pi command** in
a dedicated worker under the same 32-process parent limit. The worker
disposed its session and exited. The supervisor closed that worker's
job. Both tracked identities were gone before a separate ACP worker
completed a new turn. This check includes worker exit. It does not show
that session disposal alone stopped the background task.

## A worker can start and still lack room for a tool

The [admission control](admission.ts) runs Node directly without a loader
or SDK. Its inner job has no process quota. Only the enclosing job limits
the number of processes. The supervisor itself consumes one slot.

| Enclosing limit | Other occupant | Application launch | Tool launch |
|---|---|---|---|
| 2 | One live sibling in a separate inner job | `CreateProcessW` refused with 1816 | Never attempted |
| 2 | Sibling job closed and exit confirmed | Same application admitted in the same target job | Node reported `UNKNOWN`, no child PID or marker |
| 3 | None | Application admitted | Same command wrote its marker and exited 0 |

The supervisor checks job membership on live process handles and checks
that the sibling is still running when the first launch fails. The
second attempt is a controlled comparison after freeing a slot. It keeps
the original job assignment. The three-slot run uses a fresh supervisor.
Only the native refusal identifies error 1816. A Node `UNKNOWN` error
by itself cannot diagnose quota exhaustion.

## Implications for a host

- Await disposal for normal shutdown. Decide whether background work
  should outlive the session before placing it in a shared process.
- If a session's descendants must end independently, put that session in
  a dedicated worker, release its job on exit and keep other application
  helpers outside it. A job containing the whole desktop ties their
  lifetimes together.
- Report the failing operation and preserve the native error when
  available. Handle tool launch failures even after a successful worker
  launch. Retrying outside the job would lose containment.

These are fixture observations. OAR installs no Windows job by default.
The process limits were chosen for controlled comparisons. They are
not sizing recommendations. UI restrictions, alternate shell launchers
and work delegated to external services remain untested.

The [shutdown follow-up](shutdown.md) tests when a host can confirm
cleanup of a dedicated worker before launching its replacement.

## Reproduce

Use the [Windows prerequisites](windows.md) and run each command
separately from the repository root.

```powershell
pnpm exec tsx experiments/host-death-cleanup/enclosing.ts
pnpm exec tsx experiments/host-death-cleanup/enclosing.ts acp
pnpm exec vitest run tests/process-host-death-windows.test.ts
```

The CLI always runs both quota controls. Select `acp` or `sdk` to limit
the session cases. The Windows tests exercise both quotas and the two
shared ACP cases without Pi or a provider. The observer uses PID and
start time, samples before fallback cleanup and rejects runs that reach
the fixture's 60 second safety timer. It never requires a leak.
