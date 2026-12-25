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
  readonly approvalState: { readonly bind: (kernel: SessionKernel) => AcpApprovals; readonly request: AcpApprovals["request"]; readonly withdraw: AcpApprovals["withdraw"]; readonly clear: () => void; };
}

type ApprovalResponse = Awaited<ReturnType<AcpApprovals["request"]>>;
interface QueuedApproval { readonly request: RequestPermissionRequest; readonly resolve: (response: ApprovalResponse) => void; }
async function settleQueued(current: AcpApprovals, id: string, held: QueuedApproval): Promise<void> {
  held.resolve(await current.request(id, held.request));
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
  const queued = new Map<string, QueuedApproval>();
  const withdrawn = new Set<string>();
  const approvalState = {
    bind: (kernel: SessionKernel): AcpApprovals => {
      // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- Separate assignment keeps the returned reference explicit.
      if (approvals === undefined) {
        approvals = createAcpApprovals(kernel, {
          settled: recorder.settled, cancelled: recorder.cancelled, initialResolved: withdrawn,
          refuseOption: profile.refuseApprovalOption,
        });
        withdrawn.clear();
      }
      const current = approvals;
      for (const [id, held] of queued) { queued.delete(id); void settleQueued(current, id, held); }
      return current;
    },
    // oxlint-disable-next-line typescript/promise-function-async -- Queue insertion must happen synchronously before ACP can deliver cancellation.
    request: (id: string, request: RequestPermissionRequest): Promise<ApprovalResponse> => {
      if (approvals !== undefined) { return approvals.request(id, request); }
      withdrawn.delete(id);
      return new Promise<ApprovalResponse>(resolve => { queued.set(id, { request, resolve }); });
    },
    withdraw: (id: string, native?: RequestPermissionRequest): void => {
      if (approvals !== undefined) { approvals.withdraw(id, native); return; }
      const held = queued.get(id);
      if (held !== undefined) {
        queued.delete(id);
        withdrawn.add(id);
        recorder.cancelled(id, held.request);
        recorder.settled(id);
        held.resolve({ outcome: { outcome: "cancelled" } });
        return;
      }
      if (withdrawn.has(id) || native === undefined) { return; }
      withdrawn.add(id);
      recorder.cancelled(id, native);
      recorder.settled(id);
    },
    clear: (): void => {
      approvals?.clear();
      for (const [id, held] of queued) {
        queued.delete(id);
        withdrawn.add(id);
        recorder.cancelled(id, held.request);
        recorder.settled(id);
        held.resolve({ outcome: { outcome: "cancelled" } });
      }
    },
  };
  const hooks: AcpClientHooks = {
    ...(options.nativePermissions === undefined ? {} : { nativePermissions: options.nativePermissions }),
    ...(options.approvals === undefined ? {} : { approvals: options.approvals }),
    ...(options.approvals !== "host" ? {} : { /* oxlint-disable-next-line eslint/require-await -- This callback preserves the SDK's async request contract. */ approvalRequest: async (id: string, request: RequestPermissionRequest) => approvalState.request(id, request), approvalCancelled: (id: string, request?: RequestPermissionRequest) => { approvalState.withdraw(id, request); } }),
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
