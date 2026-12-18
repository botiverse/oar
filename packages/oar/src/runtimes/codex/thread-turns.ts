import type { AvailableInstallation } from "../../contracts/installation.js";
import { asRecord } from "../../shared/json.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { queryCodexNative, type CodexNativeQueryOptions } from "./native-query.js";
import { projectCodexNativeTurn, type CodexNativeTurn, type CodexThreadSortDirection } from "./thread-list.js";

export type CodexThreadTurnItemsView = "notLoaded" | "summary" | "full";

/** Native `thread/turns/list` options, apart from the query's environment and deadline. */
export interface CodexThreadTurnListOptions extends CodexNativeQueryOptions {
  readonly threadId: string;
  readonly cursor?: string | null;
  readonly limit?: number | null;
  readonly sortDirection?: CodexThreadSortDirection | null;
  /** Native item detail per turn; defaults to summary. */
  readonly itemsView?: CodexThreadTurnItemsView | null;
}

/** One native turn page; cursors are opaque and not followed automatically. */
export interface CodexThreadTurnListPage {
  readonly data: readonly CodexNativeTurn[];
  readonly nextCursor: string | null;
  readonly backwardsCursor: string | null;
  readonly [native: string]: unknown;
}

export type CodexThreadTurnListOutcome =
  | ({ readonly kind: "ok" } & CodexThreadTurnListPage)
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" | "endpoint_unavailable" };

function isCursor(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function projectCodexThreadTurnList(result: unknown): CodexThreadTurnListPage {
  const root = asRecord(result);
  if (root === null || !Array.isArray(root.data) || !isCursor(root.nextCursor) || !isCursor(root.backwardsCursor)) {
    throw new TypeError("Codex thread/turns/list returned an unexpected page");
  }
  const data = root.data.map(projectCodexNativeTurn);
  const { nextCursor, backwardsCursor } = root;
  return { ...root, data, nextCursor, backwardsCursor };
}

async function listThreadTurns(installation: AvailableInstallation, options: CodexThreadTurnListOptions): Promise<CodexThreadTurnListOutcome> {
  if (options.threadId.trim().length === 0) { throw new Error("threadId must not be empty"); }
  const outcome = await queryCodexNative(installation, {
    method: "thread/turns/list",
    params: {
      threadId: options.threadId,
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.sortDirection === undefined ? {} : { sortDirection: options.sortDirection }),
      ...(options.itemsView === undefined ? {} : { itemsView: options.itemsView }),
    },
    timeoutName: "Codex thread turn listing",
    failureMessage: "Failed to list Codex thread turns",
  }, options, projectCodexThreadTurnList);
  return outcome.kind === "ok" ? { ...outcome.value, kind: "ok" } : outcome;
}

/** Page one Codex thread's native turns through `thread/turns/list`, without resuming it. */
export const experimentalCodexListThreadTurns: (
  installation: AvailableInstallation,
  options: CodexThreadTurnListOptions,
) => Promise<CodexThreadTurnListOutcome> = redactEnvQuery(listThreadTurns);
