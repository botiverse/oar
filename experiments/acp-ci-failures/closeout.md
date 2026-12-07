# Native CI investigation closeout

The November 7 investigation localized OpenCode's slow successful Windows
prompts to native snapshot tracking. The December 7 review assessed the
remaining diagnostics against the intervening 30 days of ordinary runs.
[Original investigation](README.md)

## Diagnostic retention

| Diagnostic | December 7 decision and evidence |
| --- | --- |
| CodeBuddy npm debug logs and install timing | Retired. The daily installer smoke passed on Linux, macOS and Windows over the review period. The 180-second install timeout did not recur. Its cause is unknown. The smoke still checks native installation and repeat installation with a 240-second child limit. [Original timeouts and phase measurements](windows-followup.md#codebuddy-and-next-decisions) |
| Synthetic ACP provider request and reply journal | Retired. The macOS Antigravity MCP case did not repeat the missing `clash-user` result. The cause is unknown. Vendor assertions can still inspect the requests captured by their own proxy. [Original failure](README.md#antigravity-the-scripted-providers-decision-was-not-archived) |
| Windows Codex pending-removal process snapshot | Retired. No natural pending removal triggered a snapshot during the review. The cause of the original delay is unknown. The cleanup helper retains its five-second wait, retry policy and late-outcome records. [Cleanup validation](../windows-codex-ci/vendor-cleanup.md) |
| Grok Windows startup instrumentation | Retire the push workflow's process wrappers and launch probes. Fresh-HOME suite initialization reached 24.416 seconds in the November 18 sample, within the product's 60-second budget. The separate 15-second probe reported four `LaunchLeakError` failures in the last three days. The causes of the write and termination stalls remain unknown. [Startup measurements](../grok-startup/README.md) |
| Automatic OpenCode native-log copying | Retired in November after the slow interval was localized. The [manual comparison](opencode-first-prompt.ts) calls the [bounded copier](opencode-evidence.ts) before disposing of the fixture HOME. Its manifest records up to four files and 1 MiB per file, including gaps and omissions. |

## OpenCode: Windows validation completed

The [snapshot report](opencode-snapshot.md) retains the original successful
Windows intervals of about 9 to 159 seconds inside native `add()`/`write-tree`
preparation. It does not separate Git, filesystem, CPU or scheduling cost.
PR #681 moved the four MCP/failure vendor files to small Git projects, without
disabling snapshots. Their first Windows observation then exposed a real
saved-directory comparison bug: the temporary parent's 8.3 spelling differed
from the native listing's long spelling. PR #683 fixed the shared comparison
with `realpathSync.native`; the raw fixture input and refusal assertions stayed.

The subsequent
[Windows OpenCode job](https://github.com/botiverse/oar/actions/runs/42311306143/job/128213127757)
passed all ten native cases, including attach/resume. Eight vendor first
snapshots took 235 to 288 ms from `initialized` to `tracking`, followed by
1.307 to 1.869 seconds to the agent stream. The shared behavior fixture's
19.453-second snapshot is a separate sample and is excluded from that range.
The [selection](closeout-selected.json) retains source log hashes, artifact
identity and each vendor timeline, without paths or native session IDs.
Recompute them with [native-snapshot-timeline.py](native-snapshot-timeline.py).

At main `929bd86e`, all
[39 required checks](https://github.com/botiverse/oar/actions/runs/42320021832)
and [three Windows ACP jobs](https://github.com/botiverse/oar/actions/runs/42320021880)
passed. Its [OpenCode job](https://github.com/botiverse/oar/actions/runs/42320021880/job/128242044355)
again passed the ten vendor cases, with no slow or failed
`opencode-vendor-cwd` cleanup record. These verify the smaller fixtures and
directory fix; they do not establish a remedy for every historical timeout
or predict large-repository performance for hosts.

## What remains unresolved

The [CodeBuddy selections](windows-followup.md#codebuddy-and-next-decisions)
show unpacking dominating three successful installations. The earlier
uninstrumented timeouts cannot be attributed to that phase. Five successes
are sufficient for the agreed initial sampling; more dedicated runs are
unnecessary.

The [Antigravity report](README.md#antigravity-the-scripted-providers-decision-was-not-archived)
keeps the original missing `clash-user` failure and ten successful Linux
controls. No new evidence identifies a premature matcher decision or a
native omission. The original run lacked the provider evidence needed to distinguish them.

On November 7 Grok failed two shared cases at initialization in
[main job 128225418265](https://github.com/botiverse/oar/actions/runs/42315029120/job/128225418265),
then passed all seven later controls. The OAR path took 5.703 seconds on its
first launch and 328 ms on reuse; the observed Node path took 8.236 seconds
and 343 ms. Those controls used different processes after the suite and do
not explain the failing launches. The next main job passed; this does not
erase the retained failure. Raw evidence identifiers are in the selection.

Several independent failures encountered during the investigation received
bounded fixes: the fake Kimi login writer retries Windows `EPERM` while
preserving its old JSON; the paused-host abort test uses a fixture that
cannot complete cancellation before the forced-exit assertion; image fixture
cleanup uses the existing bounded-wait helper; and the watchdog fixture
waits for the reporter's actual case record before blocking its worker.
The [watchdog evidence](../windows-watchdog/README.md#windows-validation)
confirms its named timeout and process termination on Windows. None of these
explains CodeBuddy, Antigravity or Grok's original failures.

One image-only fixture removal previously remained pending after five
seconds without a final record. PR #686 and its main Codex jobs passed both
image cases without another such record. Keep that count at one and inspect
process/file occupancy if it recurs naturally. Separate pending `codex-home`
records still exist; a pending deletion alone does not identify the lock
holder or prove a surviving native process.

## Cleanup validation

On Linux x64 with OpenCode 1.19.5 and Node 24.19.0, all ten ordinary vendor
cases passed with no `native-opencode` directory; incremental ACP provider
records remained. The manual comparison completed eight tool turns and
retained four complete native logs, with no omissions or truncation. Its
identity, counts and raw-result digest are in the selection above.
The full commit gate passed: typecheck, lint, 3,668 unit tests and 18 mock
behavior cases.

The earlier Windows observations validate the merged fixes, not this new
removal of the copy hook. Cross-platform results for the cleanup come from
its own CI.
