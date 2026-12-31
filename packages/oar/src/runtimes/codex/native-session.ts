import type { ControlResult, Session } from "../../contracts/session.js";
import type { JsonRecord } from "../../shared/json.js";
import { snapshotNativeRequest } from "../../shared/native-request.js";
import type { McpElicitationControl } from "../../shared/mcp-elicitation.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import type { AppServerClient } from "./app-server-client.js";
import { codexControlRefusal } from "./refusal.js";
import { rpcControl } from "./rpc-control.js";

/** A connection-bound native Codex JSON-RPC channel. */
export interface CodexNativeSession extends McpElicitationControl {
  /** Send one native method on the live session and retain its request and response. */
  request(method: string, params?: JsonRecord): Promise<ControlResult>;
}

const codexNativeRegistry = new WeakMap<Session, CodexNativeSession>();

/** Access the native channel of an open Codex session, or null for another runtime. */
export function experimentalCodexNative(session: Session): CodexNativeSession | null {
  return codexNativeRegistry.get(session) ?? null;
}

/** Bind an open Codex session to its existing app-server connection and record stream. */
export function registerCodexNativeSession(session: Session, kernel: SessionKernel, client: AppServerClient, elicitations: McpElicitationControl): void {
  codexNativeRegistry.set(session, {
    setMcpElicitationHandler: handler => { elicitations.setMcpElicitationHandler(handler); },
    request: async (method: string, params?: JsonRecord): Promise<ControlResult> => {
      if (typeof method !== "string" || method.trim().length === 0) { throw new Error("method must not be empty"); }
      const { recorded, wire } = snapshotNativeRequest(params, "params");
      const result = await rpcControl(kernel, client, {
        body: { kind: "native", type: method, native: recorded },
        gate: () => null,
        method,
        params: () => wire,
        onReply: (native) => ({ kind: "accepted", native }),
        onError: (message, native) => codexControlRefusal(message, native),
      });
      return result;
    },
  });
}
