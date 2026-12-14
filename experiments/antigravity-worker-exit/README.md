# Antigravity worker exits during open and resume (2026-12-14)

[#1325](https://github.com/botiverse/oar/issues/1325) asked for a bounded, redacted exit reason when
a worker exits while a session opens or resumes, so a caller can tell it apart from a missing session.

## Setup

agy 1.5.29 and 1.5.30, an isolated home and the sea-trial Gemini mock, launched as OAR launches it
(`acp --dangerously-skip-permissions --process-per-session`). The front process starts one
`agy acp --worker` per session. Workers were killed with SIGKILL on macOS, and with
`Process.Kill()` on Windows 11 using the official Windows x64 release (digest checked, temporary
`USERPROFILE`, removed afterwards). Only the worker was killed, as soon as it appeared.

## What agy answers

| Request | Worker killed | macOS | Windows |
|---|---|---|---|
| `session/new` | yes | -32603 `Failed to start a Antigravity process for the session: initialize: worker exited (code -32603)` | same |
| `session/list` (OAR's cwd check before a resume) | yes | -32603 `Failed to start a Antigravity process: initialize: worker exited (code -32603)` | same |
| `session/resume` after a successful list | yes, the worker resume starts | -32603, same words as `session/new` | same |
| `session/resume` | no | ok | ok |

Which words agy uses depends on when the worker dies. Killing each worker a fixed time after it
appeared, three times per cell on macOS:

| Killed after | 1.5.29 | 1.5.30 |
|---|---|---|
| 0 ms (during its startup) | mostly `…initialize: worker exited`, sometimes `The Antigravity process serving this session exited unexpectedly`, on all three methods | same |
| 30 to 120 ms | usually answered first; otherwise `The Antigravity process serving this session exited unexpectedly` | same, more often on `session/list` |

Both strings are in the 1.5.29 macOS and Windows binaries and in 1.5.30.

stderr was empty. Only agy's front log named the cause (`front: worker 1 exited: signal: killed`).
File-descriptor limits down to 16 still opened sessions normally, so no natural resource failure was
produced.

For saved conversations, `session/list` omitted a conversation whose `.db` was corrupt or mode 000.
Raw `session/resume` answered all three cases with -32603 `Failed to read session <id>; retry, or load
it with session/load`: an id that never existed, a corrupt `.db` and an unreadable `.db`. Raw
`session/load` answered -32002 `Session not found` for the missing id and -32603 with a trajectory
error for the other two. OAR does not use load to tell them apart (load can reopen an unprompted session in an
unverified directory), so all three stay `not_listed`.

Before this change, OAR's `session()` rejected a killed worker with a bare `RequestError` -32603.

## Result

`antigravityOpenFailure` maps -32603 with either message on `session/new`, `session/resume` or
`session/list` (only from an open) to `RuntimeFailureError` `runtime_exited`. Through OAR with real
agy on macOS: a killed worker on a new session rejects with `runtime_exited` (cause method
`session/new`), on a resume with `runtime_exited` (cause method `session/list`), an unlisted id with
`not_listed`, and a saved conversation still resumes.
