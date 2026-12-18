import type { AvailableInstallation } from "../../contracts/installation.js";
import { asRecord } from "../../shared/json.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { queryCodexNative, type CodexNativeQueryOptions } from "./native-query.js";
import { projectCodexNativeThread, type CodexNativeThread } from "./thread-list.js";

/** Native `thread/read` options, apart from the query's environment and deadline. */
export interface CodexThreadReadOptions extends CodexNativeQueryOptions {
  readonly threadId: string;
  /** Include native turns and items from rollout history; defaults to false. */
  readonly includeTurns?: boolean;
}

export type CodexThreadReadOutcome =
  | { readonly kind: "ok"; readonly thread: CodexNativeThread }
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" | "endpoint_unavailable" };

function projectCodexThreadRead(result: unknown): CodexNativeThread {
  const thread = asRecord(result)?.thread;
  if (thread === undefined) { throw new TypeError("Codex thread/read returned no thread"); }
  return projectCodexNativeThread(thread);
}

async function readThread(installation: AvailableInstallation, options: CodexThreadReadOptions): Promise<CodexThreadReadOutcome> {
  if (options.threadId.trim().length === 0) { throw new Error("threadId must not be empty"); }
  const outcome = await queryCodexNative(installation, {
    method: "thread/read",
    params: {
      threadId: options.threadId,
      ...(options.includeTurns === undefined ? {} : { includeTurns: options.includeTurns }),
    },
    timeoutName: "Codex thread read",
    failureMessage: "Failed to read Codex thread",
  }, options, projectCodexThreadRead);
  return outcome.kind === "ok" ? { kind: "ok", thread: outcome.value } : outcome;
}

/** Read one persisted Codex thread through native `thread/read`, without resuming it. */
export const experimentalCodexReadThread: (
  installation: AvailableInstallation,
  options: CodexThreadReadOptions,
) => Promise<CodexThreadReadOutcome> = redactEnvQuery(readThread);
