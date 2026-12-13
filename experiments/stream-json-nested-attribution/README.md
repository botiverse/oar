# Nested tool-use attribution over 300 turns

Checked on Linux x64, 2026-12-13, Node 24.22.3, with synthetic Claude
stream-json folded by `foldClaudeStdout` in one process. No runtime or model
was used. The change replaces the stream-json attribution `Map`, which
0.153.0 (#1491) still copies on every nested `tool_use`, with a persistent
hash trie that copies only the path to the new id.

Production context: two Claude processes over 7 days reported 13,137 and
10,034 distinct nested tool calls over 254 and 184 turns.

## Input

Both shapes run 300 turns with 49 distinct nested `tool_use` ids per turn,
14,700 in total.

- `single`: one root Task and 49 nested calls under it, complete assistant
  frames only. This is the shape of the 0.153.0 release measurement.
- `tree`: one root Task, nested Tasks at depth 2 and 3, and 47 more calls
  spread over the three sub-agents. Every call is a streamed API message in
  Claude's native order (`message_start`, `content_block_start`, a delta, the
  assistant frame, `content_block_stop`, `message_delta`, `message_stop`), so
  each `tool_use` is reported twice. Every call gets its `tool_result`. After
  the three Task calls return, a text frame and a `tool_result` still arrive
  from the depth-3 agent. A root `result` ends the turn.

## Run

```sh
# this checkout
node --expose-gc --import tsx experiments/stream-json-nested-attribution/probe.ts --shape tree --paths new.jsonl
# the same input on v0.153.0
git archive v0.153.0 packages/oar/src | tar -x -C /tmp/oar-0.153.0
node --expose-gc --import tsx experiments/stream-json-nested-attribution/probe.ts --src /tmp/oar-0.153.0/packages/oar/src --shape tree --paths base.jsonl
cmp base.jsonl new.jsonl
```

`--keep-snapshots` also keeps the state at the end of every turn, to measure
what saved states retain. Each implementation runs in its own process.

## Results

v0.153.0 (`8436350a`) against this change, same input. CPU is the fold of
one turn's frames, mean of the 10 turns ending at the given turn, median of
three runs. Heap is `heapUsed` after `gc()` at the end minus before the fold,
with the input already built.

| | single 0.153.0 | single new | tree 0.153.0 | tree new |
|---|---:|---:|---:|---:|
| frames | 15,000 | 15,000 | 120,900 | 120,900 |
| per-frame agentPath | | identical | | identical |
| index versions created | 14,700 | 14,700 | 29,400 | 14,700 |
| final entries | 14,700 | 14,700 | 14,700 | 14,700 |
| late frames attributed | 300/300 | 300/300 | 300/300 | 300/300 |
| saved states at turns 50 and 150 unchanged | yes | yes | yes | yes |
| CPU ms per turn, turn 50 | 4.81 | 0.49 | 10.75 | 1.27 |
| CPU ms per turn, turn 150 | 18.93 | 0.62 | 42.38 | 2.24 |
| CPU ms per turn, turn 300 | 47.48 | 0.41 | 106.52 | 0.99 |
| CPU ms, all 300 turns | 7,245 | 143.6 | 15,697 | 424.6 |
| GC pauses during the fold (count, total) | 390, 346 to 349 ms | 15, 8 to 9 ms | 549 to 554, 699 to 708 ms | 25 to 34, 11 to 14 ms |
| heap retained at the end | 3.69 MiB | 4.32 MiB | 5.03 MiB | 5.65 MiB |
| heap retained with all 300 turn-end states kept | | | 92.28 MiB | 14.95 MiB |

- The agentPath files of both versions are byte-identical (sha256 `c0ca10ae...`
  for `single`, `9007ec0c...` for `tree`).
- In `tree`, 0.153.0 copies the map twice per call because each `tool_use` is
  reported twice; the new index keeps the same object for the repeated report.
- The trie retains about 0.6 MiB more than one `Map` at 14,700 entries
  (leaf objects and branch arrays). It retains far less once earlier states
  are kept, since versions share nodes.
- The remaining per-turn cost in `tree` is the rest of the fold. Its
  turn-150 sample varied from 1.74 to 2.62 ms
  across the three runs.
