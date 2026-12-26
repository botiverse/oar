/* oxlint-disable max-statements -- Tool reports at open and across one run are checked in order. */
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { toolsOf } from "../../packages/oar/src/observe/index.js";
import { piSession } from "../../packages/oar/src/runtimes/pi/session.js";
import piPreflightFixture from "../fixtures/pi-preflight.js";

const mocks = vi.hoisted(() => ({ sdk: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/pi/open.js", async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()), openPiAgentSession: mocks.sdk,
}));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

const toolsFrames = (session: Awaited<ReturnType<typeof piSession>>) =>
  session.records().filter(record => record.kind === "frame" && record.body.type === "pi/tools");

test("Pi SDK reports active tools at open without a model and when extensions change them", async () => {
  const native = piPreflightFixture();
  native.setActiveTools(["read", "bash"]);
  mocks.sdk.mockResolvedValue(native.sdk);
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  try {
    const opened = session.records().find(record => record.kind === "frame" && record.body.type === "pi/session_opened");
    expect(opened?.kind === "frame" ? opened.body.events : []).toEqual([{ kind: "tools", tools: ["read", "bash"] }]);
    expect(session.tools().value).toEqual(["read", "bash"]);
    expect(toolsOf(session.records(), session.id).value).toEqual(["read", "bash"]);

    await session.prompt("hello");
    native.setActiveTools(["read"]);
    native.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [] }, isError: false });
    expect(session.tools().value).toEqual(["read"]);
    expect(toolsFrames(session)).toHaveLength(1);
    native.emit({ type: "tool_execution_end", toolCallId: "c2", toolName: "read", result: { content: [] }, isError: false });
    expect(toolsFrames(session)).toHaveLength(1);

    native.setActiveTools(["read", "grep"]);
    native.end();
    await settle();
    expect(session.tools().value).toEqual(["read", "grep"]);
    const records = session.records();
    const changed = records.find(record => record.kind === "frame" && record.body.events.some(event => event.kind === "tools" && event.tools.includes("grep")));
    const settled = records.find(record => record.kind === "frame" && record.body.type === "agent_settled");
    expect(changed?.seq).toBeDefined();
    expect(settled?.seq).toBeDefined();
    expect(changed?.seq ?? 0).toBeLessThan(settled?.seq ?? 0);
  } finally { native.release(); await session.dispose(); }
});
