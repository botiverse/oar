import type { AgentStatus, QueryResult, RawEvent } from "../contracts/session.js";
import { reduceStatus } from "./agent-status.js";
import { initialStatus, statusValue } from "./status-state.js";

/**
 * `statusOf` for one session's growing log, folding only the records appended
 * since the last call. The checkpoint holds for the same log array only:
 * the kernel's `records()` is that array, append-only with dense `seq`
 * (session-kernel.ts). Retention rewrites old frames in that array but keeps
 * their kind, envelope and every field the fold reads (event kinds, ids, tool
 * names, outcomes), so the checkpoint stays valid across it. Anything else
 * starts over: another array (a reset, or an adapter that copies its log), a
 * shorter one, or a different record at the last consumed position.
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
