import { closeSync, openSync, writeSync } from "node:fs";
import type { RawEvent } from "./contracts/session.js";

// The oar-voyage/3 JSONL format (3: records carry the frame / request /
// response kinds and the `events` field): one JSON object per line,
// discriminated by `kind`. Line 1 is `header`; `record` wraps one RawEvent verbatim (no
// filtering or re-timestamping: human inputs are in the stream already, as
// request records); `end` is the last line; a log without it is a truncated
// capture. All timestamps are Unix epoch milliseconds on the same clock as
// `receivedAt`. The format is defined and owned by oar; other tools may
// consume it. Rejected response bodies carry a typed `code` since 2026-09-23;
// a log written before then has the prose `reason` only. The header carries
// the requested `effort` since 2026-09-29 (absent before, and when none was).

export const VOYAGE_FORMAT = "oar-voyage/3";

export interface VoyageHeader {
  readonly runtime: string;
  readonly model?: string;
  /** The reasoning-effort level the run requested (`SessionOptions.effort`); absent when none was. */
  readonly effort?: string;
  /** Requested native service tier; omitted means the runtime chooses. */
  readonly serviceTier?: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly startedAt: number;
  readonly recorder: string;
}

export function headerLine(header: VoyageHeader): string {
  return JSON.stringify({
    kind: "header",
    format: VOYAGE_FORMAT,
    runtime: header.runtime,
    ...(header.model === undefined ? {} : { model: header.model }),
    ...(header.effort === undefined ? {} : { effort: header.effort }),
    ...(header.serviceTier === undefined ? {} : { serviceTier: header.serviceTier }),
    cwd: header.cwd,
    sessionId: header.sessionId,
    startedAt: header.startedAt,
    recorder: header.recorder,
  });
}

export function recordLine(record: RawEvent): string {
  return JSON.stringify({ kind: "record", record });
}

export function endLine(at: number, reason: string): string {
  return JSON.stringify({ kind: "end", at, reason });
}

export interface VoyageRecorder {
  record(record: RawEvent): void;
  end(reason: string): void;
}

// Lines go through synchronous fd writes so their order, and everything
// written so far, survives a crashing process; `end` closes the file once.
export function openVoyage(path: string, header: VoyageHeader): VoyageRecorder {
  const fd = openSync(path, "w");
  let closed = false;
  const write = (line: string): void => {
    writeSync(fd, `${line}\n`);
  };
  try {
    write(headerLine(header));
  } catch (error) {
    closed = true;
    closeSync(fd);
    throw error;
  }
  return {
    record(record) {
      if (closed) { return; }
      write(recordLine(record));
    },
    end(reason) {
      if (closed) { return; }
      closed = true;
      try {
        write(endLine(Date.now(), reason));
      } finally {
        closeSync(fd);
      }
    },
  };
}
