import { RuntimeFailureError } from "../../contracts/runtime-failure-error.js";
import { acpErrorReason, rpcErrorCode, type AcpOpenFailureReader } from "../../shared/acp/failure.js";
import { asRecord } from "../../shared/json.js";

const INTERNAL_ERROR = -32_603;
const REASON_LIMIT = 1024;
/**
 * agy 1.5.29 and 1.5.30 when a session worker dies before answering. Which words depends on when:
 * during the worker's own startup, "Failed to start a Antigravity process for the session:
 * initialize: worker exited (code -32603)" (or without "for the session"); once it serves the
 * session, "The Antigravity process serving this session exited unexpectedly". Measured on
 * session/new, on session/resume, and on the session/list a resume confirms its saved cwd with
 * (it starts a worker of its own). Nothing more of the cause reaches ACP.
 */
const WORKER_EXITED = [
  /^Failed to start a Antigravity process(?: for the session)?: initialize: worker exited \(code -32603\)/u,
  /^The Antigravity process serving this session exited unexpectedly\b/u,
];
const OPEN_METHODS: ReadonlySet<unknown> = new Set(["session/new", "session/resume", "session/list"]);

/** The redacted native words, cut to a bound a host can show or store, never inside a surrogate pair. */
function boundedReason(text: string): string {
  if (text.length <= REASON_LIMIT) { return text; }
  const last = text.codePointAt(REASON_LIMIT - 1) ?? 0;
  return `${text.slice(0, last > 0xFF_FF ? REASON_LIMIT - 1 : REASON_LIMIT)}…`;
}

/**
 * The session worker exiting while a session opens or resumes is a runtime exit, not a missing
 * session. Only agy's own words are carried: OAR reads no private log and infers no signal or cause.
 */
export const antigravityOpenFailure: AcpOpenFailureReader = (error, step) => {
  if (step !== "open" || !(error instanceof Error) || rpcErrorCode(error) !== INTERNAL_ERROR) { return null; }
  const cause = asRecord(error.cause);
  if (!OPEN_METHODS.has(cause?.method) || !WORKER_EXITED.some((words) => words.test(error.message))) { return null; }
  return new RuntimeFailureError("runtime_exited", boundedReason(acpErrorReason(error)), { cause: error.cause });
};
