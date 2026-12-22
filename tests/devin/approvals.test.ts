/* oxlint-disable max-statements -- Each approval case keeps the request, reply and turn outcome together. */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import type { RawEvent, Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { awaitTurnEnd, promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { devinAcpProfile, supportsDevinMode } from "../../packages/oar/src/runtimes/devin/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

type DevinOptions = SessionOptions;

const tempDirs: string[] = [];
const fakeDevinScript = fileURLToPath(new URL("../fixtures/fake-acp-devin.mjs", import.meta.url));
const startFakeDevin = acpSession({ ...devinAcpProfile, args: [fakeDevinScript, "acp"] });
const fakeExecutable = { kind: "available", via: "executable", command: process.execPath } as const;

function scratchDir(prefix: string): string {
  const raw = mkdtempSync(path.join(tmpdir(), prefix));
  const dir = realpathSync(raw);
  tempDirs.push(dir);
  return dir;
}
function readCalls(log: string): readonly string[] {
  return readFileSync(log, "utf8").trim().split("\n");
}
function permissionRequests(session: Session): Extract<RawEvent, { kind: "request" }>[] {
  return session.records().filter((record): record is Extract<RawEvent, { kind: "request" }> => record.kind === "request" && record.direction === "toApp"
    && record.body.kind === "native" && record.body.type === "session/request_permission");
}
function permissionAnswer(session: Session): unknown {
  const [request] = permissionRequests(session);
  return session.records().find((record) => record.kind === "response" && record.requestId === request?.id)?.body;
}
function lastText(session: Session): string | undefined {
  return session.records().flatMap((record) => record.kind === "frame"
    ? record.body.events.flatMap((event) => event.kind === "text_delta" ? [event.text] : [])
    : []).at(-1);
}
async function withDevin(options: DevinOptions, check: (session: Session) => Promise<void> | void): Promise<void> {
  const session = await startFakeDevin(fakeExecutable, options);
  try {
    await check(session);
  } finally {
    await session.dispose();
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supportsDevinMode checks modes.availableModes and configOptions mode selector", () => {
  const response = { modes: { availableModes: [{ id: "accept-edits" }, { id: "bypass" }] } };
  expect(supportsDevinMode(response, "bypass")).toBe(true);
  expect(supportsDevinMode(response, "accept-edits")).toBe(true);
  expect(supportsDevinMode(response, "ask")).toBe(false);
  expect(supportsDevinMode({ configOptions: [{ id: "mode", options: [{ value: "accept-edits" }] }] }, "accept-edits")).toBe(true);
});

test("host approvals reassert accept-edits instead of bypass and hold request_permission", async () => {
  const dir = scratchDir("oar-devin-approvals-host-");
  const log = path.join(dir, "calls.txt");
  writeFileSync(log, "");
  const marker = path.join(dir, "approval-marker");
  await withDevin({ cwd: dir, approvals: "host", env: { FAKE_DEVIN_CALL_LOG: log, FAKE_DEVIN_ADVERTISE_BYPASS: "1" } }, async (session) => {
    expect("answerApproval" in session).toBe(true);
    expect(readCalls(log)).toContain("mode:accept-edits");
    expect(readCalls(log)).not.toContain("mode:bypass");
    const prompt = await session.prompt("permission");
    await expect.poll(() => permissionRequests(session), { timeout: 10_000 }).toHaveLength(1);
    const [request] = permissionRequests(session);
    const native = request?.kind === "request" && request.body.kind === "native" ? request.body.native : undefined;
    expect(approvalOf("session/request_permission", native)?.options).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "allow_once" }),
      expect.objectContaining({ kind: "reject_once" }),
    ]));
    expect(existsSync(marker)).toBe(false);
    expect(await session.answerApproval?.(String(request?.id), { kind: "allow_once" })).toMatchObject({ kind: "answered" });
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(permissionAnswer(session)).toEqual({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "once" } } });
    expect(lastText(session)).toBe("permission:once");
    expect(existsSync(marker)).toBe(true);
  });
});

test("host approvals reject selects the refusal option without running the tool", async () => {
  const dir = scratchDir("oar-devin-approvals-reject-");
  const marker = path.join(dir, "approval-marker");
  await withDevin({ cwd: dir, approvals: "host", env: { FAKE_DEVIN_ADVERTISE_BYPASS: "1" } }, async (session) => {
    const prompt = await session.prompt("permission");
    await expect.poll(() => permissionRequests(session), { timeout: 10_000 }).toHaveLength(1);
    const [request] = permissionRequests(session);
    expect(await session.answerApproval?.(String(request?.id), { kind: "reject" })).toMatchObject({ kind: "answered" });
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(permissionAnswer(session)).toEqual({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject" } } });
    expect(lastText(session)).toBe("permission:reject");
    expect(existsSync(marker)).toBe(false);
  });
});

test("decline answers request_permission with the refusal option and exposes no answerApproval", async () => {
  const dir = scratchDir("oar-devin-approvals-decline-");
  const log = path.join(dir, "calls.txt");
  writeFileSync(log, "");
  const marker = path.join(dir, "approval-marker");
  await withDevin({ cwd: dir, approvals: "decline", env: { FAKE_DEVIN_CALL_LOG: log, FAKE_DEVIN_ADVERTISE_BYPASS: "1" } }, async (session) => {
    expect("answerApproval" in session).toBe(false);
    expect(readCalls(log)).toContain("mode:accept-edits");
    expect(readCalls(log)).not.toContain("mode:bypass");
    const run = await promptAndWait(session, "permission");
    expect(run).toMatchObject({ kind: "ended", outcome: { kind: "completed" }, text: "permission:reject" });
    expect(permissionAnswer(session)).toEqual({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject" } } });
    expect(existsSync(marker)).toBe(false);
  });
});
