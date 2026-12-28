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

function configureSdkFixture() {
  const native = piPreflightFixture();
  native.setActiveTools(["read", "bash"]);
  const models = new Map([
    ["next", { provider: "openai", id: "next", reasoning: false }],
    ["fail", { provider: "openai", id: "fail", reasoning: false }],
  ]);
  let currentModel: { readonly provider: string; readonly id: string; readonly reasoning: boolean } | undefined = undefined;
  const sdk = {
    ...native.sdk,
    get model() { return currentModel; },
    steer: async () => {
      native.setActiveTools(["read", "edit"]);
      return "handled" as const;
    },
    modelRuntime: { getModel: (_provider: string, id: string) => models.get(id) },
    getAvailableThinkingLevels: () => ["off"],
    setModel: async (target: { readonly provider: string; readonly id: string; readonly reasoning: boolean }) => {
      if (target.id === "fail") {
        native.setActiveTools(["read"]);
        throw new Error("model switch refused after hook");
      }
      currentModel = target;
      native.setActiveTools(["read", "grep"]);
    },
    setThinkingLevel: () => {},
  };
  return { native, sdk };
}

test("Pi SDK emits tool changes from handled prompt/steer commands and compaction_end", async () => {
  const { native, sdk } = configureSdkFixture();
  mocks.sdk.mockResolvedValue(sdk);
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  try {
    const handledPrompt = native.hold("/readonly");
    const promptPromise = session.prompt("/readonly");
    native.setActiveTools(["read"]);
    handledPrompt.resolve("handled");
    const promptOutcome = await promptPromise;
    expect(promptOutcome.kind).toBe("accepted");
    expect(session.tools().value).toEqual(["read"]);

    await session.prompt("start turn");
    const steerOutcome = await session.steer?.("/steer-tools");
    expect(steerOutcome?.kind).toBe("accepted");
    expect(session.tools().value).toEqual(["read", "edit"]);

    native.setActiveTools(["read", "bash", "edit"]);
    native.emit({ type: "compaction_end", reason: "threshold", result: { summary: "ok" }, aborted: false });
    expect(session.tools().value).toEqual(["read", "bash", "edit"]);
    native.end();
    await settle();
  } finally { native.release(); await session.dispose(); }
});

test("Pi SDK emits tool changes from configure hooks before the configure response (accepted or failed)", async () => {
  const { native, sdk } = configureSdkFixture();
  mocks.sdk.mockResolvedValue(sdk);
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  try {
    const okConfigure = await session.configure?.({ model: "openai/next" });
    expect(okConfigure?.kind).toBe("accepted");
    expect(session.tools().value).toEqual(["read", "grep"]);
    expect(toolsFrames(session).at(-1)?.seq ?? 0).toBeLessThan(okConfigure?.response.seq ?? 0);

    const failedConfigure = await session.configure?.({ model: "openai/fail" });
    expect(failedConfigure?.kind).toBe("rejected");
    expect(session.tools().value).toEqual(["read"]);
    expect(toolsFrames(session).at(-1)?.seq ?? 0).toBeLessThan(failedConfigure?.response.seq ?? 0);
  } finally { native.release(); await session.dispose(); }
});
