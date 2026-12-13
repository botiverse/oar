# Deleting the conversation a model listing opens (2026-12-12)

[#1325](https://github.com/botiverse/oar/issues/1325): `listModels()` needs `session/new` to read
the model and effort menus, and `session/close` leaves that conversation saved. Every listing added
one untitled, idle 416 KB conversation to `agy conversations list`.

## Native command

`agy conversations clean` arrived in 1.5.19 ("Added `agy conversations list` … and
`agy conversations clean` (with `--dry-run`, `--older-than`, `--keep-recent`, `--min-size`, or
explicit conversation IDs)", `agy changelog`). The official macOS arm64 releases, digests checked
against the GitHub release assets, were run in empty homes:

| Release | `agy conversations clean --yes <unknown id>` |
|---|---|
| 1.5.18 | exit 2, `Error: unexpected argument "conversations"`; nothing runs |
| 1.5.19 | exit 1, `Error: conversation "<id>" not found` |
| 1.5.29 | exit 1, same message |

Without a filter, 1.5.29 refuses (`specify at least one filter`), so an explicit id is never
widened to other conversations.

On 1.5.29 with an isolated home and the sea-trial Gemini mock, one conversation with a prompted
turn and one listing session were opened. `clean --dry-run <listing id>` matched only the listing's
conversation. `clean --yes <listing id>` removed its `conversations/<id>.db`, then checkpointed
`conversation_summaries.db` (its `-wal` and `-shm` files went away). The prompted conversation
stayed. Native logs and the small `implicit/*.pb` files stayed. One clean takes about 70 ms.

`GEMINI_HOME` does not reach the command. A conversation opened with `agy acp --gemini-dir <dir>`
was missing from `conversations list` with `GEMINI_HOME=<dir>`, and `clean` reported it not found.

## Through OAR

[probe.ts](probe.ts) opens a conversation with one prompted turn, then lists models four times,
alternating the reported version. Reported as 1.5.18, the adapter skips the clean, so the same
binary serves as a control. Run with `OAR_AGY_BIN=<absolute agy path> npx tsx
experiments/antigravity-listing-cleanup/probe.ts`. On macOS arm64 with agy 1.5.29:

| Reported version | Result | Listing time | Conversations added |
|---|---|---|---|
| 1.5.18 | ok, 8 models | 1924 ms | 1 |
| 1.5.19 | ok, 8 models | 1604 ms | 0 |
| 1.5.18 | ok, 8 models | 1482 ms | 1 |
| 1.5.19 | ok, 8 models | 1556 ms | 0 |

The prompted conversation was still listed at the end. The difference in listing time is within
run-to-run noise.

## Windows

On Windows 11 (build 26200) with the official agy 1.5.29 Windows x64 release, digest checked, in
a temporary `USERPROFILE`, a JSON-RPC script opened one conversation to keep. It then opened a
listing-style session, closed it, ended the ACP tree with `taskkill /T /F` and ran
`agy conversations clean --yes <id>`. The command deleted that conversation in 275 ms and left the
first one. A session still running was deleted as well (293 ms), so the order OAR uses (after the
ACP tree has exited) is not needed to release a lock. It keeps the deletion from racing a native
write. The temporary directory was removed afterwards, and no agy file or process was left on the
machine.

## Result

The adapter deletes the listing's conversation with `agy conversations clean --yes <sessionId>`
once the ACP process tree has stopped, within the listing's own deadline. It skips this before
1.5.19, when `GEMINI_HOME` selects another profile, and for a session id that is not a native UUID.
A failed, missing or late deletion leaves the conversation and never changes the listing's result.
