# Cursor

Cursor exposes an independent [skill catalog](#skill-discovery). The command,
MCP server and tool inventories return `unsupported`.
See the [query contract](../spec/inventory.md) and [native probe evidence](inventory.md).

Initial evidence baseline: **`@cursor/sdk` 1.0.35** (Cursor's official TypeScript
SDK, linux x64, model `gpt-5.4-nano`) on 2026-10-03 through
[`experiments/live-contract.ts cursor`](../../experiments/live-contract.ts):
12 of 12 run scenarios pass, `kill-runtime` is skipped (no process of its
own); scenario names appear in parentheses below. Statements marked "probed"
come from direct SDK probes the same day (models `composer-2.5` and
`gpt-5.4-mini`). The SDK ships compiled, with no public source, so behavior
beyond its types comes from those probes and its installed bundle, marked as
such. Versions are evidence baselines, not a support range; see the
[runtime index](README.md) for status conventions.

Current required SDK: **1.5.3**, the exact optional peer version. Both
`@botiverse/oar` and `@botiverse/oar-cli` declare `@cursor/sdk` as an
optional peer dependency (`Anysphere Inc.`, proprietary, subject to Cursor's
[Terms of Service](https://cursor.com/terms-of-service)), so users install
`@cursor/sdk@1.5.3` separately when using Cursor (`npm install @cursor/sdk@1.5.3`).
The pin matches CI and does not promise support for older SDKs. The SDK also
requires a Zod peer (`^3.25.0 || ^4.0.0`); this workspace resolves 4.4.3.

- **1.5.3:** the [frozen candidate jobs](https://github.com/botiverse/oar/actions/runs/46592680562)
  passed on Linux, macOS and Windows. On December 1, Linux x64 with
  `gpt-5.4-nano`, the [tool-denial probe](../../experiments/cursor-disallowed-tools.ts)
  executed shell, MCP echo and read in the unrestricted session. Both the
  restricted fresh session and its resume executed only read. The three
  prompts passed once each and consumed 108,854 reported tokens, including
  81,408 cached input tokens. The [November 30 report](../../experiments/runtime-version-checks/2026-11-30.md#changed-releases)
  covers offline login, user configuration and skill discovery on the same SDK.
  The most recent full live session suite ran on 1.4.1.
- **1.4.1:** on November 17, Linux x64
  with an existing login and `gpt-5.4-nano`, all 12 applicable live scenarios
  passed once (`kill-runtime` skipped), as did native shell/MCP denial on
  new and resumed sessions. Offline checks passed for login, user
  configuration and user/project skill discovery in git and non-git projects.
  The skill observer finds its private loader by unique content after the
  bundle filename changed. See the [acceptance evidence and limits](../../experiments/cursor-sdk-1.4.1/README.md).
- **1.4.0:** OAR's typed loader accepts it after adding its queued steer
  outcome. A native local run (Linux x64, `gpt-5.4-nano`, November 16)
  confirmed `complete_delivered` during a shell call and `revert_to_followup`
  after completion; queued acceptance and ignoring the optional cloud run are
  covered by stand-ins in both execution modes, and cloud follow-up execution
  is untested ([adaptation and evidence](../../experiments/cursor-sdk-1.4/README.md)).
  The [November 15 comparison](../../experiments/runtime-version-checks/2026-11-15.md#cursor-140)
  keeps the original type incompatibility and the passing local login and
  user-configuration controls. The full live battery has not been rerun on 1.4.0.
- **1.3.1** (2026-11-11; Linux x64, Node 24.19.0, `gpt-5.4-nano`, an existing
  login): a prior full live battery. All 12 applicable session scenarios
  pass on their first run, including tools, steering, queueing,
  cancellation, resume and child attribution (`kill-runtime` skipped); the
  native compaction probe passes (matching text across both stream views, a
  completed summary, and a cancelled summary with no terminal summary
  event). No live macOS/Windows coverage
  ([November 11 report](../../experiments/runtime-version-checks/2026-11-11.md#cursor-131)).

Since SDK 1.1.0, `inputTokens` includes cache reads and writes and OAR does
not add them again, so Cursor `input` can be smaller than in OAR releases
before that change; whether 1.0.40's native input field had different
semantics is not established ([usage](#observation-children-and-history)).
Earlier baselines:
[1.3.1 offline controls](../../experiments/runtime-version-checks/2026-11-04.md#cursor-131),
[1.2.0](../../experiments/runtime-version-checks/2026-10-28.md#cursor-120)
(with the [compaction adapter rerun](../../experiments/cursor-compaction.md#validation-and-retained-failure)),
[1.1.0](../../experiments/runtime-version-checks/2026-10-27.md#cursor-110),
[1.0.40](../../experiments/runtime-version-checks/2026-10-21.md#cursor-1040),
[1.0.38](../../experiments/runtime-version-checks/2026-10-17.md#cursor-1038),
[1.0.37](../../experiments/runtime-version-checks/2026-10-08.md).

## Native concepts and calling interfaces

The SDK runs Cursor's agent inside the calling process, locally or as a cloud
agent; OAR uses the local runtime, in the host process or in a Node child of
its own ([execution modes](#execution-modes)). A local **agent** (`agent-<uuid>`) is a
persistent conversation bound to a working directory and stored under
`~/.cursor/projects/<cwd>/` (`sdk-agent-store`, `agent-transcripts`). Each
`agent.send` starts a **run** (`run-<uuid>`), the agent loop until it ends:
`run.wait()` answers with its status (`finished`, `error`, `cancelled`), its
model and token usage; `run.steer(text)` adds input mid run; `run.cancel()`
stops it. Progress arrives through `send(…, { onDelta })` as updates, each a
record with a `type`; `run.stream()` offers a coarser message view of the
same run, including compaction statuses omitted from `onDelta` in SDK 1.2.0.
The native `Agent.summarize()` starts a manual summary run; OAR exposes it as
idle-only `compact()` when the opened agent supplies `summarize`. The pre-open
declaration stays unknown because the embedder supplies the SDK. An agent takes one run at a time: a second `send`
while one runs is refused (`already has active run`, probed).

The credential is `CURSOR_API_KEY`, or, without it, the key
`Cursor.auth.login()` mints and stores in `~/.cursor/sdk/auth.json`. It is
separate from the Cursor CLI's login and from the editor's. OAR drives that
login and reads its status ([login](#login)).

## High-level mapping to OAR

OAR exposes one ordered record stream per Session
([contract](../../packages/oar/src/contracts/session.ts)). Every update is
recorded verbatim as a frame's `native`; the cross-runtime `events` are what
OAR reads out of it. Control calls are request/response record pairs.

| Native concept or owner | Current OAR mapping |
| --- | --- |
| `@cursor/sdk` package | An optional peer dependency of both `@botiverse/oar` and `@botiverse/oar-cli` (`Anysphere Inc.`, proprietary, subject to Cursor's Terms of Service) that the user installs separately (`npm install @cursor/sdk@1.5.3`) and hands over through `createCursorRuntime` ([installation](#installation-and-account-usage)); the agent runs in the host process, or in a Node child per session ([execution modes](#execution-modes)). Cursor is not in `defaultRuntimes`; the `oar` CLI registers it when `@cursor/sdk` is installed and reports `unsupported` (`dependency_missing`) otherwise ([CLI registry](../../packages/cli/src/runtimes.ts)). |
| Local agent | `Session.id` is the `agentId`; `SessionOptions.resume` reopens it with `Agent.resume`. |
| Agent state after open | One `cursor/agent_opened` frame with the `model` (and `effort`) the SDK holds. |
| Run | A turn: a prompt is one `send`; `run.wait()`'s answer is the `cursor/run_result` frame carrying `turn_ended`. The SDK run id is `spanId` on results, `run.stream()` frames and `onDelta` frames; early callbacks retain their ingress time while waiting for `send` to return that id. |
| Updates | One frame per `onDelta` update, and one `cursor/stream/<type>` frame per `run.stream()` message ([compaction](#observation-children-and-history)); a subagent's updates arrive inside its `task` call and are attributed to it (`agentPath`, tier `attributed`). |
| Steer, queue, abort | `run.steer`; an adapter-held queue sent as the next run; `run.cancel`. |
| `Cursor.auth` | `login` is `Cursor.auth.login` (the URL relayed, the SDK polls), `logout` is `Cursor.auth.logout` (local only: the minted key is not revoked), `authStatus` is `Cursor.auth.status` ([login](#login), [logout](#logout)). |

Sources: [session](../../packages/oar/src/runtimes/cursor/session.ts),
[projection](../../packages/oar/src/runtimes/cursor/projection.ts),
[run observation](../../packages/oar/src/runtimes/cursor/run.ts),
[model selection](../../packages/oar/src/runtimes/cursor/model.ts),
[SDK surface](../../packages/oar/src/runtimes/cursor/sdk.ts).

## Execution modes

`createCursorRuntime` runs the SDK one of two ways. Both drive the same
adapter (session, projection, model selection, login), so everything else on
this page holds for both unless it says otherwise.

| | In process (default) | Subprocess |
| --- | --- | --- |
| Option | `{ sdk: () => import("@cursor/sdk") }` | `{ execution: "subprocess", sdkModule, envBase?, childProcess? }` |
| Where the SDK runs | The host process; one load shared by every session | A Node child per session, and a one-shot child per model listing, login, logout and status call |
| `Runtime.execution`, `Session.placement` | `in_process`, `in_process` | `process`, `isolated` (no shared placement) |
| Environment of the agent's tools | The host's whole `process.env` | The child's: `SessionOptions.env` over the host's environment, or over nothing ([child environment](#child-environment)) |
| `SessionOptions.env`, and `env` on `listModels`, `login`, `logout`, `authStatus` | Refused when nonempty | Taken |
| An SDK crash or leak | Is the host's | Ends that session's child only; recorded as `exited` |
| Dispose answered | `accepted` | `exited` with the child's exit code |
| Types checked at compile time | Yes, the host's `import()` is checked against `CursorSdk` | No: the host never loads the SDK |

`sdkModule` is a string the child passes to `import()`: a file URL, such as
`import.meta.resolve("@cursor/sdk")` written in the host's own code. The
host never imports the SDK in this mode. The `oar` CLI uses the subprocess
mode when `OAR_CURSOR_EXECUTION=subprocess` is set
([CLI registry](../../packages/cli/src/runtimes.ts)).

```ts
const cursor = createCursorRuntime({
  execution: "subprocess",
  sdkModule: import.meta.resolve("@cursor/sdk"),
  envBase: "clean",
});
```

**How the child runs.** By default the child is the host's own executable
(`process.execPath -e <script>`). A compiled single executable host (Node
SEA, Bun standalone) cannot run `-e`, because its executable starts the
application again: without `childProcess`, `installation()` refuses the host
and every subprocess call (session, model listing, login, logout, status)
rejects with that reason. Such a host can either use in-process mode or pass
`childProcess: { command, args? }` to spawn a hidden child entrypoint of its
own executable and call the exported `runCursorChild(spec)` helper from that
entrypoint. When `childProcess` is set, OAR spawns `command` with
`[...(args ?? []), spec]` over the same Node IPC channel (`serialization:
"advanced"`), leaves `ELECTRON_RUN_AS_NODE` untouched, and keeps platform,
Node version, and `sdkModule` resolution checks in `installation()`.
`runCursorChild(spec)` takes over the child process (hooks IPC, signals, and
exit, and calls `process.exit`), validates IPC and `spec` synchronously, and
loads `@cursor/sdk` only by dynamic `import(sdkModule)` from the spec so
bundlers cannot alias a bare `@cursor/sdk` specifier away (CJS-bundled SEA
hosts must keep native dynamic `import()` intact, e.g. esbuild
`--supported:dynamic-import=true`); never call it in the parent process. The child runs with stdin ignored, stdout drained,
stderr kept as an 8 KiB tail, and a Node IPC channel (`serialization:
"advanced"`). The default inline script is self-contained (Node built-ins
only), because a host that bundles OAR may have no separate file to point at;
it is about 9,000 characters, well within the Windows command line limit
(32767 characters). A host-side proxy implements
`CursorSdk` over the channel: every SDK call is a request with an id and a
reply; a run's `onDelta` updates and `run.stream()` messages arrive as
events; `wait`, `cancel`, `steer`, `summarize` and `close` are requests.
Only plain data crosses: values the SDK returns are copied through JSON in
the child, and errors cross as their name, message and scalar fields
(`code`, `status`, `operation`, `isRetryable`), which the adapter needs to
tell an `AuthenticationError` (401) or `agent_not_found` apart
([failure mapping](../../packages/oar/src/runtimes/cursor/failure.ts)).
A session's child also answers the model and run lookups its open makes
(`Cursor.models.list`, `Agent.listRuns`); an open that fails ends the
child. Sources: [child script](../../packages/oar/src/runtimes/cursor/subprocess/child-script.ts),
[child runner](../../packages/oar/src/runtimes/cursor/subprocess/child-runner.ts),
[channel](../../packages/oar/src/runtimes/cursor/subprocess/channel.ts),
[proxy](../../packages/oar/src/runtimes/cursor/subprocess/proxy.ts),
[spawn](../../packages/oar/src/shared/executable/node-script.ts).

**Crash maps to `exited`.** When a session's child exits without being
asked, its pending calls fail with the exit's reason, so a running turn ends
with `cursor/run_failed` (and `cursor/stream_failed` for its stream view),
held inputs are dropped, and then the session records `{ kind: "exited",
code, reason }` the way process runtimes do. The reason names the code or
signal and ends with up to 1000 characters of the child's stderr, with
token shapes and the session's credentials redacted. Later controls are
refused `runtime_exited`. An exit that comes after a dispose began answers
that dispose, keeping a crash's reason; when the exit was recorded before
the dispose began, the dispose is answered `accepted`, as process runtimes
answer it.

**Dispose.** Dispose cancels the run as in process, then closes the agent:
the child awaits the agent's `Symbol.asyncDispose` when it has one (SDK
1.3.1's `close()` only starts its async close work, such as releasing its
executor lease), and the host waits up to five seconds for that. Then the
host reads the process table and remembers the child's descendants (by
parent pid), asks the child to shut down over IPC, and the child exits on
its own, code 0 on POSIX. If it has not exited after `OAR_KILL_GRACE_MS`
(default 10 s), the host stops it as it stops a process runtime with its
tree (POSIX: SIGTERM to the child's process group, then SIGKILL to the
group and the remembered descendants after another grace period; Windows:
`taskkill /T /F`). The dispose request is answered with the `exited` the
host observed, or `accepted` when the child's exit was already recorded.

**The child's tools.** SDK 1.3.1 starts its shell tool `detached` on POSIX
(`detached: !win32` in its bundle, `dist/esm/305.js`), so each tool command
leads a process group of its own and a signal to the child's group does not
reach it. A background job such a command starts (`cmd &`, `nohup`) is
reparented (to PID 1 or a subreaper) once its shell exits, in the dead shell's group, so a
parent-pid walk does not find it either. What OAR ends, and where:

- **Descendants by parent pid**, on every exit of the child's own (a
  shutdown, or an uncaught exception): the child walks its descendants
  synchronously (Linux: `/proc/<pid>/stat`; macOS and other POSIX: `ps -A
  -o pid=,ppid=,lstart=`) and sends each SIGKILL, together with those it saw
  when its shutdown began that still run (same start time). Windows:
  `taskkill /pid <its own pid> /T /F`, as the very last thing, but not
  after a shutdown the host asked for: there the host ends the tree, and the
  child exits 0. An uncaught exception is written to stderr synchronously
  before that, so its text reaches the exit's reason. On a session's stop,
  the host also ends the descendants it remembered before the stop (it reads
  the process table first; on Windows a process-table query), once the
  child exited, after checking each one's start time.
- **The child's process group**: on any exit the host sends it SIGKILL
  (POSIX).
- **Everything that kept the environment marker** (Linux only): the child
  is started with `OAR_CURSOR_CHILD_<id>=1`, a fresh random id per child,
  which every process it starts inherits unless it clears its environment
  ([environment marker](../../packages/oar/src/shared/executable/environment-marker.ts),
  the approach of Jenkins' ProcessTreeKiller). The child as it exits, and
  the host after a session's child exited for any reason (a SIGKILL or the
  OOM killer included) and from its own `exit` hook, read
  `/proc/<pid>/environ` of every process of the same user and SIGKILL those
  holding that exact entry; unreadable entries are skipped. Each scan is
  repeated until a pass finds nothing, at most five passes, for a process
  forked between a pass's read and its kill. The host's scan after an exit
  reads `/proc` asynchronously, and runs only for session children (model
  listing, login, logout and status children run no tools; they scan for
  themselves as they exit). This reaches background jobs and tools in groups
  of their own wherever they were reparented.

Not covered: on any platform, a process that cleared the marker from its
environment (or was started with an environment of its own without it) and
left the child's tree and group; on macOS and Windows, which have no marker
scan, a process reparented away from the child before the walk (a finished
command's background job), and, when the child is killed outright, every
tool that leads a group of its own. On Windows the tree of a child killed outright is not
walked. Tested on Linux with a fake SDK module whose tool is spawned
`detached` like the SDK's, one in the child's group, and a detached shell
that backgrounds `sleep 300` and exits: dispose ends all three, an uncaught
exception in the child ends the detached tool, a SIGKILLed child's
in-group tool and background job end, and a background job started without
the marker outlives dispose (the negative control); the kill tests also
run with `envBase: "clean"`
([lifecycle tests](../../tests/cursor/cursor-subprocess-lifecycle.test.ts),
[background tests](../../tests/cursor/cursor-subprocess-background.test.ts)).

**Host death.** The child must not outlive the host, SIGKILL included. When
its IPC channel disconnects (the host ended, or died without running any
exit hook), or when its parent is gone (checked every second, by an unref'd timer,
for a child whose event loop was too busy to see the disconnect or whose
`disconnect` listeners were removed: first by checking the OS kernel IPC pipe
handle via `process.connected`, which drops as soon as the original host exits
even if Windows reassigns its numeric PID to a replacement process, then on
POSIX by parent pid change after reparenting, and on Windows by `ESRCH` when
no IPC channel was present), the child shuts down as above: it closes its open
agents, waiting for them for up to half of `OAR_KILL_GRACE_MS`, exits, ends its
descendants from its exit hook, and also SIGKILLs its own process group (POSIX),
since no host is left to. A host that calls `process.exit` ends it and its
descendants through OAR's exit hook (`trackOwnedProcess`). Tested on Linux:
a host SIGKILLed with a session open whose run started a tool, detached or
in the child's group, leaves neither the child nor the tool running, and
the fake agent's close work ran first
([test](../../tests/cursor/cursor-subprocess-host-death.test.ts)), and a
finished command's background job is gone too (Linux, through the marker).
A child whose disconnect listeners were removed still ends, through the
1-second timer checking the disconnected IPC pipe handle and parent pid (the
same test, and the controlled PID-reuse test in
[cursor-parent-lifetime.test.ts](../../tests/cursor/cursor-parent-lifetime.test.ts)).
A child blocked in synchronous code runs neither check and outlives its host
with its tools. A host run by systemd
with `KillMode=control-group` (the default) has a backstop outside OAR:
stopping the service ends every process left in its cgroup, reparented ones
included; that was not tested here.

**Windows (not run).** The child is spawned detached on Windows too. Node
otherwise puts a child in a job object that ends it together with a dying
host, before it can end its own tree, and a grandchild that code outside
Node starts may be outside that job, as the login watchdog found. The cost:
a detached Windows process has no console, so a console program the SDK
starts without `windowsHide` may open a visible window of its own
([process-signals.ts](../../packages/oar/src/shared/executable/process-signals.ts)
is why other OAR children are not detached on Windows). Node exposes no way
to get a new process group without `DETACHED_PROCESS`
(`CREATE_NEW_PROCESS_GROUP` alone), so OAR takes the tradeoff. The child
runs `taskkill` by absolute path from the host's `SystemRoot`, since a
`clean` environment may have no `PATH`. It runs it on itself only when no
host asked it to stop (its host is gone, or an uncaught exception), so a
normal dispose records the child's own exit code 0; the first CI run on
windows-latest recorded 1 when the child also killed itself after a normal
shutdown, which is what changed. A process killed outright on Windows
(TerminateProcess, what `process.kill(pid, "SIGKILL")` does there) is
recorded as exit code 1, not a signal. Windows is checked only by CI; none
of it was run locally.

**Electron.** In an Electron host `process.execPath` is Electron, which runs
`-e` as Node only with `ELECTRON_RUN_AS_NODE=1`. The child is started with
it, and puts back the environment's own value (or removes it) before it
imports the SDK, so tool shells see what the host's environment says. On
Windows the environment's own value is read under any letter case, as Node
selects it. The restore is tested under Node (a value the environment sets is seen by the
agent's shell; an unset one is absent); no Electron host was run.

**What it does not isolate.** The child is the same user on the same
machine: it reads and writes the same `~/.cursor` (unless `HOME` differs),
the same working directory, and the same network. OAR reads no per-turn
process tree in the child, so `endTurnProcessesOnAbort` stays refused; only
dispose ends the tree. `launchArgs` stays refused: there is no Cursor
command line, only OAR's Node child.

### Child environment

The child's environment is computed once per child, from
`SessionOptions.env` (a session) or the call's `env` option (model listing,
login, logout, status), with `sessionEnvironment`'s rules: a string sets, a
`null` removes. What it starts from is `envBase`:

- `inherit` (default): the host's whole `process.env`. A host variable the
  host does not set to `null` reaches the agent's tools.
- `clean`: nothing. The child gets exactly the string entries of `env`
  (a `null` entry just means absent), plus only what OAR adds to run the
  SDK, listed below. Nothing else comes from the host on Linux and macOS:
  no `PATH`, `HOME` or `SystemRoot`. The host supplies those in `env`.
  Windows adds some, see below.

In both bases `CURSOR_API_KEY` is taken out of the child's environment (in
every letter case on Windows) and handed to the SDK as `apiKey`: on
`Agent.create` and `Agent.resume` (`AgentOptions.apiKey`) and on
`Cursor.models.list` (`CursorRequestOptions.apiKey`); a local
`Agent.listRuns` reads the local store and takes none. So the agent's tool
shells do not inherit the key, and the child's `/proc/<pid>/environ`, which
a tool of the same user could read, does not hold it. The key reaches the
child over the IPC channel, from the host, which has it in the session's
options anyway. What SDK 1.3.1's bundle does with it (read 2026-11-11): its
only read of the variable is the key resolver in
`./src/agent/auth/stored-credentials.ts` (`dist/esm/index.js`), which
returns an explicit `apiKey` when given, else `process.env.CURSOR_API_KEY`,
else the stored login. `Agent.create` and `Agent.resume` resolve the key
once into the agent's options, and a local run passes `this.options.apiKey`
to its run (`J.run(t, { apiKey: this.options.apiKey ?? "", ... })`), as do
its telemetry and PR-attribution calls. The bundle starts no other Node
process (its `fork()` calls are async-iterator forks in `dist/esm/305.js`),
and its shell tool runs `$SHELL -lc <command>` (`/bin/sh` without `SHELL`;
PowerShell on Windows) with `{ ...process.env, ...env }` (`305.js`). Run
against Cursor's service with a made-up key given only this way (no
variable anywhere): `Agent.create` was refused `AuthenticationError` 401
and the model listing `unauthenticated`, so the SDK checked the key it was
handed. A run was not made (no real key here). Tested with the fake SDK:
the agent's shell does not see the key and the fake SDK received it, under
`inherit` and `clean`
([test](../../tests/cursor/cursor-subprocess-api-key.test.ts)). In process
none of this applies: the SDK reads the host's own variable.

What OAR adds, in both bases:

- `ELECTRON_RUN_AS_NODE=1`, only for the default `process.execPath -e` child
  launch; the child removes it from its `process.env` (or puts back the value
  `env` gave it) before it imports the SDK. When `childProcess` is set, OAR
  does not inject `ELECTRON_RUN_AS_NODE` and `runCursorChild` leaves it
  untouched.
- `OAR_CURSOR_CHILD_<id>=1`, the environment marker, with a fresh random
  id per child: tool shells see it, also under `clean`. It is not a secret;
  OAR uses it to find what the child started ([the child's
  tools](#execution-modes)).
- `CURSOR_TREE_SITTER_VENDOR_DIR` and `CURSOR_RIPGREP_PATH`, set by the child
  before it imports the SDK to the native companion paths resolved from
  `sdkModule` (the package `@cursor/sdk-<platform>-<arch>`, the way
  [`cursorNativeEnvironment()`](#tools-permissions-and-environment) resolves
  them), unless the environment already sets them, and only when that
  package resolves.

What Windows adds under `clean` (observed on windows-latest in CI run
43075264385, a tool shell listing its variables): Node's spawn there
(libuv, `src/win/process.c`, `required_vars`) copies `HOMEDRIVE`,
`HOMEPATH`, `LOGONSERVER`, `PATH`, `SYSTEMDRIVE`, `SYSTEMROOT`, `TEMP`,
`USERDOMAIN`, `USERNAME`, `USERPROFILE` and `WINDIR` into a child's
environment from the spawning process's own when the child's lacks them, so
the host's values of these reach the cursor child, and the child's reach its
tools. Node has no option to turn this off, so OAR cannot avoid it. A
`cmd.exe` shell adds `COMSPEC`, `PATHEXT` and `PROMPT` of its own (the same
CI listing; which of the two added which is read from libuv's list, not
traced).

What macOS adds under `clean` (observed on macos-latest in CI run
43082123497): `__CF_USER_TEXT_ENCODING`, which macOS sets in a process's
environment itself (a text encoding and user id, like `0x1F5:0x0:0x0`, not
a secret); OAR does not pass it.

Under `clean`, what the host must pass, as far as verified: on Linux arm64
with Node 24.18.1 and SDK 1.3.1, a session opened (`Agent.create`) and was
disposed with `env: { HOME }` alone, with `{ HOME, PATH }`, and with `HOME`,
`PATH`, `TMPDIR`, `LANG`, `LC_ALL`, `USER`, `LOGNAME` and `SHELL`
([measurement](../../experiments/cursor-subprocess/results.md)). Without
`HOME`, Node's `os.homedir()` falls back to the user's passwd entry, and the
SDK wrote its agent store under that real home, so pass `HOME` (and
`USERPROFILE` on Windows) for the home the agent should use. A run was not
measured under `clean` (no key here). From the bundle (not run): the shell
tool starts `$SHELL -lc`, `/bin/sh -lc` without `SHELL`, a login shell
whose profile scripts may rebuild `PATH`; ripgrep is found through
`CURSOR_RIPGREP_PATH`, which OAR sets; stdio MCP servers and the commands
the agent runs need `PATH`. On Windows Node and its children generally need
`SystemRoot` and `TEMP`, which libuv fills in from the host anyway (above);
nothing else was verified there.

Redaction: a session's `env` values whose names end in a credential word
(`CURSOR_API_KEY` among them) are session credentials, redacted from
records, errors and control answers like every runtime's
([session credentials](../../packages/oar/src/shared/credential-redactor.ts)).
A per-session key is just `CURSOR_API_KEY` in `SessionOptions.env`. The
one-shot calls (model listing, login, logout, status) apply the same rules
to their own `env`: their answers and errors, an error's `cause` and a
child's stderr tail included, also for a key that does not look like a
token ([test](../../tests/cursor/cursor-subprocess-redaction.test.ts)).

**Credentials never cross IPC.** `Cursor.auth.login` runs in the login's
one-shot child with a store of the child's own. When the SDK saves its
minted key, that store asks the host whether it may (`save`); the host's
login decides exactly as in process ([login](#login): a save that began
stands, a save after OAR ended the login is refused), and on yes the child
saves to its own `FileCredentialStore` (`commit`) and is told the outcome.
The login's reply carries no value, so the key the SDK resolves with stays in
the child; the host sees only the URL, the save request and the outcome.
Tested by recording every IPC message in both directions during a login
over a fake SDK and finding no key ([test](../../tests/login/cursor-subprocess-login.test.ts)).
The `CURSOR_API_KEY` checks of `login` and `authStatus` read the call's
child environment, not the host's.

**Memory.** On Linux arm64 with the real SDK 1.3.1, opening one session
grew the host by 174 to 215 MB RSS (four runs) and 48 MB V8 heap in process, and by
at most 1 MB RSS in subprocess mode, whose child used about 120 MB RSS
([measurement](../../experiments/cursor-subprocess/results.md)).

## Capability details

### Session creation and resume

**Mapped:** a new session is `Agent.create({ model, local: { cwd,
sandboxOptions: { enabled: false } } })`. A local agent must have a model, so
without `SessionOptions.model` OAR opens `default`, the catalog's Auto entry.
The SDK checks the model id against `Cursor.models.list()` and resolves an
alias to its catalog id (`composer` opens as `composer-2.5`); an unknown id
rejects the open with the SDK's `Cannot use this model: <id>. Available
models: …` (`bad-model`). Opening writes one `cursor/agent_opened` frame with
the SDK's `agentId` and model selection, read as `model` (and `effort`)
events.

**Resume (mapped):** `Agent.resume(agentId, …)` with the same `cwd`; an
agent is found only under the directory it was created in (`AgentNotFoundError`
otherwise, probed; [resume in another directory](resume-cwd.md)). The SDK replays no history when it attaches. See the [record-stream spec](../spec/record-stream.md#placement-and-release) for the new stream. A resumed agent does
not restore its own model (a `send` without one is refused, probed), so
without `SessionOptions.model` OAR reopens with the model of the agent's
latest run (`Agent.listRuns`), or `default` when it has none. The next prompt
recalls what was taught before disposal (`resume`).

Across an SDK upgrade (2026-10-28): an agent created and run on 1.0.40
resumed in a separate 1.1.0 process without a model, keeping its id,
original run and `gpt-5.4-nano` selection, and the second turn recalled a
random marker absent from its prompt [env]. The two bundles have identical
agent/run and checkpoint SQL schemas, and the checkpoint database sets
`user_version = 1` in both; the agent index does not explicitly set that
pragma [src]. 1.2.0 has the same schema statements. The live test was 1.0.40
to 1.1.0 only and is not a rollback guarantee
([probe and evidence](../../experiments/runtime-version-checks/2026-10-28.md#sdk-1040-to-110-resume)).

An SDK `agent_not_found` error from either the run lookup or `Agent.resume`
becomes `SessionNotFoundError`, retaining the requested `sessionId` and a
JSON-safe `cause: { method, native }` with the SDK's name, message, code,
operation and retryability. This means "not found by the SDK with this
configuration". The 1.0.37 probe used no `CURSOR_API_KEY` and did not test a
real id; it does not establish global absence
([missing targets](../spec/runtime-matrix.md#missing-resume-targets)).

The agent's store holds its last run as active until the agent object that
started that run ends it. After a process that died mid run, or a session
closed before its first prompt, every `send` on the resumed agent is refused
`already has active run` (probed). The first send after a resume therefore
passes the SDK's `local.force`, which takes the agent over; with it the
same agent answered normally (probed). Arbitrating one agent between two
live processes is the host's, as for every runtime.

```ts
const resumed = await cursor.session(installation, {
  cwd, // The directory the agent was created in.
  resume: previousSessionId, // agent-<uuid>
});
```

Sessions of the earlier cursor-agent adapter (bare UUIDs) are not SDK agents
and cannot be resumed. `SessionOptions.name` is declared refused: there is
no verified session name setting
([session name](../spec/runtime-matrix.md#session-name)).

### Interrupted input

`run.steer()` stays pending on the SDK's internal `confirm_steering`
acknowledgement (SDK 1.0.36 audit); `revert_to_followup`, including the SDK's
cleanup of undelivered steering when the run ends, is a refusal
([steer](#prompt-steering-queueing-and-abort)). OAR races a pending steer
against the recorded run end, so cancellation cannot leave an unanswered
control. No accepted unread steering was established, so there is no
`input_dropped` rule. The audit read the installed `run.d.ts` and
`dist/esm/867.js` and ran the adapter tests, without an account or the
streaming backend; backend delivery in this abort race is unverified
([audit](../../experiments/input-interruption-2026-10-08.md)).

### Prompt, steering, queueing, and abort

**Prompt (mapped):** `prompt()` is one `agent.send`, answered `accepted`
(with the `runId` as `native`) once the SDK returns the run, `rejected busy`
during a turn (`busy-and-late-control`), and `runtime_refused` with the SDK's
message when `send` throws, or after 60 seconds without a run (a cold start
took about four seconds). A run the SDK returns after that, or after a
dispose, is cancelled, and its end is still recorded. `InputOptions.images`
go as the SDK's image content (`{ data, mimeType }`); asked for the color of
a plain red PNG, the model answered `Red` (probed).

For an image-only prompt or queued input, OAR passes
`{ text: "", images: [...] }` to `agent.send`. This SDK call shape is covered
by the [stand-in test](../../tests/cursor/cursor-session.test.ts).
How the Cursor backend processes the empty text has **not been verified**;
there is no reusable local agent backend for that probe. An image-only
steer remains unsupported because `run.steer` takes text only.

**Steer (mapped):** `steer()` is `run.steer(text)`, which settles once the
agent has taken the text (`complete_delivered`, the `accepted` answer's
`native.ack`) or handed it back (`revert_to_followup`, `rejected
runtime_refused`, the caller keeps the input). A steer the run ends without
taking is rejected the same way. The delivered text is echoed as a
`user-message-appended` update, read as a `user_message` event with evidence
`conversation` and no input id: the echo carries only the text. With a
foreground shell command running, a steer moves that command to the
background (its call ends at once with empty output) and the model polls it
afterwards (probed); the steered text landed in the same turn (`steer`).
`run.steer` takes text only, so a steer with images is rejected
`unsupported`. A run whose SDK object has no `run.steer` refuses the steer
`runtime_refused`: the session still has `steer`, the run declined.
`Session.deliver` does not fall back to the queue on a handed back steer;
`steerOrQueue` does.

SDK 1.4.0 also permits `{ outcome: "queued", run? }`: Cursor owns that
follow-up, so OAR answers `accepted` with `native: { ack: "queued" }`.
This does not mean delivery in the current turn, and callers must not resend
it. OAR neither follows the optional cloud run nor records its subsequent
progress or completion. The subprocess bridge forwards only the queued
acknowledgment, without reading or serializing that run. No cloud-run
lifecycle or cancellation guarantee is inferred from this acceptance.

**Queue (mapped):** `queue()` accepts into an adapter-held FIFO with
`queued: "adapter"` (`capabilities.queue.durable: false`). When the active
run ends, dispatch records a new prompt whose `carries` names the original
input id, or the queue request id if none was supplied. Its response belongs
to that new request; the queue request is answered once and views show one
logical input. The held reservation keeps status running and prevents a
synchronous terminal observer's prompt from overtaking the queue.
`withdraw(inputId)` takes an input out before dispatch (`accepted`) and
answers `not_queued` after dispatch has begun.

An SDK `send` refusal is recorded on `cursor/send_rejected` with
`input_dropped`, associated with the dispatch request. This returns ownership
to the host before the queue proceeds to the next item. A slow queued send
has no fabricated 60-second refusal: its dispatch request stays unanswered,
status stays running, and OAR neither retries nor cancels it automatically.
A late run is adopted normally. Explicit `abort` can cancel it when it
arrives, and `dispose` releases the session. The ordinary `prompt()` deadline
and late-run cancellation described above are unchanged and do not apply to
queued dispatch.

The [queue regressions](../../tests/cursor/cursor-held-queues.test.ts) use a
controlled SDK, including sends delayed past 60 seconds, immediate run ends,
refusal, abort and disposal. The
[shared queue tests](../../tests/adapter-held-queues.test.ts) cover records,
withdrawal observers and replay; these synthetic cases make no claim about
Cursor backend timing or delivery.

**Abort (mapped):** `abort()` is `run.cancel()`, bounded at 10 seconds; the run
answers `cancelled` within about two seconds, recorded as `turn_ended: aborted`
(`abort`). An abort that arrives before the SDK has returned the run is held and
delivered as soon as it exists. In subprocess mode, a 10-second fallback stops
the child if the run stays open, even when `run.cancel()` already resolved.
If that exit interrupts `run.wait()`, OAR records `cursor/run_failed` and
then `exited` with the child's reason. Later controls report `runtime_exited`.
The exit answers a concurrent dispose. A later dispose receives `accepted`.
A run that ends before the deadline clears the fallback and leaves the child
available for the next turn. In-process mode has no
subprocess fallback, so a hung `run.cancel()` reports `accepted` after 10
seconds with the run possibly still going until the native cancel lands.

**Outcomes:** `run.wait()`'s `finished` is completed, `cancelled` aborted,
and `error` failed with the SDK's `error.message` classified from its words,
the last resort, as the run error carries no code (a missing credential fails
the first run with `[unknown] Invalid User API Key`, read as `auth`; probed).
A made-up `CURSOR_API_KEY` fails the open instead: `Agent.create` checks the
key with Cursor's service and rejects with `AuthenticationError` (401), which
`session()` rejects as a `RuntimeFailureError` (`auth`, `rejected`;
[failures](#failures)). A `run.wait()` that
throws instead records `cursor/run_failed` with the message, which ends the
turn.

**Dispose (mapped):** `dispose()` gives up a `send` still on its way,
cancels a running run, waits up to five seconds for its `cancelled` answer,
closes the agent, and answers the dispose request `accepted`: an in-process
runtime has no exit to observe (`dispose-mid-turn`). In subprocess mode it
then stops the session's child and answers with its `exited`
([execution modes](#execution-modes)). The agent's stored conversation is
kept.

**Backgrounded shells (native):** a shell call moves to the background on
a steer or on the call's own `timeout`, and the SDK arms a 24 hour hard
timeout for it. SDK 1.0.38 hands the backgrounded shell an `onCleanup` that
clears the timer when the command completes or is aborted (`748.js`). Live
on 1.0.38 ([2026-10-17](../../experiments/runtime-version-checks/2026-10-17.md#cursor-1038),
model `gpt-5.4-nano`), in the tool-timeout case, the steer case, and with
`agent.close()` while a backgrounded `sleep 121` was still running, each
process exited about one second after `agent.close()`, which aborted the
backgrounded command, and no `sleep` was left. `oar run` still exits
explicitly after disposal.

SDK 1.0.35 to 1.0.37 never clear or unref that timer, neither at the
command's end nor on `agent.close()` (the shell executor's `hardTimeout`, in
their bundled `689.js`, `867.js` and `464.js`), so after such a turn a host on
them does not exit on its own, even with every session disposed (probed on
1.0.35, 2026-10-04: one 86400000 ms timer, `oar run` still running 150 seconds
after `[turn completed]`; [reported upstream](https://forum.cursor.com/t/cursor-sdk-1-0-35-and-1-0-36-a-backgrounded-shell-call-keeps-the-node-process-alive-for-24-hours/173928),
reproduced by Cursor as unintended).

### Observation, children, and history

**Mapped:** every update is one frame (`type` is the update's `type`).
`text-delta` is a `text_delta`, `thinking-delta` a `reasoning` text, and
`turn-ended` a `usage` event: OAR accumulates `inputTokens` as input, with
`cacheReadTokens` and `cacheWriteTokens` also accumulated as its separate
parts. SDK 1.1.0 and 1.2.0's `toTokenUsage` and `sumTokenUsage` calculate
`totalTokens = inputTokens + outputTokens`; neither adds cache parts again
[src]. Real 1.1.0 and 1.2.0 samples on October 27 and 28 include nonzero
cache reads and match that total; all cache writes were zero, so nonzero
write inclusion remains unverified against a real provider. Recorded
[1.1.0](../../tests/fixtures/cursor-usage-1.1.0.json) and
[1.2.0](../../tests/fixtures/cursor-usage-1.2.0.json) fixtures pin these samples;
a separate synthetic test covers nonzero writes. Required numeric
cache fields preserve explicit zero
([spec](../spec/attribution.md#cache-reads-and-writes)). Optional
`reasoningTokens` accumulates as `reasoning`, already included in output;
an absent native field stays absent. Nonzero reasoning was observed on
October 27. It is the run's usage, recorded on the root; no
update reports a child's own tokens, and whether the run's figure includes a
child's is unverified. `token-delta`, `thinking-completed`,
`partial-tool-call` (a call's arguments while they stream),
`tool-requests-listed`, `step-started`, `step-completed` and
`shell-output-delta` are recorded with no events.

**Current context (SDK 1.4.1):** `model-call-completed.usage.inputTokens` is
one model call's full prompt, with cache reads and writes already included.
OAR projects it directly into `usage.context.tokens`; successive calls replace
that reading rather than adding to it. `contextWindow` and `percent` remain
null because this update supplies neither. Spend still comes only from
`turn-ended` totals, so the per-call frame does not charge the same work again.
Missing or malformed input counts add no reading; a native zero is preserved.
The SDK filters this update out of nested task updates, so it supplies no
child context count. See [source and retained native samples](../../experiments/cursor-context-1.4.1/README.md).

`contextUsage()` is the latest observed model-input count, not a count of local
messages added since that call. It begins null on each open, including resume.
A completed compaction makes the count unknown until a later observed
`model-call-completed` supplies it. No current occupancy is derived from
`run.wait()`, `run.usage`, `run.stream()` usage messages or `agent.getUsage()`;
those are turn or accumulated usage.

**Compaction (SDK 1.2.0):** OAR concurrently drains `run.stream()` for the
summary statuses `onDelta` omits, retaining each message verbatim as a
`cursor/stream/<type>` frame. A summary's `running` status becomes
`compaction_started`, `completed` becomes `compaction_ended: completed`, and
`error` becomes `compaction_ended: failed`; unknown summary statuses stay
raw. Completed summaries also invalidate the previous context count. Other
stream messages add no events, so text, tools and spend are
counted once, through `onDelta`. No trigger or failure reason is reported.
`fallback: true` on a `completed` summary message stays native and means a
trimmed transcript was saved instead of a model-written summary [src]; its
`status` is still `"completed"`, so it counts as completed compaction.
Cancellation can end the run with only
a summary start observed; OAR adds no compaction end in that case.

**Manual `compact()`** is present on the opened session when its agent exposes
`summarize()` and is admitted between turns. OAR binds the accepted response to the
run id the SDK returns before observing messages: native `run_id` becomes
`spanId`, `sessionId` stays the root agent id, children keep their task-call
`agentPath`, and a different native `agent_id` cannot supply root summary
evidence. Queued input drains only after both a root terminal summary and
that run's result. A completed summary wins over a late run cancellation;
native cancellation with no terminal summary returns aborted from the run
result, with no invented summary event. A known run end without a terminal
summary is unconfirmed but releases the gate; lost observation without a run
end keeps it reserved. Caller timeout or signal only stops waiting. The SDK
refuses an empty new agent. SDK 1.2.0 `summarize()` takes no options and
passes empty send options, so `local.force` cannot take over a restored
active run: OAR returns the native refusal and does not expire that run (an
isolated [storage probe](../../experiments/cursor-summarize-force-offline.ts)
confirms the refusal with and without an ignored force argument, with no
executor or network call). See the
[SDK 1.2.0 native sample and account-free regressions](../../experiments/manual-compaction-followup-2026-11-02.md#cursor-account-scope-and-usage).

Each view preserves its own internal order; the merged frames keep OAR's
reception order, with no global native order guaranteed between the views.
After `run.wait()` settles, OAR allows the iterator up to two seconds to
drain before recording the run result and sending queued input: an adapter
budget for the local buffer tail, below the five-second disposal wait, not
an SDK guarantee (the first native probe measured tail gaps of 0, 1 and 0 ms
at millisecond resolution). An unclosed iterator then produces
`cursor/stream_unclosed` with `timeoutMs: 2000` and no events; OAR stops
consuming it, requests its `return()` without waiting and ignores any
pending read's late value or error. An iterator error is retained as
`cursor/stream_failed`, with the same bounded, first-line token redaction as
Cursor authentication diagnostics, without replacing the native run outcome.
Disposal keeps its five-second wait for run settlement; late runs are still
cancelled and observed with the same tail bound. The
[probe and evidence boundaries](../../experiments/cursor-compaction.md) cover
native success and cancellation, source-only error and fallback evidence,
and the adapter regressions ([tests](../../tests/cursor/cursor-compaction.test.ts)).
The live probe triggered compaction only through the native manual
`Agent.summarize()`; automatic context-threshold compaction was not forced.

`shell-output-delta` is separate from model tool calls. In SDK 1.0.37,
its `{event: {case: "stdout" | "stderr", value: {data}}}` carries no
`callId`: the SDK emits it for `shellCommandAction`, a standalone shell
operation. OAR cannot attribute it to a model's active shell tool, even if
only one is running, so it never becomes `tool_call_progress`. A real
1.0.37 shell-tool probe emitted a matching `tool-call-started` and
`tool-call-completed` with the final output, and no `shell-output-delta`
([source inspection and probe](../../experiments/tool-output-2026-10-09.md)).

**Tool frames:** `tool-call-started {callId, toolCall: {type, args}}` is
`tool_call_started` with the tool's `type` as its name (`shell`, `read`,
`edit`, `grep`, `glob`, `ls`, `task`, `mcp`, …) and the JSON args as `input`.
`tool-call-completed` carries `toolCall.result`: `{status: "success",
value}` is `result: "ok"`, `{status: "error", error}` is `"failed"`. A shell
call's content is its stdout and stderr (one empty text part when it printed
nothing) and its `exitCode` the shell's, `null` when `signal` names one (a
failing command is still a successful tool call: `ls` of a missing path ends
`ok` with exit code 2, probed); a read is the file text, an edit or write its
diff, an error its message, and any other result one `other` part. No shell
output streams while a command runs. With the model reading and editing in one step,
one read call started and never completed (probed); after a steer moved a
command to the background, the model's poll of it produced no tool updates.

**Children (mapped, `attributed`):** a subagent is the parent's `task` tool
call. Its own updates (thinking, text, its tool calls) arrive as
`tool-call-delta {callId, taskUpdate}`, keyed by the task's call id; OAR
reads `taskUpdate` as the child's update and records the frame with
`agentPath: [callId]` (`subagent`: one child path, 30 child frames). The
SDK's schema allows no `tool-call-delta` inside a `taskUpdate`, so a child's
own children are not visible. The `task` call's own result holds the child's
conversation steps. No child session or graph edge exists.

**History:** the retained stream backs `rawEvents(observer, cursor)` for the
life of the session (`cursor`); OAR enumerates no native history.

### Service tiers

`SessionOptions.serviceTier` accepts `"fast"` and `"default"` (explicit opt-out)
at open and resume, validated against the live `Cursor.models.list()` catalog:

- **Discovery (`listModels`):** models whose `parameters` include `id === "fast"`
  with value `"true"` expose `serviceTiers: ["fast"]`. When the catalog's
  `isDefault: true` variant carries `{ id: "fast", value: "true" }` (for example
  `composer-2`, `composer-2.5`, `grok-4.7`, `gpt-5.3-codex` on SDK 1.4.1),
  `listModels` also exposes `defaultServiceTier: "fast"`.
- **Control:** `"fast"` requires the resolved model (including aliases) to offer
  `fast: "true"` and sends `{ id: "fast", value: "true" }` in
  `ModelSelection.params`; `"default"` requires the model to be listed and sends
  `{ id: "fast", value: "false" }` when the model exposes `fast: "false"` (or
  accepts cleanly without injecting `fast` when the model has no `fast`
  parameter). Other default or resumed parameters (`thinking`, `context`,
  reasoning) are preserved. Omitting `serviceTier` preserves the SDK's catalog
  default on new sessions and `latestRunModel` parameters on resume. Any other
  tier value rejects before open.
- **Readback boundary:** `@cursor/sdk@1.4.1` forwards `ModelSelection.params`
  into `AgentRunRequest.requested_model.parameters` and records caller params in
  `agent.model` / `run.wait().model` / `runs.model_params_json`, but exposes no
  independent server-side applied-tier readback (`InteractionUpdate` carries no
  tier field). OAR therefore emits **no** `service_tier` events on Cursor
  (`Session.serviceTier()` and `SessionView.serviceTier` stay `null`;
  `cursor/agent_opened` and `cursor/run_result` retain verbatim `model` +
  `params` in `native`) and declares `serviceTierFallback` in
  `Runtime.refusedSessionOptions`.
- **Live evidence (2026-11-26, `@cursor/sdk@1.4.1`, Linux x64, `in_process`):**
  `listModels()` reported `serviceTiers: ["fast"]` with
  `defaultServiceTier: "fast"` on `composer-2`, `composer-2.5` and
  `gpt-5.3-codex`, and `serviceTiers: ["fast"]` without `defaultServiceTier` on
  `claude-opus-5-5`. Live turns verified `composer-2` with
  `serviceTier: "default"` (`fast: "false"`), resume without `serviceTier`
  (preserved `fast: "false"`), resume with `serviceTier: "fast"` (flipped to
  `fast: "true"`), fresh `serviceTier: "fast"`, and `gpt-5.3-codex` with
  `serviceTier: "default"` alone (`reasoning: "high"`, `fast: "false"`) and with
  `effort: "low"` + `serviceTier: "default"` (`reasoning: "low"`,
  `fast: "false"`). In every run `Session.serviceTier().value` stayed `null`
  with zero `service_tier` events, and `serviceTierFallback: "default"` rejected
  before open with `UnsupportedOptionError`.

### Models, instructions, and context

**Mapped:** the [model lister](../../packages/oar/src/runtimes/cursor/list-models.ts)
is `Cursor.models.list()` in the order supplied by the SDK,
`unauthenticated` without a credential, with a 15 second deadline. Each model
lists its own parameters; the reasoning one has a different id per family:
`effort` (Claude 5, Grok 4.6), `reasoning` (GPT), `reasoning_effort` (Grok
4.7, Gemini 3.8, Claude Sonnet 5.5). Several Claude models also have a
`thinking` on/off switch; the level menu wins, and a model whose only
reasoning parameter is the switch (`claude-haiku-4-5`) offers `false` and
`true`. `defaultEffort` is that parameter's value in the variant the catalog
marks default.

**Effort (mapped):** `SessionOptions.effort` is that parameter in the model
selection; the other parameters stay as the catalog's default variant sets
them (or as the resumed run had them), so a `thinking` switch stays on
beside an `effort` level (`claude-opus-5` at `low` ran with the default
variant's `thinking: true` and `context: 1m`, probed). The SDK passes an
unknown value through and reports it back as given (`reasoning: "ludicrous"`
ran, probed), so OAR checks the level against the model's menu first and
rejects the open otherwise, naming the levels.
The `model` and `effort` events come from the SDK's selection at open and
from each run's `model` in `run.wait()`; both are the selection the run was
sent with, not an independent report.

**Between turns:** OAR omits `Session.configure` for Cursor.
In `@cursor/sdk` 1.5.3, `SDKAgent.model` is read-only and
`agent.send(message, { model })` updates it only after a successful send.
Staging a selection for that send would leave the host without confirmation
before delivering the input. OAR also leaves the model argument out of
ordinary sends so `LocalAgent.sendImpl` can fall back to the agent's existing
selection when the model catalog is temporarily unavailable
([SDK review](https://github.com/botiverse/oar/issues/1242#issuecomment-7829743909)).

**Instructions (unsupported):** the SDK types a `systemPrompt`, but a local
agent's run fails with `unknown option '--system-prompt'` (probed), and there
is no append; OAR refuses `systemPrompt` and `appendSystemPrompt` at open
with an `UnsupportedOptionError` naming the option.

### Tools, permissions, and environment

Cursor runs its own tools in the host process tree; no request reaches the
application, and none of the scenarios asked for permission. OAR opens every
agent with the SDK's sandbox off (`sandboxOptions.enabled: false`), as every
OAR session runs by default; otherwise a `~/.cursor/sandbox.json` would turn
one on. OAR passes `local.settingSources: ["project", "user"]` by default
and for `userConfiguration: "include"`; `"exclude"` passes `[]`.
This enables the SDK's project and user skills, hooks and MCP configuration,
and project rules. Hooks can execute and configured MCP servers can connect
before inference. See [user configuration](#user-configuration) for the
measured paths and model-selection boundary.

**Environment (in process: unsupported; subprocess: the child's):** the SDK
has no per-agent environment for tools. In process the agent shares the
host's process, so a non-empty `SessionOptions.env` is refused at open,
including a map whose only entries are `null` removals. In subprocess mode
`env` is the session child's environment, over the host's or over nothing
([child environment](#child-environment)), and the agent's tools inherit
it. `refusedSessionOptions` declares the in-process `env` refusal, and in
both modes `fork`, `goals`, `endTurnProcessesOnAbort`, `outputSchema`, `name`,
`serviceTierFallback`, `systemPrompt`, `appendSystemPrompt`, `launchArgs`, and
the other options in `Runtime.refusedSessionOptions`
([refused session options](../spec/runtime-matrix.md#refused-session-options)),
before any session opens. The
`@botiverse/oar/agents` crew passes its depth variable through `env`, so it
refuses to spawn an in-process cursor child; a subprocess-mode cursor is
not refused there.

**Native companion:** the agent's ripgrep and tree-sitter shell parser come
from `@cursor/sdk-<platform>-<arch>`, which the SDK finds by walking up from
the host's entry script. OAR does not modify `process.env` while loading it.
SDK 1.2.0, like 1.1.0, exposes no per-local-agent environment or
native-package-path option; its bundle reads these variables directly from
the host environment [src].

A host using a non-hoisted pnpm layout, a bundled entry, or a single executable
whose platform package is outside that search path must ship the platform
package and set these absolute paths before loading the SDK:

- `CURSOR_TREE_SITTER_VENDOR_DIR`: the package's `vendor` directory.
- `CURSOR_RIPGREP_PATH`: the package's `bin/rg` (`bin/rg.exe` on Windows).

OAR exports `cursorNativeEnvironment()`, a pure helper that resolves these
paths from the SDK's own package location, including pnpm layouts. It returns
`null` when the packages cannot be resolved, and neither loads the SDK nor
changes the environment. A host can explicitly apply its result at startup,
and decides whether to replace existing values with these discovered paths;
a bundled deployment whose packages cannot be resolved must supply its own
absolute paths:

```ts
import { cursorNativeEnvironment } from "@botiverse/oar";

Object.assign(process.env, cursorNativeEnvironment() ?? {});
```

The SDK ignores relative values. Without a discoverable tree-sitter package,
its shell parser warns `shell-parser: tree-sitter natives are unavailable in
this artifact; shell command analysis degrades to parsingFailed`. An invalid
absolute vendor directory instead reaches the SDK's native module loader,
which can report `Cannot find module '<path>/tree-sitter/index.js'`. Without
a configured or discovered ripgrep executable, the bundle's accessor throws
`Ripgrep path not configured. Call configureRipgrepPath() at startup.`; a
configured but nonexistent executable can fail when native process startup
attempts to use it. These are SDK failures, not an OAR validation result.
The variable selection and error text were checked in the 1.0.40 bundle;
the earlier real-turn comparison used Ferry CLI 0.1.35 on October 4, and no
account-backed tool run followed this loader change.

Earlier OAR releases set these paths while loading the SDK; hosts that
relied on that must set them at startup or use a layout the SDK discovers, especially with
bundled SDKs.

### Session MCP servers

OAR passes stdio (`env`) and HTTP (`headers`) entries to `Agent.create` and
`Agent.resume`, keyed by name, in both execution modes.
[Mapping](../../packages/oar/src/runtimes/cursor/model.ts),
[open tests](../../tests/cursor/cursor-mcp-servers.test.ts) and
[isolation measurements](../../experiments/mcp-credential-admission/README.md).

**Live evidence** (SDK 1.4.1, Linux x64, `gpt-5.4-nano`, direct `in_process`
SDK call, isolated `HOME`, `TMPDIR` and workspace, 2026-11-26): one stdio
(`env.OAR_ECHO_TOKEN`) and one loopback HTTP (`Authorization: Bearer`) entry of
the repo's echo MCP server, each carrying a distinct canary value, plus an
ordinary shell command (`env > tool-shell-env.txt`) in the same turn. Both MCP
tools ran and returned the matching SHA-256 fingerprints. Neither canary (plain
or base64), nor `Authorization` / `Bearer` / `OAR_ECHO_TOKEN` / `mcpServers` /
`127.0.0.1`, appeared in the ordinary shell's environment, in any
stream/delta/wait event, or in any file under the isolated `HOME`
(`agent-transcripts/*.jsonl`, `sdk-agent-store/.../store.db` + `-wal`,
`index.db` + `-wal`), workspace, or `TMPDIR`. Process-tree
`/proc/<pid>/{cmdline,environ}` snapshots saw the stdio canary only in the
stdio MCP server's own `environ` and saw the HTTP canary in no process. In
`subprocess` mode OAR passes `mcpServers` to the child over Node IPC (never
argv or env) and redacts MCP credentials from child stderr before tail
truncation. Earlier [probe](../../experiments/cursor-mcp.ts) (SDK 1.3.1, Linux
x64, `gpt-5.4-nano`, 2026-11-11) also verified delivery on both create and
`Agent.resume`. Whether the SDK sends a local agent's MCP entries to Cursor's
servers (its cloud agents send them with each run) is not observed.

Earlier, against a hand-scripted stand-in for Cursor's backend
(`CURSOR_BACKEND_URL`, Connect/protobuf; not in the repo), network-isolated:

- The SDK starts nothing at `Agent.create`. It spawns a stdio server at the
  first `send`.
- A server with a bad command is dropped silently.
- In this earlier probe, under the SDK's omitted `settingSources`, the agent read neither
  `~/.cursor/mcp.json` nor `.cursor/mcp.json`; with `["project", "user"]`
  the inline entry won a name clash. Not re-checked live.

Each call arrives as `tool-call-started` / `tool-call-completed` deltas whose
`toolCall.args` carry `toolName` (`echo`) and `providerIdentifier` (the
server's name, `echo` or `remote`); OAR records the SDK's `toolCall.type` as
`tool` and those args as `input`, as for Cursor's other tools.

Not verified: macOS and Windows, and other models.

### Installation and account usage

The SDK is an optional peer rather than a dependency because it is proprietary
(`Anysphere Inc.`, subject to Cursor's Terms of Service) and large (about
38 MB with its native package), and most hosts never open cursor. The host
hands it over instead of OAR looking it up:

```ts
import { createCursorRuntime, createRuntimeRegistry, defaultRuntimes } from "@botiverse/oar";

const cursor = createCursorRuntime({ sdk: () => import("@cursor/sdk") });
const registry = createRuntimeRegistry([...defaultRuntimes.list(), cursor]);
```

The import sits in the host's own code, so a missing package fails the
host's compile rather than surfacing at run time (`skipLibCheck` does not
hide it), TypeScript checks the SDK's types against the exported `CursorSdk`
(the part OAR uses), and a bundler sees the import. OAR calls the loader on
the first call that needs the SDK, and again after a failed load. OAR's
published declarations spell out those SDK types instead of importing them,
so a host without the SDK still type-checks. CI checks both sides on a clean
install of the packed packages: without the SDK the line above fails to
compile and everything else works; with it, cursor loads
([test](../../tests/clean-install.ts)). The rule behind this is in
[capabilities](../design/capabilities.md#a-runtimes-own-settings).

[Installation](../../packages/oar/src/runtimes/cursor/installation.ts) is
`bundled`, like pi: versionless (the embedder pins the SDK). It returns
`unsupported` with a typed `code` when the host cannot run the SDK:
`unsupported_platform` outside `@cursor/sdk` 1.5.3's five native companion
packages (darwin arm64 and x64, linux arm64 and x64, win32 x64, per
`package.json` `optionalDependencies`); `unsupported_node_version` below Node
22.13.0 (per `package.json` `engines.node`); and, in subprocess mode,
`unsupported_host` on a compiled single executable (Node SEA or Bun
standalone) when `childProcess` is not configured, or `dependency_missing`
when `sdkModule` cannot be resolved on disk. In-process mode does not call the host's `sdk()` loader during
discovery; where the package is missing anyway, the first call that needs the
SDK fails with `cursor could not load @cursor/sdk through the host's sdk
loader`, carrying the loader's error as its cause. There is no update check or
upgrade: the supported SDK version moves with OAR's own, pinned exactly by the
peer dependency.

Account usage is **unexposed**: `agent.getUsage()` answers `feature_unavailable`
on this account (probed), and each run reports its own tokens.

### Login

In process, `login`, `logout` and `authStatus` reject any nonempty `env`
with `UnsupportedOptionError` before loading the SDK. The SDK runs in the
host process and cannot isolate a per-call environment; OAR never
temporarily changes `process.env`. An empty map is a no-op, as for
sessions. In subprocess mode each of these calls runs in a one-shot child
whose environment is `env` over the runtime's `envBase`, and the minted key
stays in the login's child ([child environment](#child-environment)). See
[authentication environments](../spec/login.md#environment).

**Mapped** ([runtime login](../spec/login.md)):
`login` is the SDK's own `Cursor.auth.login`, `authStatus` its
`Cursor.auth.status`. Native behavior [bundle 1.0.35: `dist/esm/index.js`,
`Cursor.auth` and `src/agent/auth/*`, with their `.d.ts`]: the login makes a
PKCE handshake and calls `onLoginUrl(url)` at once, with a
`cursor.com/loginDeepControl?challenge=…&uuid=…` page; with
`openBrowser: false` it opens no browser and prints nothing. It then polls
`POST /auth/poll` until the sign-in in the browser completes: 150 attempts
backing off from 1 to 10 seconds, about 24 minutes, after which (or after
three failed requests in a row) it throws `Login failed or timed out. Please
try again.` With the session token it mints a user API key that expires in
90 days (`createUserApiKey`, listed as `Cursor SDK login (<hostname>)` among
the dashboard's API keys), reads the account's email (`getMe`), drops the
session token, and saves `{ backendUrl, apiKey, apiKeyExpiresAtMs, email,
createdAtMs }` to its credential store, by default `~/.cursor/sdk/auth.json`
(mode 0600). It writes nothing before that save and clears nothing, so a
login that fails leaves the previous one as it was. The SDK's `signal` stops
the poll (checked before each attempt, passed to each request, and waking
the backoff; the login then throws `Login was cancelled.`), but the minting
takes no signal, and the save follows it whatever the signal says.
`status()` reads only the file: `logged-out` when it is missing, unreadable
or past its expiry, else `logged-in` with `backendUrl`, `email` and
`apiKeyExpiresAtMs`, never the key. SDK 1.4.1 returned only `{ status: "logged-out" }` after both expiry and explicit logout. [Account controls](../../experiments/remembered-accounts/README.md).

OAR passes `openBrowser: false` and relays the URL from `onLoginUrl` as one
`auth_url` event; nothing is pasted back. The abort the SDK would ignore is
handled by the store OAR passes in place of the default: while the login
waits, it hands the SDK's save, unread, to the SDK's own
`FileCredentialStore` (the same `~/.cursor/sdk/auth.json`); once OAR has
ended the login (the caller aborted, the deadline passed, or `onEvent`
threw), it refuses the save, and OAR aborts the SDK's signal, which ends its
poll. Whichever comes first decides: a save that has begun stands, and a
later abort or deadline waits for it and yields `logged_in`; an end that
came first makes `cancelled` or `timed_out` mean that `auth.json` was not
written. A stop that lands after the browser sign-in but before the save
leaves the minted key unsaved yet listed in the dashboard until it expires or
is revoked there; the SDK cannot revoke it. A minting already under way
finishes in the background, and its save is refused. OAR's deadline is 15
minutes, before the SDK gives up on its own. A rejection from the SDK is
`rejected` with the first line of its message, redacted: a poll that failed
or ran out, a refused key (`Login succeeded, but creating an SDK API key
failed: …`, for instance when a team restricts user API keys), or a save that
failed. A login the SDK resolves is confirmed with `Cursor.auth.status`,
whose `email` and expiry (`expiresAt`, from `apiKeyExpiresAtMs`) are the
account; a status that reads logged out is `not_logged_in`.

`CURSOR_API_KEY` comes first: the SDK uses it before the stored login for
every call (an explicit key, then the variable, then the stored key), and
`status()` ignores it. When the variable is present, including an empty value,
OAR's `authStatus` returns `unknown` without loading the SDK, with
`configured: ["environment: CURSOR_API_KEY"]`, and explains that native
status neither reads nor validates the key sessions will use. It does not
attach the stored login's email or expiry. A status query that fails, gives an
unreadable answer, or gets no answer within 20 seconds (by default) is
`unknown` and omits `configured`. A login started while the variable is set adds an `info`
event saying that the variable wins until it is unset; its value is never
read. A key stored against another backend (`CURSOR_BACKEND_URL`) also reads
`logged-in`, though the SDK uses it only against that backend. The SDK's own
warning when a backend has no `POST /auth/poll` (it falls back to `GET`) goes
to the host's stderr, out of OAR's reach; it names the backend, not the
verifier.

An SDK handed over without `Cursor.auth` or `FileCredentialStore` makes the
login `unsupported` / `version_unsupported` (the detail names the SDK version
required by this OAR release), and one without `Cursor.auth` makes the status `unknown`; an
installation other than `bundled` is `unsupported_installation`, and an SDK
that fails to load `process_failed`. Verified against a stand-in SDK that
runs the 1.0.35 order: URL relayed, success with the account, a cancel while
polling and while minting, the deadline, a stop while the key is saved, the
SDK's failures, an unconfirmed success, a failing `onEvent`,
`CURSOR_API_KEY`, and the status
([login tests](../../tests/login/cursor-login.test.ts),
[status tests](../../tests/login/cursor-auth-status.test.ts)), and with the
real SDK against a local mock of the backend
([`experiments/cursor-login/probe.ts`](../../experiments/cursor-login/README.md),
2026-10-06, 1.0.35 and 1.0.36: a success, and a cancel and a deadline both while it
polls and while it mints, each in an empty home and over a previous login;
the SDK stopped polling on its signal, minted and asked `GetMe` after a
cancel, then saved only through OAR's store, which refused it, so
`auth.json` stayed absent or byte for byte as it was; all 11 scenarios
passed again on 1.2.0, 2026-10-28, with other network access blocked).
**Run that experiment on every `@cursor/sdk` upgrade**: it needs no account
and fails if the SDK writes `auth.json` outside the store it is given. On a real login, on
2026-10-06 and 2026-10-07, on a fresh Linux test machine with `@cursor/sdk`
1.0.36, the four manual checklist steps of
[#146](https://github.com/botiverse/oar/pull/146) (commit `d6ece22`) passed:
the status read (logged out, no `auth.json`); a cancel while it polled
(`login cancelled`) and the deadline (`timed_out`), neither writing
`auth.json` nor leaving a process behind; and a login whose URL was opened on
another device, which ended on its own once signed in (exit 0, the account's
email and a key expiring 90 days later).
[Login](../../packages/oar/src/runtimes/cursor/login.ts),
[status](../../packages/oar/src/runtimes/cursor/auth-status.ts).

### Logout

**Mapped** ([runtime logout](../spec/login.md#logout)): `logout` is the SDK's
own `Cursor.auth.logout()`, called with no options so that it clears the
SDK's own default store, and `Cursor.auth.status` decides. Its signature
[`dist/esm/stubs.d.ts` and `dist/esm/auth/login.d.ts`, 1.0.36; 1.0.35 has
the same] is `logout(options?: SdkLogoutOptions): Promise<void>`, with
`SdkLogoutOptions { store?: SdkCredentialStore }`. Native behavior [bundle
1.0.36]: `(options.store ?? new FileCredentialStore()).clear()`, which is
`rm(~/.cursor/sdk/auth.json, { force: true })` (a missing file is no error),
then it drops its in-process cache of the stored key. It makes no request.

**The minted key is not revoked.** It stays valid, listed among the
dashboard's API keys as `Cursor SDK login (<hostname>)`, until it expires
(90 days after the login) or someone revokes it there. The SDK has no call
that revokes it; its own declaration says "Local-only: the minted key stays
valid until its expiry unless revoked from the dashboard's API-keys page." A
host that wants the key dead must send the person to the dashboard.

`CURSOR_API_KEY` is not touched, and since `Cursor.auth.status` ignores it,
a logout with it set is `logged_out` while every SDK call goes on using the
variable. A throw is `rejected` with its first line, redacted. The deadline
is 20 s; the removal is local and OAR cannot stop it, so past the deadline
OAR stops waiting (`timed_out`). Either failure is `logged_out` instead when
the status already reads logged out.
An SDK handed over without `Cursor.auth.logout` makes the logout
`unsupported` / `version_unsupported`. Verified against the stand-in SDK
([tests](../../tests/login/cursor-logout.test.ts)), and with the real SDK in
temporary homes
([`experiments/cursor-login/probe.ts`](../../experiments/cursor-login/README.md),
2026-10-07, 1.0.36): a logout over a previous login removed `auth.json` and
read logged out, a second one was `logged_out` too, `CURSOR_API_KEY` was
left as it was, nothing was printed and no request was made. The real-login
checklist of [#192](https://github.com/botiverse/oar/issues/192) is not run
yet. [Logout](../../packages/oar/src/runtimes/cursor/logout.ts).

## Verification and open gaps

[`experiments/live-contract.ts cursor`](../../experiments/live-contract.ts)
covers the promises above on a real login: `basic`, `multi-turn`,
`tool-detail`, `busy-and-late-control`, `steer`, `queue`, `abort`,
`dispose-mid-turn`, `cursor`, `resume`, `subagent`, `bad-model`.
[Cursor tests](../../tests/cursor/) drive the session with a stand-in SDK
(prompt, busy, steer delivered, handed back and outrun, images, queue,
withdraw, abort before and after the run exists, dispose, resume, refused
options, the SDK loader, the `run.stream()` view and its tail bound) and
fold recorded updates (tools, usage, the subagent path, run outcomes). The
[real-runtime CI matrix](../../.github/workflows/ci.yml) excludes Cursor.

The subprocess mode is tested on Linux arm64 against a fake SDK module
([tests](../../tests/cursor/), the `cursor-subprocess-*` files): env
isolation under both bases, the same session tests in both modes, a crash,
dispose and an uncaught exception ending the child's tools (also ones in
process groups of their own, as the SDK starts its shell tool, and on Linux
a finished command's background job), host death,
the SDK's close work awaited, login, logout and status over a
child, and load failures. The real SDK 1.3.1 loaded and opened a session in
a child on Linux arm64 without a key; no run was made in subprocess mode.

Open gaps: a crew child of an in-process cursor (no environment); in
subprocess mode, a live run, macOS, Windows beyond the CI tests (no marker scan
there), an Electron host, the tree of a child killed outright on Windows,
on macOS and Windows a tool in a group of its own or a background job when
the child is killed outright, and anywhere a process that cleared the
environment marker; tool calls the SDK runs without
updates; the cloud runtime; Windows and macOS live runs, the login's
included; [session MCP servers](#session-mcp-servers) on macOS, Windows and
other models (the stand-in backend measurement is not in the repo and not
repeatable from it).
Keep native API capabilities, SDK limitations, OAR omissions and unexecuted
checks separate when designing or claiming support.

## Disallowed tools

`SessionOptions.disallowedTools` goes unchanged to native
`Agent.create` / `Agent.resume` as `disallowedTools`. SDK 1.0.36 accepts its
local tool names and raw protobuf names. `shell` excludes both shell and
shell-stdin calls; `mcp` excludes the entire MCP tool/resource/auth family,
including custom callback tools. An individual `mcp__server__tool` is not a
supported selector: native name validation is surfaced as
`UnsupportedOptionError` on `disallowedTools`, preserving the named entries.
The SDK does not persist the option; supply it again on resume.

The filter applies to the main agent. Native Task children have a separate
curated toolset; include `task` when the host must prevent delegation. OAR
does not install subagent inheritance overrides or normalize tool names.

Evidence and verification limits: [tool-denial audit](../../experiments/disallowed-tools-2026-10-08.md).

## Launch arguments

`SessionOptions.launchArgs` is refused with `UnsupportedOptionError` in both execution modes: the SDK runs in the host process or in OAR's own Node child, so there is no Cursor command line. See [launch arguments](../spec/runtime-matrix.md#launch-arguments).

## Additional directories

`SessionOptions.additionalDirectories` maps to SDK `local.dirs` on
`Agent.create` and `Agent.resume`, resolved against cwd. The SDK keeps cwd as
the primary shell/store directory and includes it first in the deduplicated
workspace list. Supply the list again on resume; OAR does not change the
sandbox setting.

With SDK 1.0.37, two real model turns reported the current primary and extra
workspace paths, including a different extra path after resume. The SDK's
declaration also promises project rules and skills for every root, but
neither `.cursor/rules` nor `AGENTS.md` verification markers appeared in this
probe's answers. Workspace metadata is verified; rule/skill loading and OS
access enforcement are not established by this result.

[Evidence and verification limits](../../experiments/additional-directories-2026-10-11.md).

## Structured output

`SessionOptions.outputSchema` is declared refused and fails before opening.
SDK 1.0.37 exposes no final-answer schema in its agent or send options. The
SDK's MCP tool `outputSchema` describes a tool result, not the agent's final
answer; OAR does not substitute that unrelated field or a prompt instruction.

[Native channel audit](../../experiments/structured-output-2026-10-11.md).

## User configuration

OAR passes `local.settingSources: ["project", "user"]` when
`userConfiguration` is omitted or `"include"`, on both create and resume,
in process and in subprocess mode. An empty exclusion list does the same.
`"exclude"` and a list of all three categories pass `[]`. The SDK selects
sources as a group. A proper nonempty subset is refused before opening, as
declared by `refusedSessionOptions.partialUserConfiguration`. SDK 1.4.0
itself defaults to no setting sources when the field is omitted. OAR selects
the two sources explicitly so a default session uses the user's installed
configuration, as the shared session contract requires.

The [native configuration probe](../../experiments/cursor-user-configuration/README.md)
uses isolated sibling home/project directories and the unmodified SDK 1.4.0
with a synthetic local backend. With both sources selected it confirms:

- Skills are read from both fixture `.cursor/skills` directories.
- Project `.cursor/rules/*.mdc` and `AGENTS.md` are read. The corresponding
  home fixtures are not read; this does not claim all user rule sources are
  supported or absent.
- Both `.cursor/hooks.json` files are read and their `beforeSubmitPrompt`
  hooks execute. Both `.cursor/mcp.json` servers connect.
- Conflicting model values in `.cursor/cli-config.json` are not read. OAR's
  explicit SDK model selection remains selected. OAR still chooses Auto
  (`default`) when opening without a model, or the latest stored run's model
  when resuming without an override; enabling settings does not delegate
  that choice to a CLI configuration file.

Native omission and OAR exclusion load none of those fixture settings.
The explicit `local.sandboxOptions: { enabled: false }` still overrides the
user sandbox file. This setting-source list does not opt into SDK `team`,
`mdm` or `plugins` sources; remote organization enforcement is not measured
by the local backend.

The SDK's login and session store stay in their original locations.
All six controls use the original synthetic stored key, and the login file
remains unchanged after disposal and reopen. The local backend deliberately
rejects inference; the probe verifies configuration reads, hook execution,
MCP connections and credential use, not successful model generation.

**Behavior change for release notes:** before this fix, OAR omitted
`settingSources` and silently excluded the user's and project's settings.
Default sessions now load them, including executable hooks and MCP servers.
Hosts that intentionally require the old exclusion must pass
`userConfiguration: "exclude"`. No skill-listing API is added by this fix.

## Orientation query costs

`listModels()` loads the host-supplied SDK and calls `Cursor.models.list()`.
This can make an authenticated remote catalog request, without opening a
conversation. OAR's auth reader is declared local (`localOnly`): unless
`CURSOR_API_KEY` is present ([login](#login)), it calls
`Cursor.auth.status()` with no options. The stored user key has API-key form
but is charged to the Cursor plan; those are independent facts.

The SDK bundle's status path (audited in 1.0.40; the same function in 1.1.0
and 1.2.0 [src]) loads its default `FileCredentialStore`, validates the
stored shape and checks expiry. Its operation wrapper only normalizes
errors. It does not use the model-request credential resolver (explicit
`apiKey`, then `CURSOR_API_KEY`, then a stored backend-paired key), refresh
tokens, execute a helper or validate a key remotely. An explicit model key
is not an option accepted by status or supplied by OAR. A native caller can
supply a custom status `store`; its `load()` may do arbitrary work, but OAR
does not pass that option. A host replacing the official SDK must preserve
this local status contract.

[Credential-source controls](../../experiments/orientation/README.md#cursor-status-credential-sources)
(SDK 1.0.40, 2026-10-26)
cover missing, malformed and foreign stores, unexpired and non-expiring keys,
expired keys, environment-key overrides including an empty value, and a backend
override. The native status still describes a stored login for another backend;
it is not proof that an actual request will authenticate. Custom in-memory
stores and a deliberately network-enabled custom store establish the boundary
of the native status options. No real credential or model request is used.

## Reader environment

In process, installation and model listing reject a nonempty `env` before
loading the SDK, just like the authentication methods. An empty map is a
no-op. In subprocess mode model listing runs in a one-shot child with
`env` over the runtime's `envBase`, and installation, which loads nothing,
takes `env` and ignores it. See
[reader environments](../spec/orientation.md#environment).

## Skill discovery

`skills(installation, { cwd, env?, timeoutMs? })` provides `view: "discovered"`
metadata for the SDK 1.4.0 user/project sources selected by default OAR sessions.
It is independent of existing sessions and does not describe one opened with
`userConfiguration: "exclude"`. No SDK, hooks or MCP servers are started.
In-process readers use the host environment and reject changes; subprocess-mode
readers scan with the same inherited/clean environment overlay as that mode.

The measured roots are `.cursor/skills`, `.claude/skills`, `.codex/skills`,
`.grok/skills` and `.agents/skills` under home and cwd, plus `SKILL.md` files
under cwd's `.cursor/rules`. Git workspaces also use the SDK's ripgrep companion
for nested discovery and native ignore semantics. Canonical containment,
real-path and cross-brand deduplication, depth/hidden-file filters, SDK surface
metadata and rule-only `alwaysApply` handling follow the measured loader.
Managed/plugin sources are not selected. Source/scope come from the loading
root, not the directory brand. Native directory names, descriptions and
`disableModelInvocation` are retained; bodies and parser errors are omitted.

Unreadable or malformed metadata, unsupported encodings and unavailable nested
scanning make `partial:true`. Non-UTF-8 entries are not claimed, although the
SDK supports additional encodings. No enabled state or plugin identity is
inferred. An empty, successfully scanned catalog is complete. See the
[source inventory, limitations and native parity test](../../experiments/cursor-skills/README.md).
That test runs the real SDK loader against the same fixture and must stay green
when updating the pinned SDK; OAR never uses its test observer in production.

## Failures

Measured on `@cursor/sdk` **1.0.36** against Cursor's service with no key or a
made-up key only
([failure evidence](../spec/runtime-matrix.md#failure-evidence),
[open classifier](../../packages/oar/src/runtimes/cursor/failure.ts),
[run projection](../../packages/oar/src/runtimes/cursor/projection.ts)).

| cause | what it reports | evidence |
|---|---|---|
| missing login (no stored key, no `CURSOR_API_KEY`) | the open succeeds; the run ends `status: error`, `error.message` "[unknown] Invalid User API Key", no code. oar: `auth` from the words, the last resort | `[env]` |
| invalid key (a made-up `CURSOR_API_KEY`) | the open rejects with `AuthenticationError {status: 401, code: "error"}`. oar: `RuntimeFailureError` `auth`, `rejected`, 401 | `[env]` |
| the other causes | not observed: each needs an account. The SDK's errors are `AuthenticationError` (401: invalid key, not logged in), `RateLimitError` (429: too many requests, usage limits; no reset time), `ConfigurationError` (400, 404: bad key, invalid model), `NetworkError` and `UnknownAgentError`, each with `code`, `status` and `isRetryable` | `[src]` (`errors.d.ts`, 1.0.37) |
