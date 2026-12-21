import { expect, test, vi } from "vitest";
import type { MspClient, MspRpcOutcome } from "../../packages/oar/src/runtimes/muse/msp-client.js";
import { createMuseApprovals } from "../../packages/oar/src/runtimes/muse/approvals.js";
import { applyMuseOpenSettings } from "../../packages/oar/src/runtimes/muse/open-apply.js";
import { museOpenReadback } from "../../packages/oar/src/runtimes/muse/options.js";
import type { JsonRecord } from "../../packages/oar/src/shared/json.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";

const sessionId = "019a0000-0000-7000-8000-000000000001";
const approval = {
  approvalId: "app-1",
  turnId: "turn-1",
  currentRequirementId: { approvalId: "app-1", sourceIndex: 0 },
  availableChoices: [
    { choiceId: "allow", decision: "approved", scope: "once" },
    { choiceId: "deny", decision: "denied", scope: "once" },
  ],
};

function stubMspRequest(request: MspClient["request"]): MspClient {
  return {
    spawned: Promise.resolve(),
    exited: Promise.resolve(0),
    rootPid: () => undefined,
    observeCancellation: async () => { throw new Error("unused"); },
    request,
    notify: () => {},
    respond: () => {},
    handle: () => {},
    mark: () => {},
    onExit: () => {},
    close: async () => {},
    kill: () => {},
    resources: async () => null,
  };
}

function createSettledRaceHarness() {
  const kernel = createSessionKernel(sessionId);
  const request = kernel.request("toApp", { kind: "native", type: "approval/request", native: approval });
  const rpc = Promise.withResolvers<JsonRecord>();
  let settledHook: ((outcome: MspRpcOutcome) => void) | undefined = undefined;
  const secondCalls: ReturnType<ReturnType<typeof createMuseApprovals>["answerHost"]>[] = [];
  const handler = createMuseApprovals({
    request: async (_method, _params, onSettled) => { settledHook = onSettled; return rpc.promise; },
  }, sessionId, false, () => () => {}, {
    host: true,
    answered: (requestId, native) => {
      secondCalls.push(handler.answerHost(requestId, { kind: "reject" }));
      return kernel.respond(requestId, { kind: "answered", native });
    },
  });
  handler.hold(request.id, approval);
  return {
    requestId: request.id,
    handler,
    secondCalls,
    settleAccepted: () => {
      settledHook?.({ kind: "result", result: { status: "accepted", terminal: true } });
      rpc.resolve({ status: "accepted", terminal: true });
    },
  };
}

test("second answerApproval during onSettled window returns already_resolved instead of stealing first answer", async () => {
  const harness = createSettledRaceHarness();
  const firstPromise = harness.handler.answerHost(harness.requestId, { kind: "allow_once" });
  await Promise.resolve();
  await Promise.resolve();
  harness.settleAccepted();
  const [first, second] = await Promise.all([firstPromise, harness.secondCalls[0]]);
  expect(first).toMatchObject({ kind: "answered", native: { params: { choiceId: "allow" } } });
  expect(second).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("in-flight approval/decide RPC error after withdrawal returns already_resolved", async () => {
  const rpc = Promise.withResolvers<JsonRecord>();
  const handler = createMuseApprovals({ request: async () => rpc.promise }, sessionId, false, () => () => {}, { host: true });
  handler.hold("req-withdrawn", approval);
  const answering = handler.answerHost("req-withdrawn", { kind: "allow_once" });
  await Promise.resolve();
  await Promise.resolve();
  handler.clear(sessionId);
  rpc.reject(new Error("approval already resolved"));
  expect(await answering).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("refused approval/decide clears commandId so a later approval/resolved still withdraws the pending request", async () => {
  const sentCommandIds: string[] = [];
  const handler = createMuseApprovals({
    request: async (_method, params) => {
      if (typeof params?.commandId === "string") { sentCommandIds.push(params.commandId); }
      return { status: "rejected" };
    },
  }, sessionId, false, () => () => {}, { host: true });
  handler.hold("req-refused", approval);
  expect(await handler.answerHost("req-refused", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "error" });
  expect(sentCommandIds).toHaveLength(1);
  expect(handler.resolved({ approvalId: "app-1", decidedByCommandId: sentCommandIds[0] })).toEqual(["req-refused"]);
  expect(await handler.answerHost("req-refused", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("decline/inherit automatic selection chooses only one-time denials while unattended default keeps session grants", () => {
  const request = vi.fn(async () => ({ status: "accepted", terminal: true }));
  const declineHandler = createMuseApprovals({ request }, sessionId, true, () => () => {});
  const chosenOnce = declineHandler.answer({
    ...approval,
    availableChoices: [
      { choiceId: "deny-session", decision: "denied", scope: "session" },
      { choiceId: "deny-once", decision: "denied", scope: "once" },
    ],
  });
  expect(chosenOnce).toMatchObject({ method: "approval/decide", params: { choiceId: "deny-once" } });

  const sessionOnly = declineHandler.answer({
    ...approval,
    availableChoices: [{ choiceId: "deny-session", decision: "denied", scope: "session" }],
  });
  expect(sessionOnly).toMatchObject({ method: "turn/interrupt" });

  const defaultHandler = createMuseApprovals({ request }, sessionId, false, () => () => {});
  const defaultGrant = defaultHandler.answer({
    ...approval,
    availableChoices: [{ choiceId: "allow-session", decision: "approvedForSession", scope: "session" }],
  });
  expect(defaultGrant).toMatchObject({ method: "approval/decide", params: { choiceId: "allow-session" } });
});

test("museOpenReadback enforces explicit approval policy on start/resume without rejecting omitted fields", () => {
  expect(museOpenReadback("session/start", { cwd: "/work", approvals: "host" }, {
    session: { sessionId, approvalMode: { mode: "allowAll" } },
  }).refusal).toContain("reported approvalMode allowAll");

  expect(museOpenReadback("session/start", { cwd: "/work", approvals: "host" }, {
    session: { sessionId, approvalMode: { mode: "promptUnmatched" }, permissionState: { profileId: ":allow-all" } },
  }).refusal).toContain("reported permissionProfile :allow-all");

  expect(museOpenReadback("session/start", { cwd: "/work", approvals: "host" }, {
    session: { sessionId },
  })).toMatchObject({ refusal: null, needsApprovalSet: false, needsPermissionProfileSet: false });

  expect(museOpenReadback("session/resume", { cwd: "/work", resume: sessionId, approvals: "host" }, {
    session: { sessionId, approvalMode: { mode: "promptUnmatched" }, permissionState: { profileId: ":allow-all" } },
  })).toMatchObject({ refusal: null, needsApprovalSet: false, needsPermissionProfileSet: true });

  expect(museOpenReadback("session/resume", { cwd: "/work", resume: sessionId, approvals: "host" }, {
    session: { sessionId, approvalMode: { mode: "promptUnmatched" } },
  })).toMatchObject({ refusal: null, needsApprovalSet: false, needsPermissionProfileSet: false });
});

test("applyMuseOpenSettings rejects non-accepted status from setApprovalMode and setPermissionProfile", async () => {
  const rejectedMode = stubMspRequest(async () => ({ status: "rejected", reason: "locked" }));
  await expect(applyMuseOpenSettings(rejectedMode, sessionId, { cwd: "/work", resume: sessionId, approvals: "host" }, {
    events: [], refusal: null, needsModelSet: false, needsEffortSet: false, needsApprovalSet: true, needsPermissionProfileSet: false,
  })).rejects.toThrow("session/setApprovalMode returned status rejected");

  const rejectedProfile = stubMspRequest(async (method) => ({ status: method === "session/setPermissionProfile" ? "rejected" : "accepted" }));
  await expect(applyMuseOpenSettings(rejectedProfile, sessionId, { cwd: "/work", resume: sessionId, approvals: "host" }, {
    events: [], refusal: null, needsModelSet: false, needsEffortSet: false, needsApprovalSet: false, needsPermissionProfileSet: true,
  })).rejects.toThrow("session/setPermissionProfile returned status rejected");
});
