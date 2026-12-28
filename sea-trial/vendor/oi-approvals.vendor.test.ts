/* oxlint-disable import/max-dependencies -- Real oi process, isolated provider, public controls and filesystem evidence. */
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createOiRuntime } from "../../packages/oar/src/community/oi/index.js";
import { approvalOf, awaitTurnEnd, type RawEvent, type Session, type SessionOptions } from "../../packages/oar/src/index.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { OI_AIMOCK_MODEL, startOiAimock } from "../harness/oi-aimock.js";
import { expectAvailable, promptTurn } from "./support/asserts.js";
import { currentTurnSays } from "./support/echo-mcp.js";

type Policy = NonNullable<Parameters<typeof startOiAimock>[1]>;
const runtime = createOiRuntime();
let probe: ReturnType<typeof runtime.installation> | null = null;

function permission(records: readonly RawEvent[], after: number) {
  return records.find((record): record is Extract<RawEvent, { kind: "request" }> =>
    record.seq > after && record.kind === "request" && record.direction === "toApp" &&
    record.body.kind === "native" && record.body.type === "session/request_permission");
}

async function withOi(policy: Policy, run: (fixture: {
  readonly open: (options: Pick<SessionOptions, "approvals" | "resume" | "ephemeral" | "nativePermissions" | "model">) => Promise<Session>;
  readonly file: (name: string) => string;
}) => Promise<void>): Promise<void> {
  // Discover the executable once, before replacing the home for each session.
  probe ??= runtime.installation({ env: { OI_NO_UPDATE: "1", OI_OFFLINE: "1" } });
  const installation = await probe;
  expectAvailable(installation, "oi");
  const fixture = await startOiAimock(mock => {
    for (const name of ["FIRST", "SECOND", "THIRD"]) {
      mock.on({ predicate: currentTurnSays(new RegExp(name, "u")) }, {
        toolCalls: [{ id: `call_${name}`, name: "write", arguments: JSON.stringify({ path: `${name}.txt`, content: name }) }],
      });
    }
    mock.on({ predicate: () => true }, { content: "done" });
  }, policy);
  const sessions: Session[] = [];
  try {
    const { HOME: home, XDG_CONFIG_HOME: config } = fixture.env;
    if (home === undefined || config === undefined) { throw new Error("missing isolated oi home"); }
    const cwd = path.join(home, "workspace");
    const settings = path.join(config, "oi", "config.json");
    const original = await readFile(settings, "utf8");
    await mkdir(cwd);
    try {
      await run({
        file: name => path.join(cwd, `${name}.txt`),
        async open(options) {
          const session = await runtime.session(installation, { cwd, env: fixture.env, ...options });
          sessions.push(session);
          return session;
        },
      });
    } finally {
      await Promise.all(sessions.map(async session => { await session.dispose(); }));
    }
    expect(await readFile(settings, "utf8")).toBe(original);
  } finally {
    await fixture.stop();
  }
}

async function pendingWrite(session: Session, name: string) {
  const prompt = await promptTurn(session, name);
  const after = prompt.request.seq;
  await expect.poll(() => permission(session.records(), after), { timeout: 30_000 }).toBeDefined();
  const held = permission(session.records(), after);
  if (held?.body.kind !== "native") { throw new Error("missing native approval"); }
  const approval = approvalOf(held.body.type, held.body.native);
  expect(approval?.action.toolCallId).toBe(`call_${name}`);
  expect(approval?.options).toEqual(expect.arrayContaining([
    expect.objectContaining({ optionId: "allow", kind: "allow_once" }),
    expect.objectContaining({ optionId: "always", kind: "allow_always" }),
    expect.objectContaining({ optionId: "reject", kind: "reject_once" }),
  ]));
  // In oi v1 the request references a separate pending tool_call notification.
  // Either callback can be delivered first. Read both before deciding.
  await expect.poll(() => session.records().some(record => {
    if (record.seq <= after || record.kind !== "frame" || record.body.type !== "tool_call") { return false; }
    const update = asRecord(asRecord(record.body.native)?.update);
    return update?.toolCallId === approval?.action.toolCallId && update?.name === "write" && update.status === "pending";
  }), { timeout: 30_000 }).toBe(true);
  expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: held.id, type: held.body.type }]);
  return { id: held.id, after };
}

async function decide(session: Session, name: string, kind: "allow_once" | "reject" | "cancel") {
  const { id, after } = await pendingWrite(session, name);
  const native = kind === "cancel" ? { outcome: "cancelled" }
    : { outcome: "selected", optionId: kind === "allow_once" ? "allow" : "reject" };
  expect(await session.answerApproval?.(id, { kind })).toMatchObject({
    kind: "answered", response: { body: { kind: "answered", native: { outcome: native } } },
  });
  expect(await awaitTurnEnd(session, after)).toMatchObject({ kind: "completed" });
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  expect(await session.answerApproval?.(id, { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
}

describe.skipIf(process.env.OAR_TEST !== "oi-aimock")("oi ACP permission mode", () => {
  test("a saved yolo mode cannot grant a write before the host answers or turn a single grant into a rule", async () => {
    await withOi({ permission_mode: "yolo" }, async ({ open, file }) => {
      const session = await open({ approvals: "host", nativePermissions: "inherit", model: OI_AIMOCK_MODEL });
      const { id, after } = await pendingWrite(session, "FIRST");
      expect(existsSync(file("FIRST"))).toBe(false);
      expect(await session.answerApproval?.(id, { kind: "option", optionId: "unknown" })).toMatchObject({ code: "unsupported" });
      expect(existsSync(file("FIRST"))).toBe(false);
      expect(await session.answerApproval?.(id, { kind: "allow_once" })).toMatchObject({ kind: "answered" });
      expect(await awaitTurnEnd(session, after)).toMatchObject({ kind: "completed" });
      expect(await readFile(file("FIRST"), "utf8")).toBe("FIRST");
      await decide(session, "SECOND", "reject");
      expect(existsSync(file("SECOND"))).toBe(false);
      await decide(session, "THIRD", "cancel");
      expect(existsSync(file("THIRD"))).toBe(false);
    });
  }, 120_000);

  test("decline reopens an unattended session and rejects its next write without a host control", async () => {
    await withOi({ permission_mode: "yolo" }, async ({ open, file }) => {
      const initial = await open({});
      const first = await promptTurn(initial, "FIRST");
      expect(await awaitTurnEnd(initial, first.request.seq)).toMatchObject({ kind: "completed" });
      expect(permission(initial.records(), first.request.seq)).toBeUndefined();
      expect(existsSync(file("FIRST"))).toBe(true);
      await initial.dispose();
      const resumed = await open({ resume: initial.id, approvals: "decline" });
      expect("answerApproval" in resumed).toBe(false);
      const next = await promptTurn(resumed, "SECOND");
      expect(await awaitTurnEnd(resumed, next.request.seq)).toMatchObject({ kind: "completed" });
      const request = permission(resumed.records(), next.request.seq);
      expect(request).toBeDefined();
      expect(resumed.records().find(record => record.kind === "response" && record.requestId === request?.id))
        .toMatchObject({ body: { kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject" } } } });
      expect(existsSync(file("SECOND"))).toBe(false);
    });
  }, 120_000);

  test("ephemeral sessions retain the approval gate", async () => {
    await withOi({ permission_mode: "auto" }, async ({ open, file }) => {
      const session = await open({ approvals: "host", ephemeral: true });
      await decide(session, "FIRST", "reject");
      expect(existsSync(file("FIRST"))).toBe(false);
    });
  }, 90_000);

  test("a read-only session still denies a write natively", async () => {
    await withOi({ permission_mode: "read-only" }, async ({ open, file }) => {
      const session = await open({ approvals: "host" });
      const first = await promptTurn(session, "FIRST");
      expect(await awaitTurnEnd(session, first.request.seq)).toMatchObject({ kind: "completed" });
      expect(permission(session.records(), first.request.seq)).toBeUndefined();
      expect(existsSync(file("FIRST"))).toBe(false);
    });
  }, 90_000);

  test.each(["allow", "deny"] as const)("oi applies an existing %s rule before asking the host", async rule => {
    await withOi({ permission_mode: "yolo", permissions: { [rule]: ["edit(*)"] } }, async ({ open, file }) => {
      const session = await open({ approvals: "decline" });
      const first = await promptTurn(session, "FIRST");
      expect(await awaitTurnEnd(session, first.request.seq)).toMatchObject({ kind: "completed" });
      expect(permission(session.records(), first.request.seq)).toBeUndefined();
      expect(existsSync(file("FIRST"))).toBe(rule === "allow");
      if (rule === "allow") { expect(await readFile(file("FIRST"), "utf8")).toBe("FIRST"); }
    });
  }, 90_000);

  test("aborting a pending write prevents a late grant and the next turn can still ask", async () => {
    await withOi({ permission_mode: "yolo" }, async ({ open, file }) => {
      const session = await open({ approvals: "host" });
      const { id, after } = await pendingWrite(session, "FIRST");
      await session.abort();
      expect(await awaitTurnEnd(session, after)).toMatchObject({ kind: "aborted" });
      expect(viewOf(session.records()).pendingRequests).toEqual([]);
      expect(await session.answerApproval?.(id, { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
      await decide(session, "SECOND", "allow_once");
      expect(existsSync(file("FIRST"))).toBe(false);
      expect(await readFile(file("SECOND"), "utf8")).toBe("SECOND");
    });
  }, 90_000);
});
