# Kiro CLI 3.14.0 over ACP v3

Tested on macOS with an authenticated CLI, isolated temporary working
directories, and no project trust or persistent permission grants.

- `initialize` advertised load, list, close and delete. A missing ID could
  produce a successful `session/load`, so the adapter checks the saved cwd
  before loading. An actual conversation reopened with its original messages.
- `session/new` returned seven model options for the test account. Selecting
  each with `session/set_config_option` confirmed the requested ID. The two
  effort menus had five and four values. The remaining models reported no
  effort selector. Switching can retain the previous effort.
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
- `_kiro/account/getUsage` worked directly after initialization despite its
  absence from the extension list. The CREDIT row reported decimal usage
  and an integer limit. The account read lagged the turn event.

For offline coverage run
`CI=1 OAR_COMMUNITY_TESTS=1 pnpm test tests/community/kiro`.
The [runtime page](../docs/runtimes/kiro.md) has live CLI and API examples.
Live prompts spend the signed-in account's credits.
