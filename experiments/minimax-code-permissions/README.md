# MiniMax Code ACP permission persistence

This experiment checks whether an ACP decision affects another write
after the original process exits. It exercises the native protocol directly.
The [MiniMax Code adapter](../../packages/oar/src/community/minimax-code/options.ts)
continues to refuse `SessionOptions.approvals`.

The [review of #1776](https://github.com/botiverse/oar/pull/1776#issuecomment-8061728555)
identified a gap in tests that check only the selected mode, the first
file's contents and the saved profile's `config.yaml`. MiniMax Code stores
permission rules in two other files. An unchanged profile mode says
nothing about what the next process will allow or deny.

## Run locally

Use the repository's Node and pnpm versions and an installed `mcode`.
Point the probe at the absolute path to the executable or Windows launcher.

```sh
OAR_MINIMAX_CODE_BIN="$(command -v mcode)" pnpm exec tsx experiments/minimax-code-permissions/probe.ts
```

```powershell
$env:OAR_MINIMAX_CODE_BIN = (Get-Command mcode.cmd).Source
pnpm exec tsx experiments/minimax-code-permissions/probe.ts
```

For one case, set `OAR_MINIMAX_DECISION` to `deny`, `cancelled`, `abort`,
`allow-once` or `allow-always`. Omit it to run all five sequentially.
Each case starts five processes. On Windows the full run can take several
minutes. No account or live inference is needed.

The probe uses a fresh data directory, an isolated home and a loopback
provider for each case. The only model program calls `tools.write` with a
fixed marker path and matching text. Each workspace starts with an empty
directory named `.git`. It contains no real repository data. The client
checks the session, tool name, arguments and offered option before selecting
a grant. It refuses unexpected requests. The fixture removes the temporary
profile and workspace when the case finishes.

## Read the output

Each line is one JSON object with a decision and an ordered list of steps.
All steps use the same workspace within that case and write different files.

| Marker | Native session | Process policy | Purpose |
| --- | --- | --- | --- |
| `CONTROL` | New | Saved `bypassPermissions` | Verify the tool actually writes under this directory without asking. |
| `FIRST` | New | Select `default` | Require a permission request and exercise the chosen response. |
| `OMITTED` | Resume FIRST | Leave the saved mode alone | Detect a denial that survives even when a host stops requesting approvals. |
| `RESUMED` | Resume FIRST again | Select `default` | Check whether the agent asks again for a different file. |
| `FRESH` | New | Select `default` | Distinguish a session rule from a profile-wide rule. |

For each process the probe checks the initial mode, and, when setting
`default`, checks process scope and the setter's actual reply. Later
requests receive `deny` so the probe never grants another operation to
test whether the first grant persisted. Read each step's `changed` flags
in order. A later denial can create its own rule.

- `wire` records permission requests, matching reply IDs as their selected
  option or cancellation outcome, turn cancellation and native withdrawal.
  The outgoing observer runs before the write to stdio. It cannot establish
  whether the peer processed a reply before an abort took effect.
- `written` requires the expected file contents. For a completed turn
  without a file the probe also requires a permission denial in the tool
  result sent back to the model. A completed turn alone is insufficient.
- `changed` compares file contents immediately before the prompt and after
  process exit. `session` covers `sessions/<id>/permission.json` and
  `profile` covers `permission.json` in `MINIMAX_DATA_DIR`.
- On FIRST, `session` and `profile` also summarize native rules. A null
  value means the file was absent. `wildcard` identifies a directory
  pattern ending in `/.git/**`. The trace omits paths and session IDs.

## Windows x64 results on 2026-12-25

Node 24.19.0 and `@minimax-ai/code` 0.9.2, with the local provider.
Every CONTROL wrote its marker without prompting. Every FIRST received
one permission request. The table lists rule files **after FIRST exits**.
The last three columns describe writes to separate files. “Asked” means
the client received a new request and answered `deny`. “Blocked” and
“Wrote” mean no request reached the client.

| FIRST decision | Rule observed after exit | OMITTED | RESUMED | FRESH |
| --- | --- | --- | --- | --- |
| `deny` | Session deny | Blocked | Blocked | Asked |
| ACP `cancelled` | Session deny | Blocked | Blocked | Asked |
| `session/cancel` followed by a cancelled reply | Session deny | Blocked | Blocked | Asked |
| `allow-once` | Session allow | Wrote | Wrote | Asked |
| `allow-always` | Profile allow | Wrote | Wrote | Wrote |

The stored rules all matched writes under `.git/**`. Denials used
`tool_name: "write"` and grants used `tool_name: "fs"`. The deny still
applied when OMITTED read back the original `bypassPermissions` mode.
In contrast, a profile allow prevented a new session in explicit Ask mode
from giving its host any opportunity to decline.

For the abort case this probe sends `session/cancel` and then returns a
cancelled permission reply. The turn ended with `stopReason: "cancelled"`.
In a separate higher-level abort run the session rule file was absent and
the resumed session asked again. A turn that ends before the reply settles
can differ from an explicit permission cancellation. Check both the trace
and the files on disk before interpreting an abort.

These results support the [decision to keep approvals refused](../../docs/design/decisions.md#minimax-code-host-approvals-remain-refused-while-acp-replies-persist-rules-2026-12-25).
They concern this tool and directory on the tested build. Other tools may
have different matching rules.

## Rechecking a new release

A successful probe run means the observations were collected. It does
not confer approval support. For one-time choices, check that neither rule
file changes, that only the intended operation runs, and that RESUMED and
FRESH ask again. OMITTED should behave like CONTROL. Only a deliberately
selected standing grant should affect unrelated sessions. Repeat abort
cases because request withdrawal and turn cancellation can race.

The [trace tests](../../tests/community/minimax-code/minimax-code-permission-trace.test.ts)
exercise matching IDs and message ordering without starting the CLI.
Set `OAR_COMMUNITY_TESTS=1` to include them in a local Vitest run.
