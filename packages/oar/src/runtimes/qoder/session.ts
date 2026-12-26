import { appendCleanupFailure, cleanupFailureReason } from "../../shared/executable/process-cleanup.js";
/* oxlint-disable import/max-dependencies -- Native transport, controls, projection and credential boundary. */
import { randomUUID } from "node:crypto";
import type { SessionOptions, StartSession } from "../../contracts/session.js";
import { ModelConfirmationError } from "../../contracts/model-confirmation-error.js";
import { closeLineProcess } from "../../shared/executable/close.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { streamJsonSession } from "../../shared/stream-json/session.js";
import { createStreamJsonApprovals } from "../../shared/stream-json/approvals.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import { qoderCompaction } from "./compaction.js";
import { qoderControl, qoderInitializeTimeoutMs, rememberQoderSecrets } from "./control.js";
import { launchQoder } from "./launch.js";
import { initialQoderProjection, qoderProjectionProfile } from "./projection.js";
import { qoderStartupError, qoderTerminationReason, qoderVersionInfo } from "./protocol.js";
import { qoderPermissionDenial, qoderPermissionResponse } from "./permission.js";
import { qoderNativeModelName } from "./list-models.js";

interface ConfirmationCatalog { readonly models: JsonRecord[]; readonly catalogSelectorIds?: readonly string[]; }

async function readModelCatalog(control: ReturnType<typeof qoderControl>, requested: string, reported: string | null, fetchStrategy: "cache" | "live", previous?: ConfirmationCatalog): Promise<ConfirmationCatalog> {
  const catalog = await control.request({ subtype: "get_models", fetchStrategy }).catch((error: unknown) => {
    throw new ModelConfirmationError(`Qoder could not read ${fetchStrategy} model catalog to confirm ${JSON.stringify(requested)}: ${String(error)}`, {
      requested, reported, ...(previous?.catalogSelectorIds === undefined ? {} : { catalogSelectorIds: previous.catalogSelectorIds }), cause: error,
    });
  });
  const payload = asRecord(asRecord(catalog.response)?.response);
  const models = asRecordList(payload?.models);
  const catalogSelectorIds = Array.isArray(payload?.models)
    ? models.flatMap(entry => typeof entry.value === "string" && entry.value.length > 0 ? [entry.value] : [])
    : previous?.catalogSelectorIds;
  return { models, ...(catalogSelectorIds === undefined ? {} : { catalogSelectorIds }) };
}

async function confirmModel(control: ReturnType<typeof qoderControl>, requested: string, reported: string | null, version: string): Promise<void> {
  let catalog = await readModelCatalog(control, requested, reported, "cache");
  let { models } = catalog;
  let selected = models.find(entry => entry.value === requested);
  if (qoderNativeModelName(selected, models, version) === undefined) {
    catalog = await readModelCatalog(control, requested, reported, "live", catalog);
    models = catalog.models;
    selected = models.find(entry => entry.value === requested);
  }
  const details = { requested, reported, ...(catalog.catalogSelectorIds === undefined ? {} : { catalogSelectorIds: catalog.catalogSelectorIds }) };
  if (selected === undefined) { throw new ModelConfirmationError(`Qoder model catalog did not contain requested selector ${JSON.stringify(requested)}`, details); }
  const resolvedId = qoderNativeModelName(selected, models, version);
  if (resolvedId === undefined) { throw new ModelConfirmationError(`Qoder model catalog did not provide a resolved name for ${JSON.stringify(requested)}; reported ${JSON.stringify(reported)}`, details); }
  if (resolvedId !== reported) {
    throw new ModelConfirmationError(`Qoder did not confirm model ${JSON.stringify(requested)}; reported ${JSON.stringify(reported)}, catalog resolved ${JSON.stringify(resolvedId)}`, details);
  }
}

function qoderAppRequestResponse(approvals: SessionOptions["approvals"]): ((type: string, requestId: string, request: JsonRecord) => JsonRecord | null) | undefined {
  if (approvals === "decline") { return (type, requestId) => type === "can_use_tool" ? qoderPermissionDenial(requestId) : null; }
  if (approvals === undefined) { return (type, requestId, request) => type === "can_use_tool" ? qoderPermissionResponse(requestId, request) : null; }
  return undefined;
}

export const qoderSession: StartSession = withSessionCredentials(async (installation, options, credentials) => {
  if (installation.via !== "executable") { throw new Error("Qoder requires its executable installation"); }
  const sessionId = options.resume ?? randomUUID();
  const child = await launchQoder(installation.command, sessionId, options, installation.version, undefined, credentials);
  const control = qoderControl(child, (value) => { rememberQoderSecrets(value, credentials.add); }, options.openReadbackTimeoutMs);
  const appRequestResponse = qoderAppRequestResponse(options.approvals);
  let model: string | null = null;
  try {
    return await streamJsonSession(child, sessionId, credentials, {
      compaction: { busyReason: "Wait until all Qoder input has finished before compacting", create: qoderCompaction, settledBy: "native_response",
        responseTo: message => message.type === "command_lifecycle" && (message.state === "completed" || message.state === "cancelled") && typeof message.command_uuid === "string" ? message.command_uuid : undefined },
      projection: qoderProjectionProfile, initial: initialQoderProjection(),
      capabilities: { queue: { durable: false }, attribution: "attributed", images: false },
      stopTask: (taskId) => ({ subtype: "stop_task", task_id: taskId }),
      steer: true, cancelQueuedCapability: "interrupt_cancel_queued_v1",
      userMessage: (text, inputId) => `${JSON.stringify({ type: "user", priority: "next", uuid: inputId ?? randomUUID(), session_id: sessionId,
        message: { role: "user", content: [{ type: "text", text }] } })}\n`,
      consume: (message) => {
        if (message.type === "system" && message.subtype === "init" && typeof message.model === "string") { model = message.model; }
        return control.consume(message);
      },
      open: async (projection) => {
        await control.request({ subtype: "initialize" }, options.openReadbackTimeoutMs ?? qoderInitializeTimeoutMs).catch((error: unknown) => { throw qoderStartupError(error, options.effort); });
        // Qoder reads --mcp-config during startup before initialize settles;
        // release any non-FIFO fallback file before the first turn runs.
        child.releaseMcpConfig?.();
        if (options.model !== undefined && (model !== options.model || qoderVersionInfo(child.qoderVersion).modelFormat === "provider")) {
          await confirmModel(control, options.model, model, child.qoderVersion);
        }
        const answer = await control.request({ subtype: "get_settings" }).catch((error: unknown) => {
          if (options.effort === undefined) { throw error; }
          throw new Error(`Qoder could not confirm effort ${JSON.stringify(options.effort)}: ${String(error)}`, { cause: error });
        });
        const applied = asRecord(asRecord(asRecord(answer.response)?.response)?.applied);
        const effort = typeof applied?.effort === "string" ? applied.effort : null;
        if (options.effort !== undefined && effort !== options.effort) { throw new Error(`Qoder did not confirm effort ${JSON.stringify(options.effort)}; reported ${JSON.stringify(effort)}`); }
        // Preserve the native reply envelope and applied readback, redacting all private configuration.
        const envelope = asRecord(answer.response);
        const payload = asRecord(envelope?.response);
        const redacted = Object.fromEntries(Object.keys(payload ?? {}).map((key) => [key, key === "applied" && effort !== null ? { effort } : "[redacted]"]));
        projection.report({ type: "control_response", native: { ...answer, response: { ...envelope, response: redacted } },
          events: effort === null ? [] : [{ kind: "effort", effort }] });
      },
      exited: control.end, disposing: control.end, exitReason: () => qoderTerminationReason(child),
      ...(options.approvals === "host" ? { createApprovals: createStreamJsonApprovals("Qoder") } : {}),
      ...(appRequestResponse === undefined ? {} : { appRequestResponse }),
      close: async (active) => { if (active) { child.kill(); await child.exited; } else { await closeLineProcess(child); } },
    });
  } catch (error) {
    control.end(); await closeLineProcess(child);
    throw appendCleanupFailure(error, cleanupFailureReason(child.diagnostics().cleanup));
  }
});
