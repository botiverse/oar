/* oxlint-disable import/max-dependencies -- Session assembly wires protocol, process lifetime and private readbacks. */
import { appendCleanupFailure, cleanupFailureReason } from "../../shared/executable/process-cleanup.js";
import { randomUUID } from "node:crypto";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { McpServer, RuntimeEventBody, SessionOptions, StartSession } from "../../contracts/session.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { checkMcpServerNames, isHttpMcpServer } from "../../shared/mcp-servers.js";
import { semverBelow } from "../../shared/semver.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { streamJsonSession } from "../../shared/stream-json/session.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { closeLineProcess } from "../../shared/executable/close.js";
import { qwenContextReadback } from "./context-usage.js";
import { launchQwen } from "./launch.js";
import { qwenControl, qwenPermissionDenial, qwenPermissionResponse } from "./control.js";
import { qwenApprovalRefusal, qwenNativeMemoryRefusal, qwenRefusedSessionOptions } from "./options.js";
import { initialQwenProjection, qwenProjectionProfile } from "./projection.js";
import { createStreamJsonApprovals } from "../../shared/stream-json/approvals.js";

/** Qwen's initialize is the in-memory SDK configuration channel, not its persistent mcp add command. */
export function qwenMcpConfig(servers: readonly McpServer[]): JsonRecord {
  checkMcpServerNames(servers);
  return Object.fromEntries(servers.map((server) => [server.name, isHttpMcpServer(server)
    ? { httpUrl: server.url, ...(server.headers === undefined ? {} : { headers: server.headers }) }
    : { command: server.command, args: server.args ?? [], ...(server.env === undefined ? {} : { env: server.env }) }]));
}

/** Only report the level the runtime says it applied; absent does not become a requested-value echo. */
export function qwenEffort(answer: JsonRecord, requested?: string): readonly RuntimeEventBody[] {
  const response = asRecord(asRecord(answer.response)?.response);
  const status = asRecord(response?.effort_status);
  if (requested !== undefined && (status?.effort !== requested || status.applied !== true || status.override !== null)) {
    throw new Error(`Qwen could not apply effort ${JSON.stringify(requested)}: ${JSON.stringify(status)}`);
  }
  return status?.applied === true && status.override === null && typeof status.effort === "string" ? [{ kind: "effort", effort: status.effort }] : [];
}

function qwenAppRequestResponse(approvals: SessionOptions["approvals"]): ((type: string, requestId: string, request: JsonRecord) => JsonRecord | null) | undefined {
  if (approvals === "decline") { return (type, requestId) => type === "can_use_tool" ? qwenPermissionDenial(requestId) : null; }
  if (approvals === undefined) { return (type, requestId, request) => type === "can_use_tool" ? qwenPermissionResponse(requestId, request) : null; }
  return undefined;
}

export const qwenSession: StartSession = withSessionCredentials(async (installation, options, credentials) => {
  if (installation.via !== "executable") { throw new Error("The Qwen session adapter needs an executable installation"); }
  refuseSessionOptions({ ...qwenRefusedSessionOptions, ...qwenNativeMemoryRefusal(installation.version), ...qwenApprovalRefusal(installation.version) }, options);
  const sessionId = options.resume ?? randomUUID();
  const servers = options.mcpServers ?? [];
  const mcpServers = qwenMcpConfig(servers);
  if (semverBelow(installation.version, "0.26.0") && servers.some((server) => isHttpMcpServer(server))) {
    throw new UnsupportedOptionError("mcpServers", `Qwen ${installation.version ?? "below 0.26.0"} does not support HTTP MCP servers; 0.26.0 or later is required`);
  }
  const child = await launchQwen(installation.command, sessionId, options, installation.version);
  const control = qwenControl(child, options.openReadbackTimeoutMs, credentials.redact);
  const context = qwenContextReadback(child);
  const appRequestResponse = qwenAppRequestResponse(options.approvals);
  let canReadContext = false;
  try {
    return await streamJsonSession(child, sessionId, credentials, {
      projection: qwenProjectionProfile, initial: initialQwenProjection(options.resume !== undefined),
      capabilities: {
        queue: { durable: false }, attribution: "attributed", images: false,
        ...(child.nativeMemory === undefined ? {} : { nativeMemory: child.nativeMemory }),
      },
      steer: false,
      userMessage: (text, inputId) => `${JSON.stringify({ type: "user", uuid: inputId ?? randomUUID(), session_id: sessionId, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "text", text }] } })}\n`,
      consume: (message) => control.consume(message) || context.consume(message),
      beforeRootResult: (kernel, state): Promise<void> | void => canReadContext && !state.abortRequested ? context.query(kernel) : undefined,
      ...(options.approvals === "host" ? { createApprovals: createStreamJsonApprovals("Qwen") } : {}),
      open: async (projection) => {
        // FIRST stdin frame must be initialize; a user frame first disables the control dispatcher.
        const answer = await control.request({ subtype: "initialize", mcpServers, ...(options.effort === undefined ? {} : { effort: options.effort }) }).catch((error: unknown) => {
          if (options.effort !== undefined) { throw new Error(`Qwen could not confirm effort ${JSON.stringify(options.effort)}: ${String(error)}`, { cause: error }); }
          throw error;
        });
        const native = asRecord(asRecord(answer.response)?.response);
        if (native?.session_id !== sessionId) { throw new Error(`Qwen initialized a different session: ${String(native?.session_id)}`); }
        canReadContext = asRecord(native.capabilities)?.can_get_context_usage === true;
        const events = qwenEffort(answer, options.effort);
        projection.report({ type: "control_response", native: answer, events });
      },
      exited: () => { control.end(); context.end(); }, disposing: () => { control.end(); context.end("disposed"); },
      ...(appRequestResponse === undefined ? {} : { appRequestResponse }),
      close: async (active) => { if (active) { child.kill(); await child.exited; } else { await closeLineProcess(child); } },
    });
  } catch (error) { await closeLineProcess(child); throw appendCleanupFailure(error, cleanupFailureReason(child.diagnostics().cleanup)); }
});
