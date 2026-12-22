/* oxlint-disable max-statements -- Each live approval case keeps setup, native request and outcome together. */
import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { awaitTurnEnd, type Session } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { qoderInstallation } from "../../packages/oar/src/runtimes/qoder/installation.js";
import { qoderSession } from "../../packages/oar/src/runtimes/qoder/session.js";
import { qoderFixture } from "./support/qoder-fixture.js";

async function fixture(): Promise<Awaited<ReturnType<typeof qoderFixture>>> {
  return qoderFixture([
    { tool: { name: "Bash", args: { command: "echo granted > approval-marker" } } },
    { text: "approval completed" },
  ]);
}
async function open(env: Awaited<ReturnType<typeof qoderFixture>>, approvals: "host" | "decline"): Promise<Session> {
  const installation = await qoderInstallation();
  if (installation.kind !== "available") { throw new Error(`Qoder unavailable: ${JSON.stringify(installation)}`); }
  return qoderSession(installation, { ...env.options, model: "efficient", approvals });
}
function pendingApproval(session: Session): { readonly requestId: string; readonly native: unknown } | undefined {
  const pending = viewOf(session.records()).pendingRequests.find((request) => request.type === "can_use_tool");
  if (pending === undefined) { return undefined; }
  const record = session.records().find((entry) => entry.kind === "request" && entry.direction === "toApp" && entry.id === pending.requestId);
  return { requestId: pending.requestId, native: record?.kind === "request" && record.body.kind === "native" ? record.body.native : undefined };
}

test.skipIf(process.env.OAR_TEST !== "qoder-native")("host approvals hold can_use_tool and allow_once runs the tool", async () => {
  const env = await fixture();
  let session: Session | undefined = undefined;
  try {
    session = await open(env, "host");
    expect("answerApproval" in session).toBe(true);
    const prompt = await session.prompt("PERMISSION_NOW");
    await expect.poll(() => session === undefined ? undefined : pendingApproval(session), { timeout: 30_000 }).toBeDefined();
    const pending = pendingApproval(session);
    if (pending === undefined) { throw new Error("No pending approval"); }
    expect(approvalOf("can_use_tool", pending.native)?.action).toMatchObject({ toolName: "Bash" });
    const marker = path.join(env.options.cwd, "approval-marker");
    expect(existsSync(marker)).toBe(false);
    expect(await session.answerApproval?.(pending.requestId, { kind: "allow_once" })).toMatchObject({ kind: "answered" });
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(existsSync(marker)).toBe(true);
  } finally { await session?.dispose(); }
}, 90_000);

test.skipIf(process.env.OAR_TEST !== "qoder-native")("host approvals reject denies the tool", async () => {
  const env = await fixture();
  let session: Session | undefined = undefined;
  try {
    session = await open(env, "host");
    const prompt = await session.prompt("PERMISSION_NOW");
    await expect.poll(() => session === undefined ? undefined : pendingApproval(session), { timeout: 30_000 }).toBeDefined();
    const pending = pendingApproval(session);
    if (pending === undefined) { throw new Error("No pending approval"); }
    expect(await session.answerApproval?.(pending.requestId, { kind: "reject", reason: "no" })).toMatchObject({ kind: "answered" });
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(existsSync(path.join(env.options.cwd, "approval-marker"))).toBe(false);
  } finally { await session?.dispose(); }
}, 90_000);

test.skipIf(process.env.OAR_TEST !== "qoder-native")("decline denies the tool without exposing answerApproval", async () => {
  const env = await fixture();
  let session: Session | undefined = undefined;
  try {
    session = await open(env, "decline");
    expect("answerApproval" in session).toBe(false);
    const prompt = await session.prompt("PERMISSION_NOW");
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(existsSync(path.join(env.options.cwd, "approval-marker"))).toBe(false);
    await expect.poll(() => session?.records().some((record) => record.kind === "response" && record.body.kind === "answered"), { timeout: 10_000 }).toBe(true);
  } finally { await session?.dispose(); }
}, 90_000);
