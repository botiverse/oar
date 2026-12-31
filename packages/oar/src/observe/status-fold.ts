import type { AgentStatus, QueryResult, RawEvent } from "../contracts/session.js";
import { reduceStatus } from "./agent-status.js";
import { cloneStatusValue, initialStatus, statusValue } from "./status-state.js";

function hasPinnedTerminalPrefix(records: readonly RawEvent[]): boolean {
  const first = records[0];
  const second = records[1];
  return first !== undefined
    && second !== undefined
    && first.kind === "response"
    && (first.body.kind === "exited" || first.body.kind === "released")
    && second.seq > first.seq + 1;
}

/**
 * Locate the first unconsumed index when `records` is a front-trimmed view of
 * the same monotonic stream (`SessionOptions.retainedRecords`), or return null
 * when `records` is a new/reset/truncated log that requires restarting from
 * `initialStatus`.
 */
function frontTrimmedResume(records: readonly RawEvent[], lastSeq: number): { readonly foldPinnedFirst: boolean; readonly startIndex: number } | null {
  if (lastSeq < 0 || records.length === 0) {
    return null;
  }
  const pinnedPrefix = hasPinnedTerminalPrefix(records);
  const tailStart = pinnedPrefix ? 1 : 0;
  const firstTail = records[tailStart];
  const lastTail = records.at(-1);
  if (firstTail === undefined || lastTail === undefined) {
    return null;
  }
  if (!pinnedPrefix && firstTail.seq <= 0) {
    return null;
  }
  const tailLength = records.length - tailStart;
  if (lastTail.seq < lastSeq || lastTail.seq - firstTail.seq + 1 !== tailLength) {
    return null;
  }
  if (firstTail.seq <= lastSeq && records[tailStart + (lastSeq - firstTail.seq)]?.seq !== lastSeq) {
    return null;
  }
  const foldPinnedFirst = pinnedPrefix && (records[0]?.seq ?? -1) > lastSeq;
  if (lastSeq >= lastTail.seq) {
    return { foldPinnedFirst, startIndex: records.length };
  }
  const startIndex = firstTail.seq <= lastSeq + 1
    ? tailStart + (lastSeq + 1 - firstTail.seq)
    : tailStart;
  return { foldPinnedFirst, startIndex };
}

/**
 * Internal to OAR (not exported from `observe`): `statusOf` for the log a
 * session kernel owns, folding only the records appended since the last call.
 *
 * Continues incrementally across both append-only growth (`retainedBytes`
 * in-place elision) and front-trimming (`retainedRecords` suffix views, with or
 * without a pinned terminal `exited` / `released` prefix). Restarts from
 * `initialStatus` when given a reset stream starting at `seq 0`, a truncated
 * tail whose final `seq` moved backward, or a non-dense rewrite.
 */
function snapshot(value: QueryResult<AgentStatus>): QueryResult<AgentStatus> {
  return { value: cloneStatusValue(value.value), seq: value.seq };
}

export function createStatusFold(sessionId?: string): (records: readonly RawEvent[]) => QueryResult<AgentStatus> {
  let log: readonly RawEvent[] | undefined = undefined;
  let state = initialStatus;
  let consumed = 0;
  let seq = -1;
  let result: QueryResult<AgentStatus> = { value: statusValue(initialStatus), seq: -1 };
  return (records) => {
    if (records === log && consumed <= records.length && (consumed === 0 || records[consumed - 1]?.seq === seq)) {
      if (consumed === records.length) { return snapshot(result); }
      for (let record = records[consumed]; record !== undefined; record = records[consumed]) {
        state = reduceStatus(state, record, sessionId);
        seq = record.seq;
        consumed += 1;
      }
      result = { value: statusValue(state), seq };
      return snapshot(result);
    }

    const resumed = frontTrimmedResume(records, seq);
    if (resumed !== null) {
      log = records;
      if (resumed.foldPinnedFirst && records[0] !== undefined) {
        state = reduceStatus(state, records[0], sessionId);
        seq = records[0].seq;
      }
      consumed = resumed.startIndex;
      if (consumed === records.length) {
        result = { value: statusValue(state), seq };
        return snapshot(result);
      }
      for (let record = records[consumed]; record !== undefined; record = records[consumed]) {
        state = reduceStatus(state, record, sessionId);
        seq = record.seq;
        consumed += 1;
      }
      result = { value: statusValue(state), seq };
      return snapshot(result);
    }

    log = records;
    state = initialStatus;
    consumed = 0;
    seq = -1;
    result = { value: statusValue(initialStatus), seq: -1 };
    if (records.length === 0) { return snapshot(result); }
    for (let record = records[consumed]; record !== undefined; record = records[consumed]) {
      state = reduceStatus(state, record, sessionId);
      seq = record.seq;
      consumed += 1;
    }
    result = { value: statusValue(state), seq };
    return snapshot(result);
  };
}
