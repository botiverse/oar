import { expect, test } from "vitest";
import type { Session } from "../../../packages/oar/src/contracts/session.js";
import { awaitTurnEnd, promptAndWait } from "../../../packages/oar/src/observe/turns.js";
import { viewOf } from "../../../packages/oar/src/observe/session-view.js";
import { calls, fakeExecutable, fakeOptions, startFakeVibe, withSession } from "../../fixtures/vibe-session-support.js";

async function pendingApprovalId(session: Session): Promise<string> {
  const pending = () => viewOf(session.records()).pendingRequests;
  await expect.poll(pending).toHaveLength(1);
  const id = pending().at(0)?.requestId;
  if (id === undefined) { throw new Error("expected an approval"); }
  return id;
}

test("Vibe holds request zero after the model, thinking level and ask policy are in effect", async () => {
  const options = fakeOptions({
    FAKE_VIBE_START_MODE: "accept-edits",
    VIBE_BYPASS_TOOL_PERMISSIONS: "true",
    VIBE_ENABLE_AUTO_APPROVE: "true",
  }, { approvals: "host", model: "model-b", effort: "minimal" });
  await withSession(options, async session => {
    const prompt = await session.prompt("protected write");
    const id = await pendingApprovalId(session);
    expect(calls(options)).toEqual([
      "initialize", "session/new", "session/set_config_option", "set:model=model-b",
      "session/set_config_option", "set:thinking=minimal", "session/set_config_option", "set:mode=ask",
      "session/prompt", "write:ask:false",
    ]);
    expect(await session.answerApproval?.(id, { kind: "option", optionId: "missing" })).toMatchObject({ code: "unsupported" });
    expect(viewOf(session.records()).pendingRequests).toHaveLength(1);
    expect(await session.answerApproval?.(id, { kind: "allow_once" })).toMatchObject({ kind: "answered" });
    expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
    expect(calls(options).at(-1)).toBe("decision:allow_once");
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
    expect(await session.answerApproval?.(id, { kind: "reject" })).toMatchObject({ code: "already_resolved" });
  });
});

test("decline selects reject_once on load without exposing an answer control", async () => {
  const options = fakeOptions({}, { approvals: "decline", resume: "vibe-sess-1" });
  await withSession(options, async session => {
    expect("answerApproval" in session).toBe(false);
    expect(await promptAndWait(session, "protected write", { timeoutMs: 5000 })).toMatchObject({ kind: "ended" });
    expect(calls(options)).toEqual([
      "initialize", "session/list", "session/load", "session/set_config_option", "set:mode=ask",
      "session/prompt", "write:ask:false", "decision:reject_once",
    ]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  });
});

test("omitted approvals preserve Vibe's unattended response, even on an older installation", async () => {
  const options = fakeOptions({ VIBE_DEFAULT_APPROVAL_POLICY: "ask", VIBE_BYPASS_TOOL_PERMISSIONS: "false" });
  await withSession(options, async session => {
    expect("answerApproval" in session).toBe(false);
    expect(await promptAndWait(session, "protected write", { timeoutMs: 5000 })).toMatchObject({ kind: "ended" });
    expect(calls(options)).toEqual(["initialize", "session/new", "session/prompt", "write:ask:false", "decision:allow_always"]);
  });
});

test.each(["host", "decline"] as const)("Vibe %s refuses a peer that ignores the launch policy", async approvals => {
  const options = fakeOptions({ FAKE_VIBE_IGNORE_POLICY: "1" }, { approvals });
  await expect(startFakeVibe(fakeExecutable, options)).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
  expect(calls(options)).not.toContain("session/set_config_option");
});

test("a config update reporting ask cannot stand in for a stale setter reply", async () => {
  const options = fakeOptions({ FAKE_VIBE_STALE_POLICY: "1" }, { approvals: "host" });
  await expect(startFakeVibe(fakeExecutable, options)).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
  expect(calls(options)).toContain("set:mode=ask");
  expect(calls(options)).not.toContain("session/prompt");
});
