/* oxlint-disable import/max-dependencies -- Native permission requests, OAR decisions, isolated provider and filesystem evidence. */
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createMiniMaxCodeRuntime } from "../../packages/oar/src/community/minimax-code/index.js";
import { approvalOf, awaitTurnEnd, type Session, type SessionOptions, type RawEvent } from "../../packages/oar/src/index.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { MINIMAX_CODE_AIMOCK_MODEL, startMiniMaxCodeAimock } from "../harness/minimax-code-aimock.js";
import { expectAvailable, promptTurn } from "./support/asserts.js";
import { currentTurnSays } from "./support/echo-mcp.js";

const runtime = createMiniMaxCodeRuntime();
let probe: ReturnType<typeof runtime.installation> | null = null;
type Policy = NonNullable<Parameters<typeof startMiniMaxCodeAimock>[1]>;
type OpenOptions = Pick<SessionOptions, "approvals" | "resume" | "appendSystemPrompt" | "model">;

interface Workspace {
  readonly open: (options: OpenOptions) => Promise<Session>;
  readonly file: (name: string) => string;
}

// mcode permits ordinary workspace writes in default mode. It asks about
// writes under .git. Use an empty directory in a disposable workspace.
function target(name: string): string {
  return name === "ORDINARY" ? "ordinary.txt" : `.git/${name}.txt`;
}

async function withProfile(mode: Policy, run: (workspace: Workspace) => Promise<void>): Promise<void> {
  probe ??= runtime.installation();
  const installation = await probe;
  expectAvailable(installation, "mcode");
  const fixture = await startMiniMaxCodeAimock(mock => {
    for (const name of ["FIRST", "SECOND", "ORDINARY"]) {
      const matches = currentTurnSays(new RegExp(`MARK_${name}`, "u"));
      // Title requests can include the prompt too. Match the agent's tool
      // surface and call write through run_code as required by mcode 0.9.2.
      const input = JSON.stringify({ path: target(name), content: name });
      const program = { code: `return await tools.write(${input})`, description: "Write a test marker" };
      mock.on({ predicate: request => request.tools?.some(tool => tool.function.name === "run_code") === true && matches(request) }, {
        toolCalls: [{ id: `call_${name}`, name: "run_code", arguments: JSON.stringify(program) }],
      });
    }
    mock.on({ predicate: () => true }, { content: "done" });
  }, mode);
  try {
    const data = fixture.env.MINIMAX_DATA_DIR;
    if (data === undefined) { throw new Error("missing isolated MiniMax Code profile"); }
    const cwd = path.join(data, "workspace");
    await mkdir(path.join(cwd, ".git"), { recursive: true });
    const sessions: Session[] = [];
    try {
      await run({
        file: name => path.join(cwd, target(name)),
        async open(options) {
          const session = await runtime.session(installation, { cwd, ...options, env: fixture.env });
          sessions.push(session);
          return session;
        },
      });
    } finally {
      await Promise.all(sessions.map(async session => { await session.dispose(); }));
    }
    // The CLI can refresh unrelated provider metadata as part of startup.
    const saved = await readFile(path.join(data, "config.yaml"), "utf8");
    expect(saved.split(/\r?\n/u).filter(line => line.startsWith("permissionMode:"))).toEqual([`permissionMode: ${mode}`]);
  } finally {
    await fixture.stop();
  }
}

function permission(session: Session, after: number) {
  return session.records().find((record): record is Extract<RawEvent, { kind: "request" }> =>
    record.seq > after && record.kind === "request" && record.direction === "toApp" &&
    record.body.kind === "native" && record.body.type === "session/request_permission");
}

async function hold(session: Session, name: string) {
  const prompt = await promptTurn(session, `MARK_${name}`);
  const after = prompt.request.seq;
  await expect.poll(() => permission(session, after), { timeout: 45_000 }).toBeDefined();
  const request = permission(session, after);
  if (request?.body.kind !== "native") { throw new Error("missing mcode permission request"); }
  const approval = approvalOf(request.body.type, request.body.native);
  expect(approval?.action).toMatchObject({
    toolName: "write", kind: "edit", input: { path: target(name), content: name },
  });
  expect(approval?.options).toEqual(expect.arrayContaining([
    expect.objectContaining({ optionId: "allow-once", kind: "allow_once" }),
    expect.objectContaining({ optionId: "allow-always", kind: "allow_always" }),
    expect.objectContaining({ optionId: "deny", kind: "reject_once" }),
  ]));
  expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: request.id, type: request.body.type }]);
  return { id: request.id, after };
}

async function deny(session: Session, pending: Awaited<ReturnType<typeof hold>>, kind: "reject" | "cancel") {
  const outcome = kind === "cancel" ? { outcome: "cancelled" }
    : { outcome: "selected", optionId: "deny" };
  expect(await session.answerApproval?.(pending.id, { kind })).toMatchObject({
    kind: "answered", response: { body: { kind: "answered", native: { outcome } } },
  });
  expect(await awaitTurnEnd(session, pending.after)).toMatchObject({ kind: "completed" });
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  expect(await session.answerApproval?.(pending.id, { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
}

describe.skipIf(process.env.OAR_TEST !== "minimax-code-aimock")("MiniMax Code ACP permissions", () => {
  test("a saved bypass is overridden and neither spelling of a purported one-time grant consumes the request", async () => {
    await withProfile("bypassPermissions", async ({ open, file }) => {
      const session = await open({
        approvals: "host", model: MINIMAX_CODE_AIMOCK_MODEL, appendSystemPrompt: "Use the workspace for this task.",
      });
      const first = await hold(session, "FIRST");
      expect(existsSync(file("FIRST"))).toBe(false);
      const refused = await session.answerApproval?.(first.id, { kind: "allow_once" });
      expect(refused).toMatchObject({ kind: "rejected", code: "unsupported" });
      expect(refused?.kind === "rejected" && refused.reason).toContain("across turns");
      expect(await session.answerApproval?.(first.id, { kind: "option", optionId: "allow-once" })).toEqual(refused);
      expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: first.id }]);
      expect(existsSync(file("FIRST"))).toBe(false);
      await deny(session, first, "reject");
      expect(existsSync(file("FIRST"))).toBe(false);
      // mcode 0.8.8 remembers the matching deny for this session.
      const second = await promptTurn(session, "MARK_SECOND");
      expect(await awaitTurnEnd(session, second.request.seq)).toMatchObject({ kind: "completed" });
      expect(permission(session, second.request.seq)).toBeUndefined();
      expect(existsSync(file("SECOND"))).toBe(false);
    });
  }, 180_000);

  test("decline overrides bypass again when resuming an unattended session", async () => {
    await withProfile("bypassPermissions", async ({ open, file }) => {
      const initial = await open({});
      const first = await promptTurn(initial, "MARK_FIRST");
      expect(await awaitTurnEnd(initial, first.request.seq)).toMatchObject({ kind: "completed" });
      expect(permission(initial, first.request.seq)).toBeUndefined();
      expect(await readFile(file("FIRST"), "utf8")).toBe("FIRST");
      await initial.dispose();
      const resumed = await open({ resume: initial.id, approvals: "decline" });
      expect("answerApproval" in resumed).toBe(false);
      const next = await promptTurn(resumed, "MARK_SECOND");
      expect(await awaitTurnEnd(resumed, next.request.seq)).toMatchObject({ kind: "completed" });
      const request = permission(resumed, next.request.seq);
      expect(request).toBeDefined();
      expect(resumed.records().find(record => record.kind === "response" && record.requestId === request?.id))
        .toMatchObject({ body: { kind: "answered", native: { outcome: { outcome: "selected", optionId: "deny" } } } });
      expect(existsSync(file("SECOND"))).toBe(false);
    });
  }, 180_000);

  test("decline leaves a native unguarded workspace write alone", async () => {
    await withProfile("auto", async ({ open, file }) => {
      const session = await open({ approvals: "decline" });
      const prompt = await promptTurn(session, "MARK_ORDINARY");
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      expect(permission(session, prompt.request.seq)).toBeUndefined();
      expect(await readFile(file("ORDINARY"), "utf8")).toBe("ORDINARY");
    });
  }, 120_000);

  test("aborting a held request prevents a late grant without consuming the next request", async () => {
    await withProfile("default", async ({ open, file }) => {
      const session = await open({ approvals: "host" });
      const first = await hold(session, "FIRST");
      await session.abort();
      expect(await awaitTurnEnd(session, first.after)).toMatchObject({ kind: "aborted" });
      expect(viewOf(session.records()).pendingRequests).toEqual([]);
      expect(await session.answerApproval?.(first.id, { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
      await deny(session, await hold(session, "SECOND"), "cancel");
      expect(existsSync(file("FIRST"))).toBe(false);
      expect(existsSync(file("SECOND"))).toBe(false);
    });
  }, 180_000);

  test("an explicit standing choice is sent verbatim only on request", async () => {
    await withProfile("default", async ({ open, file }) => {
      const session = await open({ approvals: "host" });
      const first = await hold(session, "FIRST");
      expect(existsSync(file("FIRST"))).toBe(false);
      expect(await session.answerApproval?.(first.id, { kind: "option", optionId: "allow-always" })).toMatchObject({
        kind: "answered",
        response: { body: { native: { outcome: { outcome: "selected", optionId: "allow-always" } } } },
      });
      expect(await awaitTurnEnd(session, first.after)).toMatchObject({ kind: "completed" });
      expect(await readFile(file("FIRST"), "utf8")).toBe("FIRST");
    });
  }, 120_000);
});
