import type { AgentStatus, QueryResult, RawEvent } from "../contracts/session.js";
import { reduceStatus } from "./agent-status.js";
import { initialStatus, statusValue } from "./status-state.js";

/**
 * Internal to OAR (not exported from `observe`): `statusOf` for the log a
 * session kernel owns, folding only the records appended since the last call.
 *
 * It relies on that log's contract (session-kernel.ts): `records()` returns
 * the same array every time, records are only appended, `seq` is dense, and
 * retention rewrites old frames in place but keeps their seq, kind, envelope
 * and every field the status reducer reads (event kinds, ids, tool names,
 * outcomes).
 *
 * It starts over when it is given another array, an array shorter than what
 * it consumed, or one whose record at the last consumed index has another
 * seq. Any other in-place rewrite (an earlier record, or the last one with
 * its seq kept) is not detected. Do not use it for logs outside that contract.
 */
export function createStatusFold(sessionId?: string): (records: readonly RawEvent[]) => QueryResult<AgentStatus> {
  let log: readonly RawEvent[] | undefined = undefined;
  let state = initialStatus;
  let consumed = 0;
  let seq = -1;
  let result: QueryResult<AgentStatus> = { value: statusValue(initialStatus), seq: -1 };
  return (records) => {
    if (records !== log || consumed > records.length || (consumed > 0 && records[consumed - 1]?.seq !== seq)) {
      log = records;
      state = initialStatus;
      consumed = 0;
      seq = -1;
      result = { value: statusValue(initialStatus), seq: -1 };
    }
    if (consumed === records.length) { return result; }
    for (let record = records[consumed]; record !== undefined; record = records[consumed]) {
      state = reduceStatus(state, record, sessionId);
      seq = record.seq;
      consumed += 1;
    }
    result = { value: statusValue(state), seq };
    return result;
  };
}
