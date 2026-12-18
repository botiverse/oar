/* oxlint-disable import/max-dependencies, typescript/unbound-method -- Session state wires each ACP recorder and lifecycle component. */
import type { SessionOptions } from "../../contracts/session.js";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { AcpClientHooks } from "./client-app.js";
import { createAcpConfigUpdates } from "./config-updates.js";
import { createAcpNativeTurnTracker, type AcpNativeTurnTracker } from "./native-turns.js";
import type { AcpOpenObservers } from "./open-readiness.js";
import { createAcpOpening } from "./opening.js";
import { createUsageUpdateGate, type AcpSessionProfile } from "./profile.js";
import { createAcpRecorder } from "./records.js";
import { createAcpTerminalHost } from "./terminal.js";
import { createAcpTokenUsage } from "./token-usage.js";
import { createAcpApprovals, type AcpApprovals } from "./approvals.js";
import type { SessionKernel } from "../session-kernel.js";

/** Everything one ACP session records through, created before its process opens. */
export interface AcpSessionState extends AcpOpenObservers {
  readonly terminalHost: ReturnType<typeof createAcpTerminalHost>;
  readonly usageGate: ReturnType<typeof createUsageUpdateGate>;
  readonly tokenUsage: ReturnType<typeof createAcpTokenUsage>;
  readonly opening: ReturnType<typeof createAcpOpening>;
  readonly configUpdates: ReturnType<typeof createAcpConfigUpdates>;
  readonly recorder: ReturnType<typeof createAcpRecorder>;
  readonly hooks: AcpClientHooks;
  readonly nativeTurns: AcpNativeTurnTracker | undefined;
  readonly approvalState: { readonly bind: (kernel: SessionKernel) => AcpApprovals; };
}

export function createAcpSessionState(profile: AcpSessionProfile, options: SessionOptions, environment: NodeJS.ProcessEnv, associations?: Parameters<typeof createAcpRecorder>[3], agentPid?: () => number | undefined): AcpSessionState {
  const terminalHost = createAcpTerminalHost(options.cwd, environment, {
    shellCommand: profile.terminalShellCommand === true,
    ...(agentPid === undefined ? {} : { agentPid }),
  });
  // The recorder queues everything until the handshake reveals the session
  // id and the kernel can be bound (records.ts).
  const usageGate = createUsageUpdateGate();
  const nativeTurns = createAcpNativeTurnTracker(profile.nativeTurns);
  const tokenUsage = createAcpTokenUsage(profile, nativeTurns?.sentByOar);
  const opening = createAcpOpening();
  const configUpdates = createAcpConfigUpdates();
  const readiness = profile.openReadiness?.(options);
  const recorder = createAcpRecorder(usageGate, profile.attributeUpdate, tokenUsage, associations, profile.projectUpdate, profile.projectExtension, nativeTurns, profile);
  let approvals: AcpApprovals | undefined = undefined;
  const approvalState = { bind: (kernel: SessionKernel): AcpApprovals => {
    approvals ??= createAcpApprovals(kernel, recorder.settled);
    return approvals;
  } };
  const hooks: AcpClientHooks = {
    ...(options.nativePermissions === undefined ? {} : { nativePermissions: options.nativePermissions }),
    ...(options.approvals === undefined ? {} : { approvals: options.approvals }),
    ...(options.approvals !== "host" ? {} : { /* oxlint-disable-next-line eslint/require-await -- This callback preserves the SDK's async request contract. */ approvalRequest: async (id: string, request: RequestPermissionRequest) => {
      if (approvals === undefined) { throw new Error("approval handler is not ready"); }
      return approvals.request(id, request);
    }, approvalCancelled: (id: string) => { approvals?.withdraw(id); } }),
    update: (notification, receivedAt) => {
      recorder.update(notification, receivedAt);
      configUpdates.observe(notification);
    },
    extension: (method, params, receivedAt, afterOpen) => {
      readiness?.observe(method, params);
      recorder.extension(method, profile.redactExtensionNotification?.(method, params) ?? params, afterOpen ?? opening.afterOpen(params), receivedAt);
    },
    requested: (id, method, params, receivedAt) => {
      recorder.requested(id, method, params, receivedAt);
    },
    answered: (id, reply) => {
      recorder.answered(id, reply);
    },
    extensionNotifications: profile.extensionNotifications ?? [],
  };
  return { terminalHost, usageGate, tokenUsage, opening, configUpdates, readiness, recorder, hooks, nativeTurns, approvalState };
}
