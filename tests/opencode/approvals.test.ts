import { expect, test } from "vitest";
import type { RawEvent, Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { opencodeAcpProfile, opencodeV2AcpProfile } from "../../packages/oar/src/runtimes/opencode/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { awaitTurnEnd, promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { fixture } from "../fixtures/acp-session-support.js";

async function start(options: Partial<SessionOptions>): Promise<Session> {
  return acpSession({ ...opencodeAcpProfile, args: [fixture, "opencode"] })(
    { kind: "available", via: "executable", command: process.execPath },
    { cwd: process.cwd(), ...options },
  );
}

function permissionRequests(session: Session): Extract<RawEvent, { kind: "request" }>[] {
  return session.records().filter((record): record is Extract<RawEvent, { kind: "request" }> => record.kind === "request" && record.direction === "toApp"
    && record.body.kind === "native" && record.body.type === "session/request_permission");
}

function permissionAnswer(session: Session): unknown {
  const [request] = permissionRequests(session);
  return session.records().find((record) => record.kind === "response" && record.requestId === request?.id)?.body;
}

test("host approvals hold OpenCode's request_permission until answerApproval", async () => {
  const session = await start({ approvals: "host" });
  try {
    expect("answerApproval" in session).toBe(true);
    const prompt = await session.prompt("permission");
    await expect.poll(() => permissionRequests(session), { timeout: 10_000 }).toHaveLength(1);
    const [request] = permissionRequests(session);
    await expect(session.answerApproval?.(String(request?.id), { kind: "allow_once" })).resolves.toMatchObject({ kind: "answered" });
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(permissionAnswer(session)).toEqual({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "once" } } });
  } finally { await session.dispose(); }
});

test("decline selects only OpenCode's reject option and exposes no answerApproval", async () => {
  const session = await start({ approvals: "decline" });
  try {
    expect("answerApproval" in session).toBe(false);
    expect(await promptAndWait(session, "permission")).toMatchObject({ kind: "ended", outcome: { kind: "completed" }, text: "permission:reject" });
    expect(permissionAnswer(session)).toEqual({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject" } } });
  } finally { await session.dispose(); }
});

test("omitted approvals keep the existing OpenCode auto-allow answer", async () => {
  const session = await start({});
  try {
    expect("answerApproval" in session).toBe(false);
    expect(await promptAndWait(session, "permission")).toMatchObject({ kind: "ended", outcome: { kind: "completed" }, text: "permission:always" });
  } finally { await session.dispose(); }
});

test.each([
  { line: "v1", profile: opencodeAcpProfile },
  { line: "v2", profile: opencodeV2AcpProfile },
])("$line accepts explicit approvals without adding a bypass launch flag", async ({ profile }) => {
  const args = typeof profile.args === "function" ? profile.args({ cwd: "/work" }) : profile.args;
  expect(args).toEqual(["acp"]);
  expect(() => { profile.validateOptions?.({ cwd: "/work", approvals: "host" }); }).not.toThrow();
  expect(() => { profile.validateOptions?.({ cwd: "/work", approvals: "decline" }); }).not.toThrow();
});
