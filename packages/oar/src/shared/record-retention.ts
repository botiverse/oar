import type { Frame, RawEvent, ResponseRecord, RuntimeEventBody } from "../contracts/records.js";
import { UnsupportedOptionError } from "../contracts/errors.js";

function withoutPayload(event: RuntimeEventBody): RuntimeEventBody {
  if (event.kind === "tool_call_started") {
    const { input: _input, ...rest } = event;
    return rest;
  }
  if (event.kind === "tool_call_progress") {
    const { output: _output, outputDelta: _outputDelta, ...rest } = event;
    return rest;
  }
  if (event.kind === "tool_call_ended") {
    const { content: _content, ...rest } = event;
    return rest;
  }
  if (event.kind === "tool_call_input") { return { ...event, input: "" }; }
  return event.kind === "tool_call_input_delta" ? { ...event, delta: "" } : event;
}

const encoder = new TextEncoder();

/** UTF-8 bytes of the frame's `native` and of the tool events that elision changes. */
function payloadBytes(frame: Frame): number {
  const tools = frame.body.events.filter((event) => event !== withoutPayload(event));
  return encoder.encode(JSON.stringify(frame.body.native ?? null)).length + (tools.length === 0 ? 0 : encoder.encode(JSON.stringify(tools)).length);
}

function elided(frame: Frame): Frame {
  return { ...frame, body: { ...frame.body, native: null, events: frame.body.events.map((event) => withoutPayload(event)), elided: true } };
}

export function checkRetainedBytes(retainedBytes: number | undefined): void {
  if (retainedBytes !== undefined && (!Number.isSafeInteger(retainedBytes) || retainedBytes <= 0)) {
    throw new UnsupportedOptionError("retainedBytes", `retainedBytes must be a positive integer, got ${String(retainedBytes)}`);
  }
}

export function checkRetainedRecords(retainedRecords: number | undefined): void {
  if (retainedRecords !== undefined && (!Number.isSafeInteger(retainedRecords) || retainedRecords <= 0)) {
    throw new UnsupportedOptionError("retainedRecords", `retainedRecords must be a positive integer, got ${String(retainedRecords)}`);
  }
}

/**
 * SessionOptions.retainedBytes: keeps the payloads of the newest frames within
 * the limit and elides older ones in place. It runs only after observers have
 * the records, so live delivery stays complete, and it keeps every record, so
 * `seq` stays dense and folds over kinds, usage and text are unchanged.
 */
export function recordRetention(limit: number): (log: RawEvent[], appended: number) => void {
  const sizes = new Map<number, number>();
  let held = 0;
  let oldest = 0;
  let measured = 0;
  let newestFrame = -1;
  return (log, appended) => {
    for (; measured < appended; measured += 1) {
      const record = log[measured];
      if (record?.kind === "frame") {
        newestFrame = measured;
        const size = payloadBytes(record);
        sizes.set(measured, size);
        held += size;
      }
    }
    for (; held > limit && oldest < newestFrame; oldest += 1) {
      const record = log[oldest];
      if (record?.kind === "frame") {
        log[oldest] = elided(record);
        held -= sizes.get(oldest) ?? 0;
        sizes.delete(oldest);
      }
    }
  };
}

export interface RetainedLog {
  append(record: RawEvent): void;
  retain(onEvict: (record: RawEvent) => void): void;
  minRetainedSeq(): number | null;
  records(): readonly RawEvent[];
  replayAfter(afterSeq: number, receive: (record: RawEvent) => void): void;
}

const COMPACT_HEAD_THRESHOLD = 1024;

function isTerminalRootResponse(record: RawEvent, sessionId: string): record is ResponseRecord {
  return record.sessionId === sessionId
    && record.agentPath.length === 0
    && record.kind === "response"
    && (record.body.kind === "exited" || record.body.kind === "released");
}

/**
 * Bounded retained record buffer for a SessionKernel. Without `retainedRecords`,
 * keeps one append-only array in place. With `retainedRecords`, drops the oldest
 * records in amortized O(1) after live observers have received them, keeping the
 * latest root `exited` or `released` response at the head if it falls before the
 * retained suffix, and releases `retainedBytes` accounting for evicted frames.
 */
export function createRetainedLog(
  sessionId: string,
  retainedBytes: number | undefined,
  retainedRecords: number | undefined,
  onView: (records: readonly RawEvent[]) => void,
): RetainedLog {
  checkRetainedBytes(retainedBytes);
  checkRetainedRecords(retainedRecords);

  if (retainedRecords === undefined) {
    const log: RawEvent[] = [];
    onView(log);
    const retainBytes = retainedBytes === undefined ? undefined : recordRetention(retainedBytes);
    return {
      append(record) { log.push(record); },
      retain() { retainBytes?.(log, log.length); },
      minRetainedSeq: () => null,
      records: () => log,
      replayAfter(afterSeq, receive) {
        // Without record eviction, seq is the array index even after byte
        // elision. A replay callback can append more records synchronously.
        for (let index = Math.max(0, Math.floor(afterSeq) + 1); index < log.length; index += 1) {
          const record = log[index];
          if (record !== undefined) { receive(record); }
        }
      },
    };
  }

  const buf: (RawEvent | undefined)[] = [];
  let head = 0;
  let tail = 0;
  let cachedView: RawEvent[] | null = null;
  let pinnedTerminal: ResponseRecord | undefined = undefined;
  let pinnedOutsideTail: ResponseRecord | undefined = undefined;

  const sizes = new Map<number, number>();
  let held = 0;
  let oldestElideSeq = 0;
  let newestFrameSeq = -1;

  const compactIfNeeded = (): void => {
    if (head >= COMPACT_HEAD_THRESHOLD && head * 2 >= tail) {
      const len = tail - head;
      for (let i = 0; i < len; i += 1) {
        buf[i] = buf[head + i];
      }
      buf.length = len;
      head = 0;
      tail = len;
    }
  };

  return {
    append(record) {
      buf[tail] = record;
      tail += 1;
      cachedView = null;
      if (isTerminalRootResponse(record, sessionId)) {
        pinnedTerminal = record;
      }
      if (retainedBytes !== undefined && record.kind === "frame") {
        newestFrameSeq = record.seq;
        const size = payloadBytes(record);
        sizes.set(record.seq, size);
        held += size;
      }
    },
    retain(onEvict) {
      const windowStartIndex = Math.max(head, tail - retainedRecords);
      const windowStartSeq = head < tail ? (buf[windowStartIndex]?.seq ?? Infinity) : Infinity;
      const pinPrefix = pinnedTerminal !== undefined && pinnedTerminal.seq < windowStartSeq;
      const tailCap = pinPrefix ? Math.max(1, retainedRecords - 1) : retainedRecords;
      while (tail - head > tailCap) {
        const evicted = buf[head];
        buf[head] = undefined;
        head += 1;
        cachedView = null;
        if (evicted !== undefined) { onEvict(evicted); }
        if (evicted?.kind === "frame" && sizes.has(evicted.seq)) {
          held -= sizes.get(evicted.seq) ?? 0;
          sizes.delete(evicted.seq);
        }
      }
      const nextPinned = pinPrefix ? pinnedTerminal : undefined;
      if (pinnedOutsideTail !== nextPinned) {
        pinnedOutsideTail = nextPinned;
        cachedView = null;
      }
      compactIfNeeded();

      if (retainedBytes !== undefined && head < tail) {
        const firstTailSeq = buf[head]?.seq ?? 0;
        if (oldestElideSeq < firstTailSeq) {
          oldestElideSeq = firstTailSeq;
        }
        for (; held > retainedBytes && oldestElideSeq < newestFrameSeq; oldestElideSeq += 1) {
          const index = head + (oldestElideSeq - firstTailSeq);
          const record = buf[index];
          if (record?.kind === "frame" && sizes.has(oldestElideSeq)) {
            buf[index] = elided(record);
            cachedView = null;
            held -= sizes.get(oldestElideSeq) ?? 0;
            sizes.delete(oldestElideSeq);
          }
        }
      }
    },
    minRetainedSeq() {
      if (head >= tail) { return 0; }
      const windowStartIndex = Math.max(head, tail - retainedRecords);
      return buf[windowStartIndex]?.seq ?? buf[head]?.seq ?? 0;
    },
    records() {
      if (cachedView === null) {
        const tailSlice = buf.slice(head, tail).filter((item): item is RawEvent => item !== undefined);
        cachedView = pinnedOutsideTail === undefined ? tailSlice : [pinnedOutsideTail, ...tailSlice];
        onView(cachedView);
      }
      return cachedView;
    },
    replayAfter(afterSeq, receive) {
      // Match the append-only log's first integer seq strictly above the
      // cursor. NaN has no successor and cannot advance a replay loop.
      const start = Math.floor(afterSeq) + 1;
      if (Number.isNaN(start)) { return; }
      let deliveredPinnedSeq = -1;
      const maybeDeliverPinned = (beforeSeq: number): boolean => {
        if (pinnedOutsideTail !== undefined
          && pinnedOutsideTail.seq > afterSeq
          && pinnedOutsideTail.seq > deliveredPinnedSeq
          && pinnedOutsideTail.seq < beforeSeq) {
          deliveredPinnedSeq = pinnedOutsideTail.seq;
          receive(pinnedOutsideTail);
          return true;
        }
        return false;
      };
      maybeDeliverPinned(Infinity);
      const tailBounds = (): { readonly firstSeq: number; readonly lastSeq: number } | null => {
        if (head >= tail) { return null; }
        const firstSeq = buf[head]?.seq;
        const lastSeq = buf[tail - 1]?.seq;
        return firstSeq === undefined || lastSeq === undefined ? null : { firstSeq, lastSeq };
      };
      for (let nextSeq = start; ; ) {
        const bounds = tailBounds();
        if (bounds === null) {
          maybeDeliverPinned(Infinity);
          break;
        }
        if (maybeDeliverPinned(bounds.firstSeq)) {
          continue;
        }
        if (nextSeq > bounds.lastSeq) {
          break;
        }
        if (nextSeq < bounds.firstSeq) {
          nextSeq = bounds.firstSeq;
        }
        const record = buf[head + (nextSeq - bounds.firstSeq)];
        nextSeq += 1;
        if (record !== undefined) {
          receive(record);
        }
      }
    },
  };
}
