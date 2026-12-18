import type { AvailableInstallation } from "../../contracts/installation.js";
import { asRecord } from "../../shared/json.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { queryCodexNative, type CodexNativeQueryOptions } from "./native-query.js";
import { projectCodexNativeItem, type CodexNativeItem, type CodexThreadSortDirection } from "./thread-list.js";

export interface CodexThreadItemAnchor {
  readonly type: "item";
  readonly itemId: string;
}

export type CodexThreadItemCursor = string | CodexThreadItemAnchor;

/** Native `thread/items/list` options, apart from the query's environment and deadline. */
export interface CodexThreadItemListOptions extends CodexNativeQueryOptions {
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly cursor?: CodexThreadItemCursor | null;
  readonly limit?: number | null;
  readonly sortDirection?: CodexThreadSortDirection | null;
  /** Native per-item output deferral options for a single turn. */
  readonly deferOutput?: Readonly<Record<string, unknown>> | null;
}

/** One native history item and the turn that contains it. */
export interface CodexNativeItemEntry {
  readonly turnId: string;
  readonly item: CodexNativeItem;
  readonly startedAtMs?: number | null;
  readonly completedAtMs?: number | null;
  readonly [native: string]: unknown;
}

/** One native item page; cursors are opaque and not followed automatically. */
export interface CodexThreadItemListPage {
  readonly data: readonly CodexNativeItemEntry[];
  readonly nextCursor: string | null;
  readonly backwardsCursor: string | null;
  readonly [native: string]: unknown;
}

export type CodexThreadItemListOutcome =
  | ({ readonly kind: "ok" } & CodexThreadItemListPage)
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" | "endpoint_unavailable" };

function isCursor(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function projectCodexNativeItemEntry(value: unknown): CodexNativeItemEntry {
  const entry = asRecord(value);
  if (entry === null || typeof entry.turnId !== "string" || entry.item === undefined) {
    throw new TypeError("Codex thread/items/list returned an invalid item entry");
  }
  return { ...entry, turnId: entry.turnId, item: projectCodexNativeItem(entry.item) };
}

function projectCodexThreadItemList(result: unknown): CodexThreadItemListPage {
  const root = asRecord(result);
  if (root === null || !Array.isArray(root.data) || !isCursor(root.nextCursor) || !isCursor(root.backwardsCursor)) {
    throw new TypeError("Codex thread/items/list returned an unexpected page");
  }
  const data = root.data.map(projectCodexNativeItemEntry);
  const { nextCursor, backwardsCursor } = root;
  return { ...root, data, nextCursor, backwardsCursor };
}

async function listThreadItems(installation: AvailableInstallation, options: CodexThreadItemListOptions): Promise<CodexThreadItemListOutcome> {
  if (options.threadId.trim().length === 0) { throw new Error("threadId must not be empty"); }
  if (typeof options.turnId === "string" && options.turnId.trim().length === 0) { throw new Error("turnId must not be empty"); }
  if (typeof options.cursor === "object" && options.cursor !== null && (options.turnId === undefined || options.turnId === null)) {
    throw new Error("item anchor requires turnId");
  }
  const outcome = await queryCodexNative(installation, {
    method: "thread/items/list",
    params: {
      threadId: options.threadId,
      ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.sortDirection === undefined ? {} : { sortDirection: options.sortDirection }),
      ...(options.deferOutput === undefined ? {} : { deferOutput: options.deferOutput }),
    },
    timeoutName: "Codex thread item listing",
    failureMessage: "Failed to list Codex thread items",
  }, options, projectCodexThreadItemList);
  return outcome.kind === "ok" ? { ...outcome.value, kind: "ok" } : outcome;
}

/** Page native items across a Codex thread or one turn through `thread/items/list`, without resuming it. */
export const experimentalCodexListThreadItems: (
  installation: AvailableInstallation,
  options: CodexThreadItemListOptions,
) => Promise<CodexThreadItemListOutcome> = redactEnvQuery(listThreadItems);
