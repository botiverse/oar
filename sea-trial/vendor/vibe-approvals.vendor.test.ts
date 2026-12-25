/* oxlint-disable import/max-dependencies -- Verify the real agent, provider, filesystem and public record stream together. */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createVibeRuntime } from "../../packages/oar/src/community/vibe/index.js";
import { approvalOf, awaitTurnEnd, type RawEvent, type Session, type SessionOptions } from "../../packages/oar/src/index.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startVibeAimock, VIBE_AIMOCK_MODEL } from "../harness/vibe-aimock.js";
import { expectAvailable, promptTurn } from "./support/asserts.js";
import { currentTurnSays } from "./support/echo-mcp.js";

const runtime = createVibeRuntime();
let probe: ReturnType<typeof runtime.installation> | undefined = undefined;
const names = ["FIRST", "SECOND", "THIRD", "FOURTH"] as const;
type Marker = typeof names[number];
interface Trial {
  readonly open: (options: Pick<SessionOptions, "approvals" | "resume" | "model">) => Promise<Session>;
  readonly file: (name: Marker) => string;
}

async function trial(run: (fixture: Trial) => Promise<void>): Promise<void> {
  probe ??= runtime.installation();
  const installation = await probe;
  expectAvailable(installation, "Mistral Vibe");
  const fixture = await startVibeAimock(mock => {
    for (const name of names) {
      mock.on({ predicate: currentTurnSays(new RegExp(`MARK_${name}\\b`, "u")) }, {
        toolCalls: [{ id: `call_${name}`, name: "write_file", arguments: JSON.stringify({ path: `${name}.txt`, content: name }) }],
      });
    }
    mock.on({ predicate: () => true }, { content: "done" });
  });
  const sessions: Session[] = [];
  try {
    // Switching to ask alone still silently writes with this independent flag.
    const config = path.join(fixture.vibeHome, "config.toml");
    const original = `bypass_tool_permissions = true\n${await readFile(config, "utf8")}`;
    await writeFile(config, original);
    const env = {
      ...fixture.env, VIBE_ENABLE_AUTO_APPROVE: "true", VIBE_BYPASS_TOOL_PERMISSIONS: "true",
      VIBE_DEFAULT_APPROVAL_POLICY: "auto-approve",
    };
    try {
      await run({
        file: name => path.join(fixture.cwd, `${name}.txt`),
        async open(options) {
          const session = await runtime.session(installation, { cwd: fixture.cwd, env, ...options });
          sessions.push(session);
          return session;
        },
      });
    } finally {
      await Promise.all(sessions.map(async session => session.dispose()));
    }
    expect(await readFile(config, "utf8")).toBe(original);
  } finally {
    await fixture.stop();
  }
}

function requestSince(records: readonly RawEvent[], after: number) {
  return records.find((record): record is Extract<RawEvent, { kind: "request" }> =>
    record.seq > after && record.kind === "request" && record.direction === "toApp" &&
    record.body.kind === "native" && record.body.type === "session/request_permission");
}

async function pending(session: Session, name: Marker) {
  const prompt = await promptTurn(session, `MARK_${name}`);
  const after = prompt.request.seq;
  await expect.poll(() => requestSince(session.records(), after), { timeout: 30_000 }).toBeDefined();
  const held = requestSince(session.records(), after);
  if (held?.body.kind !== "native") { throw new Error("missing permission request"); }
  const approval = approvalOf(held.body.type, held.body.native);
  expect(approval?.options).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "allow_once", optionId: "allow_once" }),
    expect.objectContaining({ kind: "reject_once", optionId: "reject_once" }),
  ]));
  // Root permission requests reference a separate update by toolCallId.
  expect(approval?.action.toolCallId).toBeTruthy();
  await expect.poll(() => session.records().some(record => {
    if (record.kind !== "frame" || record.seq <= after || record.body.type !== "tool_call") { return false; }
    const update = asRecord(asRecord(record.body.native)?.update);
    return update?.toolCallId === approval?.action.toolCallId && update?.kind === "edit" &&
      JSON.stringify(update.content).includes(`${name}.txt`);
  }), { timeout: 10_000 }).toBe(true);
  expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: held.id }]);
  return { id: held.id, after };
}

async function decide(session: Session, name: Marker, kind: "allow_once" | "reject" | "cancel") {
  const { id, after } = await pending(session, name);
  const outcome = kind === "cancel" ? { outcome: "cancelled" }
    : { outcome: "selected", optionId: kind === "reject" ? "reject_once" : "allow_once" };
  expect(await session.answerApproval?.(id, { kind })).toMatchObject({
    kind: "answered", response: { body: { kind: "answered", native: { outcome } } },
  });
  expect(await awaitTurnEnd(session, after)).toMatchObject({ kind: "completed" });
  expect(viewOf(session.records()).pendingRequests).toEqual([]);
  expect(await session.answerApproval?.(id, { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
}

describe.skipIf(process.env.OAR_TEST !== "vibe-aimock")("vibe-acp approval policies", () => {
  test("one-time decisions stay local to the write even with a saved bypass and a permissive launch environment", async () => {
    await trial(async ({ open, file }) => {
      const session = await open({ approvals: "host", model: VIBE_AIMOCK_MODEL });
      const { id, after } = await pending(session, "FIRST");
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
      await session.dispose();
      const resumed = await open({ approvals: "host", resume: session.id });
      await decide(resumed, "FOURTH", "allow_once");
      expect(await readFile(file("FOURTH"), "utf8")).toBe("FOURTH");
    });
  }, 180_000);

  test("decline takes over a previously unattended session and leaves a fresh session unchanged", async () => {
    await trial(async ({ open, file }) => {
      const initial = await open({});
      const first = await promptTurn(initial, "MARK_FIRST");
      expect(await awaitTurnEnd(initial, first.request.seq)).toMatchObject({ kind: "completed" });
      expect(requestSince(initial.records(), first.request.seq)).toBeUndefined();
      expect(await readFile(file("FIRST"), "utf8")).toBe("FIRST");
      await initial.dispose();
      const resumed = await open({ approvals: "decline", resume: initial.id });
      expect("answerApproval" in resumed).toBe(false);
      const next = await promptTurn(resumed, "MARK_SECOND");
      expect(await awaitTurnEnd(resumed, next.request.seq)).toMatchObject({ kind: "completed" });
      const held = requestSince(resumed.records(), next.request.seq);
      expect(held).toBeDefined();
      expect(resumed.records().find(record => record.kind === "response" && record.requestId === held?.id))
        .toMatchObject({ body: { kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject_once" } } } });
      expect(existsSync(file("SECOND"))).toBe(false);
      await resumed.dispose();
      const fresh = await open({});
      const last = await promptTurn(fresh, "MARK_THIRD");
      expect(await awaitTurnEnd(fresh, last.request.seq)).toMatchObject({ kind: "completed" });
      expect(requestSince(fresh.records(), last.request.seq)).toBeUndefined();
      expect(await readFile(file("THIRD"), "utf8")).toBe("THIRD");
    });
  }, 210_000);

  test("aborting a held write prevents a late grant and leaves the next request answerable", async () => {
    await trial(async ({ open, file }) => {
      const session = await open({ approvals: "host" });
      const { id, after } = await pending(session, "FIRST");
      await session.abort();
      expect(await awaitTurnEnd(session, after)).toMatchObject({ kind: "aborted" });
      expect(await session.answerApproval?.(id, { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
      expect(existsSync(file("FIRST"))).toBe(false);
      await decide(session, "SECOND", "allow_once");
      expect(await readFile(file("SECOND"), "utf8")).toBe("SECOND");
    });
  }, 120_000);
});
