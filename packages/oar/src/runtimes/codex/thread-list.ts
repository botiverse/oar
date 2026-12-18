import type { AvailableInstallation } from "../../contracts/installation.js";
import type { SessionOptions } from "../../contracts/session-options.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { asRecord } from "../../shared/json.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { startAppServerClient, type RpcOutcome } from "./app-server-client.js";

export type CodexThreadSortKey = "created_at" | "updated_at" | "recency_at" | "section_position";
export type CodexThreadSortDirection = "asc" | "desc";
export type CodexThreadSourceKind = "cli" | "vscode" | "exec" | "appServer" | "subAgent" | "subAgentReview" | "subAgentCompact" | "subAgentThreadSpawn" | "subAgentOther" | "unknown";

/** Native `thread/list` options, apart from the query's environment and deadline. */
export interface CodexThreadListOptions {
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
  readonly timeoutMs?: number;
  readonly env?: SessionOptions["env"];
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

const DEFAULT_TIMEOUT_MS = 15_000;

function nativeParams(options: CodexThreadListOptions | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options ?? {}).filter(([key]) => key !== "timeoutMs" && key !== "env"));
}

function isCursor(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function projectCodexThreadList(result: unknown): CodexThreadListPage {
  const root = asRecord(result);
  if (root === null || !Array.isArray(root.data) || !isCursor(root.nextCursor) || !isCursor(root.backwardsCursor)) {
    throw new TypeError("Codex thread/list returned an unexpected page");
  }
  const data: CodexNativeThread[] = [];
  for (const value of root.data) {
    const thread = asRecord(value);
    if (thread === null || typeof thread.id !== "string") {
      throw new TypeError("Codex thread/list returned a thread without an id");
    }
    data.push({ ...thread, id: thread.id });
  }
  const { nextCursor, backwardsCursor } = root;
  return { ...root, data, nextCursor, backwardsCursor };
}

function isEndpointUnavailable(error: unknown, outcome: RpcOutcome | undefined): boolean {
  if (outcome?.kind === "exited") { return false; }
  const native = outcome?.kind === "error" ? outcome.native : undefined;
  const message = typeof native?.message === "string" ? native.message : (error instanceof Error ? error.message : "");
  return native?.code === -32_601
    || /\bmethod not found\b/iu.test(message)
    || message.includes("unknown variant `thread/list`");
}

async function listThreads(installation: AvailableInstallation, options?: CodexThreadListOptions): Promise<CodexThreadListOutcome> {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const state: { inCall: boolean; aborted: boolean; outcome?: RpcOutcome } = { inCall: false, aborted: false };
  try {
    return await withQueryDeadline("Codex thread listing", options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, async (signal, own) => {
      signal.addEventListener("abort", () => { state.aborted = true; }, { once: true });
      const client = own(startAppServerClient(installation.command, options?.env, {}, undefined, { shutdown: "stdin" }));
      await client.request("initialize", {
        clientInfo: { name: "oar-thread-list", version: "0" },
        capabilities: { experimentalApi: true },
      });
      signal.throwIfAborted();
      client.notify("initialized", {});
      state.inCall = true;
      const result = await client.request("thread/list", nativeParams(options), (outcome) => { state.outcome = outcome; });
      return { kind: "ok", ...projectCodexThreadList(result) };
    });
  } catch (error) {
    if (error instanceof RangeError) { throw error; }
    if (state.inCall && !state.aborted && isEndpointUnavailable(error, state.outcome)) {
      return { kind: "unsupported", reason: "endpoint_unavailable" };
    }
    throw new Error("Failed to list Codex threads", { cause: error });
  }
}

/** List persisted Codex threads through native `thread/list`, without resuming them. */
export const experimentalCodexListThreads: (
  installation: AvailableInstallation,
  options?: CodexThreadListOptions,
) => Promise<CodexThreadListOutcome> = redactEnvQuery(listThreads);
