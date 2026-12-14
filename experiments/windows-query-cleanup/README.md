# A listing's answer before its process tree stops (2026-12-14)

[#1396](https://github.com/botiverse/oar/issues/1396): after [#1456](https://github.com/botiverse/oar/pull/1456)
made one Windows process-table read cheaper, most of a Windows model listing was still spent stopping
a process tree that had already answered.

## Setup

windows-book (Windows 11 build 26200, 12 cores, ~320 processes), OAR at `3fb9d258` in a temporary
clone, Codex 0.175.0 (the CI pin) from npm in a temporary prefix, and the sea-trial Codex mock. The
mock's `CODEX_HOME` was set on the host process, not in `ListModelsOptions.env`, so the listing reads
the default state. A timing mark recorded when `withQueryDeadline`'s trees had stopped. npm's
`codex.cmd` starts `codex.exe` as a descendant, so each stop reads the process table twice. The clone,
the prefix and the mock homes were removed afterwards.

## Result

Seven listings each, median:

| | Answer returned | Tree stopped |
|---|---|---|
| main | 1562 ms | 1562 ms |
| branch | 220 ms | 1563 ms |

Ten listings back to back took 15.4 s on main and 2.1 s on the branch. Right after them, five
branch trees were still stopping. Five seconds later both runs were back to the same count of
processes under the temporary directory (one) and of PowerShell processes (18 before and after), so
no helper accumulated.

The unit and real-process tests for this change (`tests/query-background-cleanup.test.ts`,
`tests/codex/codex-list-models-cleanup.test.ts`), the Codex listing tests, the native query
deadlines and host-exit tests passed on the same machine: 49 passed, with 1 POSIX-only test skipped
as on main.

A host that exits while a stop is still running gets the exit hook's existing line
`[oar] Descendant cleanup could not be verified: before_force ps: descendant_exit_unconfirmed` on
macOS, and both processes are gone afterwards. Main prints the same line when a host exits during a
joined listing's stop. The difference is only when that window occurs: after the answer instead of
before it.
