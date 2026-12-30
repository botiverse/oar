# Kiro CLI 3.14.0 over ACP v3

Tested on macOS with an authenticated CLI, isolated temporary working
directories, and no project trust or persistent permission grants.

- `initialize` advertised load, list, close and delete. A missing ID could
  produce a successful `session/load`, so the adapter checks the saved cwd
  before loading. A stdio trace confirmed that `session.dispose()` sent
  `session/close` and received a successful reply. In a new process,
  `oar run kiro "<follow-up>" --resume <id>` replayed the original exchange and answered
  a follow-up about the edit without reading the file. Keep the standard close
  path. The unattended session had written the file without an approval UI.
- `session/new` returned seven model options for the test account. Selecting
  each with `session/set_config_option` confirmed the requested ID. The two
  effort menus had five and four values. The remaining models reported no
  effort selector. Switching can retain the previous effort. Opening with
  `model: "grok-4.7"` and `effort: "low"` confirmed both values after selection.
- A real `oar run kiro` prompt returned the requested marker. After resuming
  with a second prompt, `session_info_update` carried the second turn's cost
  (0.021747 credits rounded) and the cumulative session cost (0.043453).
  Read `_meta.kiro.kind` values `turn_completion` and `session_usage`. The
  final `session/prompt` result only reported the stop reason.
- With `autopilot` switched from `on` to `off`, a write produced a tool call
  and a `session/request_permission` with a turn-level change review.
  Answering `reject_once` removed the staged file. Answering `allow_once`
  in a separate session preserved the exact expected content. Both sessions
  could be loaded again. Check the file while waiting as well as after review.
- To check cancellation, start with a file containing `ORIGINAL` and request
  an overwrite with `UPDATED`. In each run the pending change review showed
  `UPDATED` on disk. In one run, call `abort()`, wait for the turn to abort,
  and check the file before disposing. In another, call `dispose()` directly
  while the request is pending. Both restored `ORIGINAL`. Neither probe
  simulates an unexpected process kill.
- In separate supervised runs, ask `execute_bash` to run
  `printf KIRO_SHELL > cmd-marker.txt`. The file was absent while the request
  was pending. Rejection produced no terminal launch and no file. Approval
  sent `terminal/create` with the whole command line and no `args`. Treating
  that string as a filename failed with `ENOENT`. With the shared ACP
  `terminalShellCommand` switch the marker contained `KIRO_SHELL`.
- `_kiro/account/getUsage` worked directly after initialization despite its
  absence from the extension list. The CREDIT row reported decimal usage
  and an integer limit. The account read lagged the turn event.

For offline coverage run
`CI=1 OAR_COMMUNITY_TESTS=1 pnpm test tests/community/kiro`.
The [runtime page](../docs/runtimes/kiro.md) has live CLI and API examples.
Live prompts spend the signed-in account's credits.
