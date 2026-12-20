import type { AvailableInstallation } from "../../contracts/installation.js";
import type { SessionOptions } from "../../contracts/session-options.js";
import { assertQueryTimeout, withQueryDeadline } from "../../shared/executable/query.js";
import type { JsonRecord } from "../../shared/json.js";
import { startAppServerClient, type RpcOutcome } from "./app-server-client.js";

export interface CodexNativeQueryOptions {
  readonly timeoutMs?: number;
  readonly env?: SessionOptions["env"];
}

export type CodexNativeQueryOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" | "endpoint_unavailable" };

interface CodexNativeQuery {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly timeoutName: string;
  readonly failureMessage: string;
}

function isEndpointUnavailable(query: CodexNativeQuery, error: unknown, outcome: RpcOutcome | undefined): boolean {
  if (outcome?.kind === "exited") { return false; }
  const native = outcome?.kind === "error" ? outcome.native : undefined;
  const message = typeof native?.message === "string" ? native.message : (error instanceof Error ? error.message : "");
  return native?.code === -32_601
    || /\bmethod not found\b/iu.test(message)
    || message.includes(`unknown variant \`${query.method}\``);
}

export async function queryCodexNative<T>(
  installation: AvailableInstallation,
  query: CodexNativeQuery,
  options: CodexNativeQueryOptions | undefined,
  project: (result: JsonRecord) => T,
): Promise<CodexNativeQueryOutcome<T>> {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  assertQueryTimeout(timeoutMs);
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "unsupported_installation" };
  }
  const state: { inCall: boolean; aborted: boolean; outcome?: RpcOutcome } = { inCall: false, aborted: false };
  try {
    return await withQueryDeadline(query.timeoutName, timeoutMs, async (signal, own) => {
      signal.addEventListener("abort", () => { state.aborted = true; }, { once: true });
      const client = own(startAppServerClient(installation.command, options?.env, {}, undefined, { shutdown: "stdin" }));
      await client.request("initialize", {
        clientInfo: { name: "oar-native-query", version: "0" },
        capabilities: { experimentalApi: true },
      });
      signal.throwIfAborted();
      client.notify("initialized", {});
      state.inCall = true;
      const result = await client.request(query.method, query.params, (outcome) => { state.outcome = outcome; });
      return { kind: "ok", value: project(result) };
    });
  } catch (error) {
    if (error instanceof RangeError) { throw error; }
    if (state.inCall && !state.aborted && isEndpointUnavailable(query, error, state.outcome)) {
      return { kind: "unsupported", reason: "endpoint_unavailable" };
    }
    throw new Error(query.failureMessage, { cause: error });
  }
}
