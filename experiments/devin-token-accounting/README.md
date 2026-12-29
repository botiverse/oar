# Devin ACP: last-call tokens are not turn tokens

Linux x64, 2026-12-29. Two independent, fresh native sessions. A prompt asked
Devin to read a file naming a second file, then read that file and return its
verification word. Each run completed two reads and three model calls. The
second run used OAR's public Devin session adapter. No subagents were used.

| CLI | Source | Input (including reads from cache) | Output |
| --- | --- | ---: | ---: |
| 3000.18.2 | three request rows | 28,753 + 29,563 + 29,714 = **88,030** | 75 + 75 + 9 = **159** |
| 3000.18.2 | closing prompt reply | 29,714 | 9 |
| 3000.18.13 | three request rows | 26,818 + 27,787 + 28,033 = **82,638** | 167 + 78 + 7 = **252** |
| 3000.18.13 | closing prompt reply | 28,033 | 7 |

The explicit `/session-stats` result contained a `requests` array under
`agent_message_chunk._meta["cognition.ai/sessionStats"]`. Each row had a
`requestId` and structured cumulative metrics: add `input_tokens` and
`cached_input_tokens` for inclusive input; `output_tokens` is separate. On
.13 the last row was 250 uncached + 27,783 cached = 28,033 input. The reply
also reported 246 cached writes. Do **not** add writes again; the three
ledger dimensions do not independently attest to the cache-write split.

- On .2, a second prompt sent during the first read changed the final reply.
  Both RPC answers repeated the same user-message ID and last-call usage.
  A subsequent no-tool turn reported 29,737 / 4, matching only the new row.
- Closing the process and loading the same native session replayed old
  context readings. Re-reading stats returned the old request rows with no
  new model turn. Cancelling a later turn during a read returned
  `cancelled` **with** 29,770 / 75. It was not evidence of zero spend.
- .2 sent pairs of `usage_update` context snapshots without model request
  IDs. The observed `_cognition.ai/turn_stats` had a turn ID but only
  ACU, agent-message and model dimensions, not token rows.
  `_cognition.ai/agent_stopped.stats` repeated last-call tokens.
  Neither matching values nor message arrival order establishes call identity.
- On .13 OAR's live value and the fold over retained records both stayed
  null, including immediately after a true reopen with no new turn. This
  matches the [since-open contract](../../docs/spec/attribution.md#usage-one-constraint).
  No independently attributed child spend or provider billing was verified.

## Reproduce with an authenticated local Devin CLI

This command runs one **paid** turn against the specified, already signed-in
CLI. It creates its own two-file workspace, prints the per-request metrics
beside the closing answer and OAR live/replay values, and checks the public
values again in a new process with no new turn. A one-call response cannot
distinguish last-call from whole-turn usage. The slash command is issued only
by this explicit verification tool, never by the adapter.

```sh
pnpm exec tsx experiments/devin-token-accounting/probe.ts "$(command -v devin)"
```

No read-only local ACP ledger query was advertised in either probed client.
The [documented slash command](https://docs.devin.ai/cli/reference/commands)
uses `session/prompt`; issuing it automatically would insert an unsolicited
visible message. A session-lifetime ledger without an opening baseline does
not meet the contract on resume. Do not deduce spend from snapshots or
silently call a separate account service.

The offline regression uses a fixture, not a paid session:

```sh
pnpm exec vitest run tests/devin/token-usage.test.ts
```
