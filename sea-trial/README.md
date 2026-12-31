# sea-trial: the behavior test estate

    main.ts        one backend per process: OAR_TEST selects; absent skips locally,
                   OAR_TEST_REQUIRE_AVAILABLE=1 fails a missing installation
    all.ts         several backends with bounded concurrency (each in a process)
    cases/         the shared behavior suite: public-API assertions only,
                   must run on EVERY backend (real logins included)
    vendor/        *.vendor.test.ts: vitest, OAR_TEST-gated; anything that
                   needs the scripted provider's view or vendor fingerprints
    vendor/support/ assertion helpers, tool-round script, system-prompt capture,
                   echo MCP server entries and scripted calls
    harness/       backends.ts (OAR_TEST → runtime + optional aimock),
                   aimock.ts (scripted-provider setup per runtime),
                   aimock-acp.ts (the same for the ACP CLIs),
                   acp-backends.ts (shared CI and daily-probe composition),
                   runner.ts / subject.ts / trace.ts
    fixtures/      the in-process mock runtime (contract-in-one-screenful)

Layer rule (see docs/development.md): the assertion channel decides where a test
lives. Artifacts land under ./oar-trial-run/ per run.

## Command-line selection

`pnpm sea-trial` runs the mock backend by default. Positional arguments and
repeated `--case <id>` select cases; duplicates run once, and unknown ids fail
before a fixture starts. `--backend <id>` overrides `OAR_TEST`,
`--concurrency <n>` overrides `OAR_TEST_CONCURRENCY` up to a backend's own
concurrency cap, so an explicit lower limit is honored without weakening a
serialized backend. `--require-available` has the same effect as
`OAR_TEST_REQUIRE_AVAILABLE=1`.
`--no-require-available` explicitly overrides that environment setting and
allows an unavailable backend to skip. Negation is limited to this option;
unrelated `--no-*` flags remain invalid. Concurrency must be a positive safe
integer. Single-backend `--list` prints all case ids or only the selected case
filters in suite order, rejecting unknown ids before backend selection. `--help`
prints all options; neither starts a backend. `--list-backends` prints
the sorted union of registry runtimes and fixture selectors without probing an
installation, starting a fixture, or creating artifacts. Invalid invocations
print a concise diagnostic without a stack trace.

`pnpm tsx sea-trial/all.ts [<backend>...]` retains its bounded multi-process
execution and accepts repeated `--backend`, `--case`, `--concurrency`, and
`--require-available` options. `OAR_TEST_BATCH_CONCURRENCY` sets the backend
process limit independently of the child's `OAR_TEST_CONCURRENCY` case limit;
`--concurrency` takes precedence, and an empty environment value uses the
computed default. `--fail-fast` or `OAR_TEST_FAIL_FAST=1` stops new child
launches after the first failed backend. `--no-fail-fast` explicitly overrides
the environment, with the last positive or negative flag taking precedence.
Active backends are allowed to finish; unlaunched targets remain in
the report with a null exit code, `skippedAfter` set to the failed target, and a
`NOT RUN` status. They are excluded from the final failure list, unlike genuine
null-code launch failures. Backend ids are
deduplicated. Every case and
backend id, including selectors outside the default list, plus inherited case
and batch concurrency, is validated before creating a run directory or child.
Case and availability options, including a negative override of an inherited
requirement, reach every child. One failed launch does not
cancel the others, and `report.json` records launch failures with a null exit
code. The report includes the selected backends and cases, requested batch
concurrency (`null` for the computed default), availability policy and fail-fast
policy under `selection`. It also includes whole-batch and per-backend
`durationMs` values plus a structured terminating `signal` (`null` when none). Children run from the workspace root even when `all.ts` is invoked by its
absolute path elsewhere. A relative `OAR_TRIAL_RUN_DIR` is resolved to an
absolute path before it reaches those children. Every fixture exclusively
creates a permanent private (`0600` on POSIX) `trace-*.jsonl` file. The CLI
requests `trace.jsonl` with exclusive creation; an existing name is never moved
or replaced, and a competing invocation uses its own unique file instead.
Writers retain their owned descriptor, so late writes cannot enter another
trace, and failed reopens leave no active target or staged file. Programmatic
`runSeaTrial` calls use their supplied environment for trace placement rather
than reading a different global run directory. The CLI closes its descriptor after completion;
a selection failure or unavailable backend that never opened a trace leaves its
caller's active trace untouched. Without an explicit setting,
each invocation gets a unique directory even when another starts in the same
millisecond. Each output log is private (`0600` on POSIX), exclusively created,
and opens before its child starts. An existing file is never truncated: a
repeated backend uses a unique `output-*.log`, and its result records `logPath`.
A synchronous launch throw finalizes that log before escaping.
Later log errors retain a diagnostic, resume paused stdio, wait for that child,
and do not discard other backend results. Output
backpressure pauses the corresponding child stream, raw logs retain bytes
across UTF-8 chunk boundaries, and summary decoding is incremental. Windows
CRLF line endings are normalized only in retained summaries; the carriage
return does not count toward the decoded line limit, including when CRLF is
split across chunks. Raw output logs remain byte-for-byte unchanged. At most
1,000 non-terminal matching summary lines are retained per backend, with an
explicit omitted count; up to two terminal result lines remain visible even
when the excerpt is full. The full output log is unchanged. Child stdio errors also produce a null
exit code rather than escaping the per-backend
boundary. A backend finishes only after its stdio closes and its output log is
finalized. A child that exits without exactly one exact result or availability
summary for the requested backend is a protocol failure even when its process
exit code is zero; duplicates, unrelated suffixes and another backend's result do not count. A zero
exit after either a nonzero case-failure count or a required-unavailable summary
is also a protocol failure. A later cleanup or trace failure retains its nonzero
exit after a clean summary. Signal termination keeps its own diagnostic. Missing-result diagnostics are retained
in both the batch summary and output log. Case and backend workers share one
bounded pool: unexpected failures stop new assignments, drain active peers, and
propagate the chronologically first rejection. An unwritable combined report is a concise
batch failure. `all.ts --json` writes the same serialized report text to stdout
and to `report.json`, including selection metadata and without human summary
decorations, while retaining the
result-based exit code. Failure reasons escape CR and LF so one case emits one
protocol line and cannot inject a counterfeit backend summary. Reports are written
to a private (`0600` on POSIX) temporary file in the same directory and
atomically renamed. A failed exclusive create leaves an existing colliding file
untouched; later failures remove only the temporary file created by this call.
A batch stdout failure returns a concise failure after the report is safely
published, including when the final summary cannot be written. Single-backend
stdout failures likewise stop later writes, finish fixture cleanup, flush real
streams, and record a failing `run_finished` exit code without an unhandled
`EPIPE`. Both commands return through `process.exitCode`, allowing buffered output to flush; all
selected backends stop their fixtures on success and failure. `all.ts --list`
prints the default backend set without creating a run directory;
`all.ts --list-backends` prints the same complete supported set as the single
backend command.

Cases skipped before startup because the runtime lacks capabilities now emit
`case_skipped` with every missing capability, just as session-capability skips
remain visible after startup. Session cleanup waits for every opened session.
Multiple disposal failures retain
every reason in an `AggregateError`; if the case also failed, its original error
is first in both that aggregate and the diagnostic text.

Once `run_started` is written, fixture cleanup is followed by `run_finished` with
the final exit code, pass/skip/fail counts, any primary reason, and every cleanup
error. Counts advance as each outcome completes, so a later runner or output
failure cannot reset completed cases to zero. A completion-write failure makes
the command fail rather than silently
leaving an unfinished trace.

A rejected session open records `session_open_failed` with the case ID and the
adapter's error. When the ACP process exits during startup, this preserves
its exit code or signal and bounded, redacted stderr tail. A standalone
server launched inside that process is visible only through what it reports.
Both effort cases propagate a transport failure even when stderr mentions
the requested level. After a Windows OpenCode behavior failure, CI runs
`pnpm run sea-trial session.effort-never-substituted` in a fresh process. Its
trace is under `independent-effort/`; the first job failure still counts.

When a resumed open rejects without naming resume, its original error is included
in the failed case's reason, both in the job output and `case_failed` trace entry.
The rejection still fails the same assertion.

Pi Durable uses `OAR_TEST=pi-durable-aimock`: a real native Harness with host
Models, memory or JSONL storage, and a scripted localhost provider. The
vendor tests cover durable controls, reopen, adoption and watcher overflow.

## Codex fixture preparation and cleanup

With an open trace, the Codex aimock fixture records `codex_home_warmup` before and
after its native warmup, with the private home path and, on return, elapsed
time and success or failure. Cold-start cases still skip warmup. These are
ordinary trace records; no diagnostic environment switch is required. A
warmup before its caller opens a trace is not retained.

After the fixture servers stop, cleanup waits for removal of its private
`CODEX_HOME` or a five-second timer. The same removal continues with its
existing retry settings. If it is still pending, `fixture_directory_cleanup` records (purpose `codex-home`)
the elapsed time and `residue: "unconfirmed"` in the trace and job log. An
eventual success or error is also recorded, retaining the home path even if
the next fixture has started. Fast successful removal stays quiet; a removal
error is logged without replacing a native test failure. An unreturned
removal has no final result, and neither a timeout nor a successful removal
proves that all native descendants exited. Pending filesystem work can still
outlive the test.

Codex vendor temporary directories use the same helper, including Codex
branches in shared cases. Their removal retries are standardized on the
helper's defaults: ten retries with a 300 ms linear retry delay. Other
backends' cleanup branches retain their previous behavior. The five-second
wait still counts toward the existing case deadline; cleanup errors are
recorded without replacing an earlier assertion failure.

When a Windows `codex-aimock` removal reaches `pending`, one independent
`fixture_directory_processes` observation queries process names, PIDs and
parent PIDs only. It has a ten-second deadline, a 512 KiB limit per output
stream and a 1,024-row limit with explicit truncation. It records the
directory identity, Node test-worker PID and timing, or a fixed failure/timeout
outcome, in the trace and job log. It never records command lines or query
stderr, never signals sampled processes and does not delay the cleanup
waiter. Only its own PowerShell observer is stopped at the deadline.
An observed process does not establish lock ownership; a missing process
does not establish an antivirus or indexing cause. A Windows-only test runs
the real observer and requires a successful capture containing its test
worker's PID. This diagnostic and its
dedicated tests join the [December 7 retention review](../experiments/acp-ci-failures/closeout.md#diagnostic-retention).

This bounds fixture housekeeping only. Session disposal, native assertions,
case deadlines and normal CI concurrency are unchanged. The
[Windows comparison](../experiments/windows-codex-ci/README.md) found a slow
removal, but did not establish its cause or a general fix for Windows delays.

## Explicit Pi RPC commands

The default `pi-rpc-aimock` backend uses OAR's bundled Pi. To run the same
behavior and vendor controls against another CLI, set `OAR_PI_RPC_COMMAND`
and optionally `OAR_PI_RPC_ARGS` (a JSON string array of literal prefix
arguments). For example, set the command to `node` and the args to the
selected Pi CLI entry file. Both `pnpm sea-trial` and
`pnpm vitest run sea-trial/vendor` use that selection. Tests specifically
about bundled hosts or a deliberately different command retain their own
selection. Daily inspection runs the latest explicit CLI as well as the
bundled backend and names both versions in its report.

On Linux and macOS the default `pi-rpc-aimock` vendor suite also runs the
[Ultra sign-in check](vendor/pi-rpc-ultra-login.vendor.test.ts) against the
workspace's official Pi CLI. This includes each new Pi version installed by
the scheduled candidate workflow. The test uses an empty profile and cancels
at the remote input prompt. It checks the private challenge, disclosure and
terms link without recording the URL. It cannot verify the post-login save
message, grant expiry or live inference. Explicit RPC overrides, including
the older minimum-version job, skip this workspace CLI test.

## Windows Pi RPC resource evidence

CI wraps the Windows Pi RPC behavior and vendor commands with
[`windows-resources.ps1`](windows-resources.ps1). It preserves native exit
codes and output while flushing memory and process identity samples to
`oar-trial-run/windows-resources/`. No command lines or environment values are
collected. Sampling failures are recorded separately; they do not mask test
failures. The vendor job also enables `OAR_PI_RPC_DIAGNOSTICS` in its isolated aimock
fixtures. `pi-rpc-progress.ts` persists case names and results from Vitest's
parent process. The vendor job uses [`windows-pi-vendor.ps1`](windows-pi-vendor.ps1)
and [`pi-rpc-vendor-groups.ts`](pi-rpc-vendor-groups.ts)
to partition every vendor file into four sequential steps: RPC-specific,
native Pi, MCP and remaining shared files. Each group sets
`OAR_PI_RPC_VENDOR_GROUP` so `vitest.config.ts` selects its files directly
without expanding file lists onto the Windows command line, and runs in a
separate Vitest process with the existing worker settings. An ordinary failed
group does not skip the rest. `-ListOnly` prints a group's files without
running it.
`windows-resources.ps1` retains the three-minute case ceiling and gives each
group a five-minute command ceiling, inside a six-minute CI step and the
existing 20-minute job. Existing shorter Vitest timeouts stay unchanged.
An external timeout returns 124 and attempts to stop only the launched test
process tree. Artifact upload still depends on the runner being available.

`pi-rpc-stderr.ts` observes the real Pi RPC launch in test workers without
changing its inputs or process implementation. It periodically saves the last
8 KiB of stderr with the active case name, applying the session's credential
redactor and inherited credential environment redaction. Native sessions keep
stderr private in production. These files and the combined Vitest output are
under `oar-trial-run/pi-rpc-diagnostics/<group>/`, included in the existing
`always()` artifact upload. Resource files use `vendor-<group>.jsonl`.
The jobs API retains each named step's status and timestamps even when the
log API returns 404. That locates the last group the runner reported, without
proving which test or infrastructure component failed.
The bundled-host subprocess is outside this test observer;
its reported errors remain in the combined test output.

The investigation and remaining uncertainties are recorded in
[Windows CI investigation](../experiments/windows-ci-2026-10-26.md).

## ACP jobs

`OAR_TEST=grok-aimock`, `kimi-aimock` and `opencode-aimock` select the
same native sessions and local model fixtures used by the daily probe.
Run `pnpm sea-trial`, then `pnpm vitest run sea-trial/vendor` with that
selection. CI installs exact versions on Linux, macOS and Windows and sets
`OAR_TEST_REQUIRE_AVAILABLE=1`; it does not silently skip an absent binary.
The CI jobs use two concurrent shared cases and two Vitest workers.
For each OpenCode behavior fixture, `beforeSuite` first opens and disposes
one independent native session against its fresh data directory. It waits for
both initialization and exit before concurrent cases begin; a failure stops
the suite with the original error and a preparation trace, without retrying.
The standalone ACP behavior probe uses the same preparation. Vendor fixtures
and native sharing evidence are unchanged. The separate
[`opencode-cold-start.ts`](../experiments/opencode-cold-start.ts) observation
keeps concurrent cold starts visible, including failed native starts, without
mixing them into prepared behavior results. Product deadlines, case deadlines
and concurrency remain unchanged.
Shared-suite output counts passing, skipped and failing cases separately
and names the capability behind each skip. These subjects intentionally do
not expose account usage or standalone model catalogs; Kimi also lacks steer.
Vendor tests for other backends are collected but skipped by `OAR_TEST`.

OpenCode CI uses v1: existing vendor assertions depend on its direct MCP
and prompt protocol. OpenCode v2 and Antigravity remain local probes; see
[platform evidence, timings and feasibility](../experiments/acp-ci-2026-10-29.md).

CodeBuddy uses `OAR_TEST=codebuddy-aimock` with the same public behavior suite,
its own fresh-HOME local-provider fixture, and native ACP vendor tests. It
runs in Linux/macOS pull-request CI; Windows support is not yet verified.
The backend exposes its native model catalog and serializes shared cases.
Title-generation requests receive a separate fixture, so they cannot consume
conversation replies or be counted as duplicated turns.

DSH uses `OAR_TEST=dsh-aimock`: the real CLI with a fresh HOME and DSH_HOME and a
loopback route, plus native vendor tests with a scripted provider for held streams,
provider errors and native tools. It runs in Linux, macOS and Windows pull-request CI,
pinned to 0.2.1-rc.5. See [its page](../docs/runtimes/dsh.md) for what has run where.

Factory droid uses `OAR_TEST=factory-aimock`: the real `droid exec` stream-jsonrpc
with a fresh HOME whose only model is a custom (BYOK) model served by aimock, so
whole turns run with no Factory login. droid also asks that model for a session
title on a session's first message. Native vendor tests pin steering, interrupt
drops, permissions, MCP, provider failures and model/effort refusals. It runs in
Linux and macOS pull-request CI, pinned to droid 1.12.1; Windows is not yet
verified. See [its page](../docs/runtimes/factory.md).

Mistral Vibe, a community runtime, uses `OAR_TEST=vibe-aimock`: the real
`vibe-acp` with a fresh HOME and VIBE_HOME whose `config.toml` names one
generic OpenAI-compatible provider served by aimock, so whole turns run with no
Mistral login. Native vendor tests pin the request content, model and effort
(an unlisted level is refused because the agent echoes any value), each model's
own levels, cancel, stdio and http MCP attachment, provider failure classes and
a resume. No CI job installs `vibe-acp`, so run it locally against an
installation; see [its page](../docs/runtimes/vibe.md).

`OAR_TEST=opencode-shared` runs the session behavior suite through the real
experimental OpenCode 2.2.5 adapter with a local provider; public production
admission remains closed. Each fresh session
gets a distinct temporary project; resume keeps the observed original cwd.
Fresh sessions must report shared placement, while directory reuse follows
the adapter's isolated fallback. The manual experiment workflow can run it on three platforms,
then `sea-trial/vendor/opencode-sharing.vendor.test.ts` checks shared and
isolated lifecycle controls. The fixture PATH excludes relative entries;
custom startup inputs retain their separately tested isolation policy.

`opencode-sharing-experiment.yml` manually runs these candidate controls and
the configured-plugin child environment comparison. They are outside default
`check`; the public isolated cleanup regression remains in ordinary CI.

`OAR_TEST=grok-shared` selects an **experimental** Grok 1.0.70 adapter with
all roots in one project directory. The public Grok runtime refuses sharing.
Manual `grok-sharing-experiment.yml` runs this suite, the shared/isolated
lifecycle control, and native MCP/hook cwd comparisons. Lifecycle asserts
models, HTTP MCP routing, child timing with no conflict/expiry diagnostics,
live terminal cleanup, reuse and final shutdown. Synthetic routing and public
refusal regressions remain in default CI; native experimental runs do not.
Artifacts are confined to `oar-trial-run/grok-sharing`.
