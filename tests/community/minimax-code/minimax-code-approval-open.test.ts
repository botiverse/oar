import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createMiniMaxCodeRuntime } from "../../../packages/oar/src/community/minimax-code/index.js";
import type { SessionOptions, Session } from "../../../packages/oar/src/contracts/session.js";
import { awaitTurnEnd } from "../../../packages/oar/src/observe/turns.js";
import { viewOf } from "../../../packages/oar/src/observe/session-view.js";
import { writeFakeNodeBin } from "../../fixtures/fake-node-bin.js";

const runtime = createMiniMaxCodeRuntime();
const peer = new URL("./approval-peer.mjs", import.meta.url);

async function withPeer(scenario: string, run: (fixture: {
  readonly open: (options: Pick<SessionOptions, "approvals" | "resume" | "model">) => Promise<Session>;
  readonly trace: () => Promise<string[]>;
}) => Promise<void>) {
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-mcode-approval-"));
  const sessions: Session[] = [];
  try {
    const command = writeFakeNodeBin(cwd, "mcode", `await import(${JSON.stringify(peer.href)});`);
    const installation = { kind: "available", via: "executable", command, version: "0.8.8" } as const;
    await run({
      async open(options) {
        const session = await runtime.session(installation, {
          cwd, ...options, appendSystemPrompt: "private instructions", env: { MCODE_SCENARIO: scenario },
        });
        sessions.push(session);
        return session;
      },
      async trace() {
        const text = await readFile(path.join(cwd, "trace.txt"), "utf8");
        const [filename, ...messages] = text.trim().split("\n");
        if (!filename) { throw new Error("missing private prompt path"); }
        expect(existsSync(filename)).toBe(false);
        return messages;
      },
    });
  } finally {
    try { await Promise.all(sessions.map(async session => { await session.dispose(); })); }
    finally { await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  }
}

const setter = "mvs_saved permissionMode default";

test.each(["normal", "renamed"])("the %s one-time choice cannot reach mcode by ID or shorthand", async scenario => {
  await withPeer(scenario, async ({ open, trace }) => {
    const session = await open({ approvals: "host", model: "provider/second" });
    expect(await trace()).toEqual(["session/new", "model provider/second", setter]);
    const prompt = await session.prompt("write");
    await expect.poll(() => viewOf(session.records()).pendingRequests.length, { timeout: 5000 }).toBe(1);
    const request = viewOf(session.records()).pendingRequests[0];
    if (!request || !session.answerApproval) { throw new Error("missing host approval"); }
    const id = request.requestId;
    const optionId = scenario === "renamed" ? "temporary" : "allow-once";
    const refused = await session.answerApproval(id, { kind: "allow_once" });
    expect(refused).toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(await session.answerApproval(id, { kind: "option", optionId })).toEqual(refused);
    expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: id }]);
    expect(session.records().some(record => record.kind === "response" && record.requestId === id)).toBe(false);
    expect(await session.answerApproval(id, { kind: "reject" })).toMatchObject({ kind: "answered" });
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(await trace()).toEqual(["session/new", "model provider/second", setter, "prompt default", "answer deny"]);
    expect(await session.answerApproval(id, { kind: "option", optionId: "allow-always" }))
      .toMatchObject({ code: "already_resolved" });
  });
}, 30_000);

test("resume checks the saved cwd, restores the policy and declines without exposing a host control", async () => {
  await withPeer("normal", async ({ open, trace }) => {
    const session = await open({ resume: "mvs_saved", approvals: "decline" });
    expect("answerApproval" in session).toBe(false);
    const prompt = await session.prompt("write");
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(await trace()).toEqual(["session/resume", setter, "prompt default", "answer deny"]);
  });
}, 30_000);

test.each(["stale", "global", "locked"])("a %s permission setter blocks opening and releases the private prompt", async scenario => {
  await withPeer(scenario, async ({ open, trace }) => {
    const opening = open({ approvals: "host" });
    if (scenario === "locked") {
      await expect(opening).rejects.toThrow(/locked policy/u);
    } else {
      await expect(opening).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
    }
    expect(await trace()).toEqual(scenario === "global" ? ["session/new"] : ["session/new", setter]);
  });
}, 30_000);

test("omission does not touch the native selector or change the existing unattended answer", async () => {
  await withPeer("global", async ({ open, trace }) => {
    const session = await open({});
    expect("answerApproval" in session).toBe(false);
    const prompt = await session.prompt("write");
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(await trace()).toEqual(["session/new", "prompt bypassPermissions", "answer allow-always"]);
  });
}, 30_000);
