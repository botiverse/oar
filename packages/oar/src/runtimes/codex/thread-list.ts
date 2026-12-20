import type { AvailableInstallation } from "../../contracts/installation.js";
import { asRecord } from "../../shared/json.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { queryCodexNative, type CodexNativeQueryOptions } from "./native-query.js";

export type CodexThreadSortKey = "created_at" | "updated_at" | "recency_at" | "section_position";
export type CodexThreadSortDirection = "asc" | "desc";
export type CodexThreadSourceKind = "cli" | "vscode" | "exec" | "appServer" | "subAgent" | "subAgentReview" | "subAgentCompact" | "subAgentThreadSpawn" | "subAgentOther" | "unknown";

/** Native `thread/list` options, apart from the query's environment and deadline. */
export interface CodexThreadListOptions extends CodexNativeQueryOptions {
  readonly currentAccountOnly?: boolean;
  readonly cursor?: string | null;
  readonly limit?: number | null;
  readonly includedThreadIds?: readonly string[] | null;
  readonly excludedThreadIds?: readonly string[] | null;
  readonly sortKey?: CodexThreadSortKey | null;
  readonly sortDirection?: CodexThreadSortDirection | null;
  readonly modelProviders?: readonly string[] | null;
  readonly sourceKinds?: readonly CodexThreadSourceKind[] | null;
  readonly originators?: readonly string[] | null;
  readonly archived?: boolean | null;
  readonly sectionId?: string | null;
  readonly cwd?: string | readonly string[] | null;
  /** Return indexed metadata without scanning JSONL rollouts for repairs. */
  readonly useStateDbOnly?: boolean;
  readonly searchTerm?: string | null;
}

/** A native history item. Unknown fields are retained verbatim. */
export interface CodexNativeItem {
  readonly id?: string;
  readonly type?: string;
  readonly [native: string]: unknown;
}

/** A native Codex turn, including paginated or fully hydrated items. */
export interface CodexNativeTurn {
  readonly id: string;
  readonly items?: readonly CodexNativeItem[];
  readonly status?: string;
  readonly [native: string]: unknown;
}

/** A native Codex thread. Unknown fields are retained as Codex adds them. */
export interface CodexNativeThread {
  readonly id: string;
  readonly sessionId?: string;
  readonly forkedFromId?: string | null;
  readonly parentThreadId?: string | null;
  readonly preview?: string;
  readonly cwd?: string;
  readonly name?: string | null;
  readonly model?: string | null;
  readonly modelProvider?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly turns?: readonly CodexNativeTurn[];
  readonly [native: string]: unknown;
}

/** One native `thread/list` page; cursors are opaque and not followed automatically. */
export interface CodexThreadListPage {
  readonly data: readonly CodexNativeThread[];
  readonly nextCursor: string | null;
  readonly backwardsCursor: string | null;
  readonly [native: string]: unknown;
}

export type CodexThreadListOutcome =
  | ({ readonly kind: "ok" } & CodexThreadListPage)
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" | "endpoint_unavailable" };

function nativeParams(options: CodexThreadListOptions | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options ?? {}).filter(([key]) => key !== "timeoutMs" && key !== "env"));
}

function isCursor(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function projectCodexNativeItem(value: unknown): CodexNativeItem {
  const item = asRecord(value);
  if (item === null) { throw new TypeError("Codex returned a non-object history item"); }
  return item;
}

export function projectCodexNativeTurn(value: unknown): CodexNativeTurn {
  const turn = asRecord(value);
  if (turn === null || typeof turn.id !== "string") {
    throw new TypeError("Codex returned a turn without an id");
  }
  if (turn.items === undefined) { return { ...turn, id: turn.id }; }
  if (!Array.isArray(turn.items)) { throw new TypeError("Codex returned invalid turn items"); }
  const items: CodexNativeItem[] = [];
  for (const itemValue of turn.items) {
    const item = asRecord(itemValue);
    if (item === null) { throw new TypeError("Codex returned a non-object turn item"); }
    items.push(item);
  }
  return { ...turn, id: turn.id, items };
}

export function projectCodexNativeThread(value: unknown): CodexNativeThread {
  const thread = asRecord(value);
  if (thread === null || typeof thread.id !== "string") {
    throw new TypeError("Codex returned a thread without an id");
  }
  if (thread.turns === undefined) { return { ...thread, id: thread.id }; }
  if (!Array.isArray(thread.turns)) { throw new TypeError("Codex returned invalid thread turns"); }
  return { ...thread, id: thread.id, turns: thread.turns.map(projectCodexNativeTurn) };
}

export function projectCodexThreadList(result: unknown): CodexThreadListPage {
  const root = asRecord(result);
  if (root === null || !Array.isArray(root.data) || !isCursor(root.nextCursor) || !isCursor(root.backwardsCursor)) {
    throw new TypeError("Codex thread/list returned an unexpected page");
  }
  const data = root.data.map(projectCodexNativeThread);
  const { nextCursor, backwardsCursor } = root;
  return { ...root, data, nextCursor, backwardsCursor };
}

async function listThreads(installation: AvailableInstallation, options?: CodexThreadListOptions): Promise<CodexThreadListOutcome> {
  const outcome = await queryCodexNative(installation, {
    method: "thread/list",
    params: nativeParams(options),
    timeoutName: "Codex thread listing",
    failureMessage: "Failed to list Codex threads",
  }, options, projectCodexThreadList);
  return outcome.kind === "ok" ? { ...outcome.value, kind: "ok" } : outcome;
}

/** List persisted Codex threads through native `thread/list`, without resuming them. */
export const experimentalCodexListThreads: (
  installation: AvailableInstallation,
  options?: CodexThreadListOptions,
) => Promise<CodexThreadListOutcome> = redactEnvQuery(listThreads);
