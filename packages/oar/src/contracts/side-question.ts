import type { AvailableInstallation } from "./installation.js";
import type { SessionOptions } from "./session-options.js";
import type { TokenTotals } from "./records.js";

export interface SideQuestionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly question: string;
  readonly env?: SessionOptions["env"];
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * How a side question ended. `usage` is the main-loop token usage the runtime
 * reported for this fork's own request, on either outcome; it is absent when
 * no result is attributed to the fork or that result carries no usage.
 * `failed.reason` is for people.
 */
export type SideQuestionResult =
  | { readonly kind: "ok"; readonly answer: string; readonly usage?: TokenTotals }
  | { readonly kind: "failed"; readonly reason: string; readonly usage?: TokenTotals };

/**
 * Ask once from a discarded native fork. Administrator policy remains in force.
 * Invalid options and unsupported installations throw; `signal` rejects with
 * its reason and `timeoutMs` with a `TimeoutError`.
 */
export type AskSideQuestion = (installation: AvailableInstallation, options: SideQuestionOptions) => Promise<SideQuestionResult>;
