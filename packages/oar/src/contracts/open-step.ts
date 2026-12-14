/** A local timing observation for one open. A successful RPC does not imply a successful open. */
export interface OpenStep {
  /** One-based within a single session() call, including any placement fallback. */
  readonly seq: number;
  readonly method: "prepare" | "initialize" | "authenticate" | "session/list" | "session/new" | "session/load" | "session/resume" | "session/fork" | "session/set_model" | "session/set_config_option" | "session/set_mode" | "extension";
  readonly durationMs: number;
  /** Configured budget. A startup gate may consume part of it before initialize. */
  readonly timeoutMs?: number;
  readonly outcome: "success" | "refused" | "cancelled" | "error" | "timed_out";
  readonly errorClass?: "process_exit" | "native_rpc" | "timeout" | "validation" | "unknown";
  /** One-based list page, including failed attempts. Contents only on a valid response. */
  readonly page?: number;
  readonly count?: number;
  readonly hasNextCursor?: boolean;
  /** Config RPC and additional confirmation wait, when an answer arrived and confirmation was required. */
  readonly rpcMs?: number;
  readonly confirmationMs?: number;
}
