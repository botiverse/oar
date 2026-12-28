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
- A private batch tracks tool positions across the sections of one turn or activity at a time. Lookup checks the newest matching section first and parts in insertion order within that section. The fold still checks session, agent path, turn boundaries and eligibility. The index is discarded when the batch ends.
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

## Interleaved tools and reconnects

Run each command in its own Node 24 process at the repository root.

```sh
node --expose-gc --import tsx experiments/session-view-replay/interleaved.ts
node --expose-gc --import tsx experiments/session-view-replay/reconnect.ts compare 6400
node --expose-gc --import tsx experiments/session-view-replay/reconnect.ts heap 12800
```

### One long turn

[interleaved.ts](interleaved.ts) cycles between the root, an agent, a
child session and a nested agent. Each round deliberately reuses a call ID
across all four lanes. Each round records four starts, four progress
updates and then four completions.
The timer covers `viewOf` alone. The script then checks the section order,
call IDs, results and lane-specific end timestamps. Pass round counts on
the command line to select sizes.

On `df743860`, each lane switch copied the growing section array, and a
new tool start could search every previous section for a placeholder.
During private replay, the fold now reuses the writable array and indexes
new parts by call ID and section. A single-record update still protects
the previous view. Late updates crossing segment boundaries and repeated
IDs still require eligibility checks.

Copy the script to the same relative path at `df743860` to reproduce
the baseline. One sequential run per revision, Windows and Node 24.19.0.
These are synthetic, machine-dependent measurements. CI checks
correctness independently of timing.

| Records | Calls | Baseline ms | Updated ms |
| ---: | ---: | ---: | ---: |
| 6,002 | 2,000 | 857.38 | 91.65 |
| 12,002 | 4,000 | 4,190.29 | 207.19 |
| 24,002 | 8,000 | 12,696.91 | 255.88 |
| 48,002 | 16,000 | 43,138.91 | 375.03 |
| 100,802 | 33,600 | 211,498.71 | 753.14 |

Across the full series including fixture construction and verification,
peak process RSS was 465.70 MiB on the baseline and 268.18 MiB after the
change. The 100-round warmup is omitted from the table.
For comparison, the single-lane `tools` case in `measure.ts 5000 3`
took a median 282.03 ms before and 238.88 ms after. The large improvement
above is specific to many interleaved sections in the same turn.

### Reconnecting host

[reconnect.ts](reconnect.ts) uses a real session kernel with synthetic
controls, a 128-record window and a 4,096-byte payload budget. The optional
turn count is a positive multiple of 64. In `compare` mode a separate
observer archives complete voyage record lines. A reader alternates live
delivery with short and long disconnects, requests an overlapping record
and fills missing or elided records from that archive before advancing the
checkpoint. A pinned exit precedes a final gap.

The 6,400-turn run compared the entire recovered view with a fresh offline
reduction of 104,132 records. It made 802 subscriptions, filled
401 gaps (12,803 records), replaced 36,387 elided frames and checked
that all 7,200 prompt, queue and withdrawal decisions ran once each.
The host archive and full transcript grow with history. The kernel's
retention options only limit its own log.

### Collection after eviction

In `heap` mode there is no archive. Every 16 turns the script drops a
temporary transcript projected from the retained window. Each quarter
it yields to the event loop, forces two collections and samples V8 heap
usage with the kernel still reachable. Weak references probe sampled live
frames and the discarded transcript arrays. These are diagnostics because
collection timing varies. The run sampled 4,844 frames in total, including
frames still inside the retained window at sampling time. Node's `maxRSS`
includes the whole process and reports a high-water mark, including
temporary allocations.

| Records | Heap after GC (MiB) | Peak RSS (MiB) | Sampled evicted frames still reachable | Transcripts still reachable |
| ---: | ---: | ---: | ---: | ---: |
| 52,000 | 11.03 | 128.70 | 0 | 0 / 200 |
| 104,000 | 11.21 | 204.25 | 0 | 0 / 200 |
| 156,000 | 10.10 | 228.96 | 0 | 0 / 200 |
| 208,000 | 9.82 | 228.96 | 0 | 0 / 200 |
