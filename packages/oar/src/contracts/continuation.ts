import type { Cursor, SessionGraph } from "./records.js";
import type { SessionCapabilities } from "./session.js";

/** The only handoff format currently understood by OAR. */
export type ContinuationHandoffVersion = 1;

/** A host's explicit choice for what a new worker may do with a handoff. */
export type ContinuationNextAction =
  | { readonly kind: "resume" }
  | { readonly kind: "reject"; readonly code: ContinuationRejectionCode; readonly reason: string };

/** Why a handoff cannot be accepted by the worker that inspected it. */
export type ContinuationRejectionCode =
  | "invalid"
  | "runtime_mismatch"
  | "session_mismatch"
  | "cwd_mismatch"
  | "stale_cursor"
  | "unsupported";

/** Provider-independent facts a host can persist for a later worker. */
export interface ContinuationHandoff {
  readonly version: ContinuationHandoffVersion;
  readonly runtimeId: string;
  readonly cwd: string;
  readonly sessionId: string;
  /** Distinguishes this OAR stream from the fresh stream created by resume. */
  readonly streamId: string;
  readonly cursor: Cursor;
  readonly model: string | null;
  readonly effort: string | null;
  readonly graph: SessionGraph;
  readonly capabilities: SessionCapabilities;
  readonly lastObserved: {
    readonly seq: number;
    readonly status: "idle" | "running" | "released" | "exited";
  };
  readonly next: ContinuationNextAction;
}

/** Facts available to a worker before it attempts a native resume. */
export interface ContinuationValidationContext {
  readonly runtimeId?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  /** First record still available in the host's persisted stream. */
  readonly retainedFromSeq?: number;
  /** Last record available in the host's persisted stream. */
  readonly lastSeq?: number;
}

export type ContinuationValidation =
  | { readonly kind: "accepted"; readonly handoff: ContinuationHandoff }
  | { readonly kind: "rejected"; readonly code: ContinuationRejectionCode; readonly reason: string };
