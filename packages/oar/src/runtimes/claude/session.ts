/* oxlint-disable import/max-dependencies -- The adapter composes launch, readback and answering mechanisms. */
import { openClaudeModelRequests } from "./model-requests.js";
import { claudeCompaction, CLAUDE_COMPACTION_BUSY } from "./compaction.js";
import type { ResponseBody, StartSession } from "../../contracts/session.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import type { JsonRecord } from "../../shared/json.js";
import { streamJsonSession } from "../../shared/stream-json/session.js";
import { claudeOpenSettings } from "./open-settings.js";
import { CLAUDE_CONFIGURE_SINCE, validateClaudeLiveConfigure } from "./live-configure.js";
import { redactedClaudeEffortReport } from "./effort.js";
import { claudePermissionDenial, claudeQuestionReply, claudeUserQuestionRefusal } from "./user-questions.js";
import { closeLineProcess } from "../../shared/executable/close.js";
import { claudeContextBreakdownReader } from "./context-breakdown.js";
import { launchClaude } from "./launch.js";
import { claudeProjectionProfile, claudeUsageBaselined, initialClaudeProjection, resumedClaudeProjection, type ClaudeProjectionState } from "./projection.js";
import { claudeApprovalRefusal } from "./options.js";
import { createStreamJsonApprovals } from "../../shared/stream-json/approvals.js";
import { isStreamJsonQuestionTool } from "../../shared/user-question-prompt.js";
import { semverAtLeast } from "../../shared/semver.js";
import { McpElicitations } from "../../shared/mcp-elicitation.js";
import { claudeNativeControl, registerClaudeNativeSession, type ClaudeNativeControl } from "./native-session.js";

/** Decline unattended MCP elicitations as Claude's Agent SDK does when no handler is set; leave other control requests unanswered. */
export function claudeAppRequestResponse(type: string, requestId: string): {
  readonly type: "control_response";
  readonly response: { readonly subtype: "success"; readonly request_id: string; readonly response: { readonly action: "decline" } };
} | null {
  return type === "elicitation"
    ? { type: "control_response", response: { subtype: "success", request_id: requestId, response: { action: "decline" } } }
    : null;
}

/** Claude owns launch flags, private account/settings readbacks and usage baselines. */
export const claudeSession: StartSession = withSessionCredentials(async (installation, options, credentials) => {
  const liveConfigureSupported = installation.via === "executable" && semverAtLeast(installation.version, CLAUDE_CONFIGURE_SINCE);
  if (installation.via !== "executable") {
    throw new Error("The claude session adapter needs an executable installation");
  }
  refuseSessionOptions({ ...claudeUserQuestionRefusal(installation.version), ...claudeApprovalRefusal(installation.version) }, options);
  // A fork (SessionOptions.fork) runs under a new id OAR assigns, like a new session.
  const sessionId = options.fork === undefined ? options.resume ?? globalThis.crypto.randomUUID() : globalThis.crypto.randomUUID();
  const requests = await openClaudeModelRequests(sessionId, options, installation.version);
  const child = await launchClaude(installation.command, sessionId, options, requests?.setting).catch((error: unknown) => { requests?.remove(); throw error; });
  if (requests !== undefined) { child.onExit(requests.remove); }
  const readback = claudeOpenSettings(child, undefined, options.openReadbackTimeoutMs);
  const contextBreakdown = claudeContextBreakdownReader(child);
  const compaction = claudeCompaction(child);
  const elicitations = new McpElicitations(credentials.redactValue);
  const nativeControls: ClaudeNativeControl[] = [];
  const session = await streamJsonSession<ClaudeProjectionState>(child, sessionId, credentials, {
    projection: claudeProjectionProfile,
    elicitations,
    nativeControl: ({ kernel, child: nativeChild, busy }) => {
      const control = claudeNativeControl(kernel, nativeChild, busy, elicitations);
      nativeControls.push(control);
      return control;
    },
    initial: options.resume === undefined ? initialClaudeProjection : resumedClaudeProjection,
    capabilities: { queue: { durable: false }, attribution: "attributed", images: true },
    steer: true,
    stopTask: (taskId) => ({ subtype: "stop_task", task_id: taskId }),
    compaction: { busyReason: CLAUDE_COMPACTION_BUSY, create: compaction.create },
    ...(liveConfigureSupported ? { configureBusyReason: "Claude configure requires an idle session without an active turn, queued input, compaction, another configure or a native control request in progress" } : {}),
    cancelQueuedCapability: "interrupt_cancel_queued_v1",
    consume: (message) => {
      requests?.observe(message);
      return readback.consume(message) || contextBreakdown.consume(message) || compaction.consume(message);
    },
    ...(requests === undefined ? {} : { lastModelRequest: requests.read }),
    open: async (projection) => {
      try {
        const settingsAnswer = await readback.confirm(options, requests);
        // Both a plain resume (which Claude can otherwise resolve by --name title
        // to a different session's UUID) and a fork must run under sessionId.
        if (options.resume !== undefined) { await readback.confirmSessionId(sessionId, options); }
        if (options.resume !== undefined) {
          projection.replace(claudeUsageBaselined(projection.current(), await readback.usageBaseline()));
        }
        const effortReport = settingsAnswer === null ? null : redactedClaudeEffortReport(settingsAnswer);
        if (effortReport !== null) { projection.report(effortReport); }
      } finally { readback.opened(); }
    },
    ...(liveConfigureSupported ? {
      validateConfigure: validateClaudeLiveConfigure,
      configure: async ({ configuration, report }): Promise<ResponseBody> => {
        const result = await readback.configure(configuration, report);
        return result;
      },
    } : {}),
    exited: (code) => { elicitations.clear(); readback.exited(code); contextBreakdown.exited(); compaction.close(); },
    disposing: () => { elicitations.clear(); readback.disposing(); requests?.close(); contextBreakdown.exited(); compaction.close(); },
    contextBreakdown: contextBreakdown.read,
    ...(options.approvals === "host" ? { createApprovals: createStreamJsonApprovals("Claude") } : {}),
    close: async (active) => { if (active) { child.kill(); await child.exited; } else { await closeLineProcess(child); } },
    // Only unheld callbacks reach this fallback. With the stdio channel
    // enabled, an unreadable or unhandled question must settle as a denial.
    appRequestResponse: (type, requestId, request): JsonRecord | null => {
      if (type !== "can_use_tool" || (options.userQuestions === undefined && options.approvals === undefined)) {
        return claudeAppRequestResponse(type, requestId);
      }
      return isStreamJsonQuestionTool(request)
        ? claudeQuestionReply(requestId, request, { kind: "declined", reason: "OAR could not route this question to a host." })
        : claudePermissionDenial(requestId);
    },
    ...(options.userQuestions === "host" ? { questionReply: claudeQuestionReply } : {}),
  });
  if (requests !== undefined) {
    session.events((event) => { if (event.agentPath.length === 0 && event.kind === "turn_ended") { requests.ended(event.outcome); } });
  }
  const nativeControl = nativeControls[0];
  if (nativeControl !== undefined) { registerClaudeNativeSession(session, nativeControl.native); }
  return session;
});
