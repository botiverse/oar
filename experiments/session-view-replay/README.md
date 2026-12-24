# Long session replay

The frame-only prefix in [#1748](https://github.com/botiverse/oar/pull/1748) skips most input bookkeeping. A prompt history also inserts and settles each request, associates a native echo with the input and checks whether a competing turn has to defer a queued input.

## Reproduce

Use Node 24 and the workspace dependencies. The script needs no runtime, credentials or network. Run from the repository root.

```sh
node --expose-gc --import tsx experiments/session-view-replay/measure.ts 2500 3
node --expose-gc --import tsx experiments/session-view-replay/measure.ts 5000 3
```

The arguments are the workload size N and repeat count. For a baseline, copy the same script to the same relative path in a checkout of `49a65ebe`. Each invocation warms up twice at N = 100. Each JSON line reports one sample in milliseconds and bytes. The script constructs records before the timer starts and checks the result after timing. All view workloads use an explicit root.

| Sample | Timed work |
| --- | --- |
| `conversation` | `conversationOf` over N requests, each followed by acceptance and a frame containing a native start, input echo, reply and turn end |
| `messages` | `viewOf` over the same 3N records, producing 2N messages |
| `live` | 1,000 separate `reduceSessionView` text updates after opening a new turn on that prefix, keeping the starting and final snapshots |
| `tools` | `viewOf` over one turn with N distinct calls in one lane, each with separate start, progress and end frames |

## Results

Windows, Node 24.19.0. Medians of three samples in separate baseline and branch processes per size. Timings depend on machine load and JIT warmup.

| Sample | N | Baseline ms | Replay changes ms | Baseline MiB | Replay changes MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| conversation | 2,500 | 3,515.21 | 126.61 | 1.770 | 1.719 |
| conversation | 5,000 | 9,749.56 | 181.36 | 3.533 | 3.516 |
| messages | 2,500 | 5,264.80 | 407.97 | 3.584 | 3.518 |
| messages | 5,000 | 15,823.79 | 418.71 | 7.057 | 7.014 |
| live | 2,500 | 58.81 | 68.59 | 0.133 | 0.091 |
| live | 5,000 | 57.99 | 51.25 | 0.188 | 0.163 |
| tools | 2,500 | 1,132.43 | 278.41 | 0.313 | 0.336 |
| tools | 5,000 | 2,130.19 | 364.62 | 0.644 | 0.595 |

At 10,000 messages the three full replays ranged from 10.62 to 22.90 seconds on the baseline and 0.32 to 0.63 seconds with the changes. The resulting view retained about 7 MiB in both runs. Doubling the number of turns roughly doubled the retained heap.

The heap estimate is the change in V8 `heapUsed` across forced collections with the fixtures, prior results and current result still reachable. It excludes most temporary allocations. Small deltas are noisy and can be negative. Use a heap profiler for peak usage or allocation counts.

## What changes the cost

- Whole-log folds keep one private set of conversation maps. Only the final state escapes. Incremental reductions still copy changed maps to protect published checkpoints.
- Input positions are indexed during replay. Removing a message repairs the shifted suffix. With no queued inputs, a native start can skip scanning the conversation. When a queue is present, the fold still visits inputs in conversation order.
- The latest writable section tracks tool positions by call ID. The fold still checks lane, turn boundaries and eligibility, including the order of repeated IDs. A replaced section or a late update to another section uses the ordinary lookup.
- Live text still copies the top-level message array for each published transcript write. This experiment establishes no consistent speedup for that path.

[Replay tests](../../tests/session-view-replay.test.ts) compare full prefixes with incremental reductions. The tests intentionally avoid host-dependent timing thresholds.

## Live writes from a checkpoint

[live.ts](live.ts) isolates publication frequency from the cost of reducing
the same records. Start with N completed turns and an open turn. Add 1,000
single-character text frames. The arguments are N, batch width and repeats.

```sh
node --expose-gc --import tsx experiments/session-view-replay/live.ts 1000 16 7
node --expose-gc --import tsx experiments/session-view-replay/live.ts 10000 16 7
```

The first two modes call the single-record reducer 1,000 times. The first
keeps all 1,000 views. The second keeps only the 63 batch boundaries. The
third passes arrays to the reducer and keeps the same 63 views. Each run
checks the cursor and text length of every retained view after timing.
Chunks and the starting checkpoint are built before measurement. The timer
excludes rendering and forced GC. The order reverses on alternate runs.

Windows, Node 24.19.0, medians of seven runs after two warmups.

| Prior messages | Mode | Retained views | ms | Added heap MiB |
| ---: | --- | ---: | ---: | ---: |
| 1,000 | retain-all | 1,000 | 39.50 | 8.837 |
| 1,000 | retain-boundaries | 63 | 43.18 | 0.586 |
| 1,000 | batch | 63 | 21.13 | 0.584 |
| 10,000 | retain-all | 1,000 | 121.28 | 77.497 |
| 10,000 | retain-boundaries | 63 | 85.96 | 4.927 |
| 10,000 | batch | 63 | 50.02 | 4.923 |

Keeping fewer checkpoints accounts for the retained heap difference.
At equal retention the array call saves work by copying the transcript
once on the first write in each batch. The 10,000-message batch times
ranged from 38.55 to 59.96 ms. A host that holds only the newest view
already releases older arrays and should not expect the retain-all heap
delta. The single-record reducer continues to publish independent views.
