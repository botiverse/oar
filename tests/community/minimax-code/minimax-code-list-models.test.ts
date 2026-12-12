import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { RequestError } from "../../../packages/oar/node_modules/@agentclientprotocol/sdk/dist/acp.js";
import { startAcpProcess } from "../../../packages/oar/src/shared/acp/process.js";
import { createMiniMaxCodeRuntime } from "../../../packages/oar/src/community/minimax-code/index.js";
import { miniMaxCodeListModels, projectMiniMaxCodeModels } from "../../../packages/oar/src/community/minimax-code/list-models.js";

const acp = vi.hoisted(() => ({
  kill: vi.fn<() => void>(),
  request: vi.fn<(method: string, params?: unknown, options?: unknown) => Promise<unknown>>(),
}));

vi.mock("../../../packages/oar/src/shared/acp/process.js", () => ({
  startAcpProcess: vi.fn(() => ({
    connection: { agent: { request: acp.request } },
    spawned: Promise.resolve(),
    exited: Promise.resolve(0),
    closed: false,
    exitCode: null,
    kill: acp.kill,
  })),
  // oxlint-disable-next-line eslint/max-params -- Mirrors the production deadline wrapper signature.
  withAcpDeadline: vi.fn(async (_runtime: unknown, _method: string, _timeoutMs: number | null, send: () => Promise<unknown>) => send()),
}));

afterEach(() => {
  acp.kill.mockReset();
  acp.request.mockReset();
});

const installation = { kind: "available", via: "executable", command: "mcode", version: "0.8.8" } as const;

function modelChoice(value: string, name: string, thinking: Record<string, unknown>): Record<string, unknown> {
  const [providerId, modelId] = value.split("/");
  return { value, name, description: "MiniMax", _meta: { "minimax-code/model": { providerId, modelId: modelId?.split("#")[0], variant: "thinking", thinking } } };
}

/** The `session/new` answer of mcode 0.8.8 signed in to a Global MiniMax account, trimmed to the config options. */
const signedIn = {
  sessionId: "mvs_listing",
  configOptions: [
    { type: "select", id: "permissionMode", category: "_permission", currentValue: "auto", options: [{ value: "default" }, { value: "auto" }, { value: "bypassPermissions" }] },
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "minimax/MiniMax-M3.1-Flash",
      options: [
        modelChoice("minimax/MiniMax-M4", "M4", { mode: "forced_on", defaultEffort: "max", effortOptions: ["low", "medium", "high", "xhigh", "max"] }),
        modelChoice("minimax/MiniMax-M3.1-Flash", "M3.1-Flash", { mode: "forced_on", defaultEffort: "default", effortOptions: ["default", "low", "medium", "high", "xhigh", "max"] }),
        modelChoice("minimax/MiniMax-M3#none-thinking", "M3", { mode: "switchable" }),
        modelChoice("minimax/MiniMax-M3#thinking", "M3 · thinking", { mode: "switchable" }),
      ],
    },
    { type: "select", id: "thinkingEffort", category: "thought_level", currentValue: "default", options: ["default", "low", "medium", "high", "xhigh", "max"].map((value) => ({ value })) },
    { type: "select", id: "contextWindow", category: "model_config", currentValue: "512000", options: [{ value: "512000" }, { value: "1000000" }] },
  ],
};

test("each model lists its own effort menu, ids keep their variant, and only the model in effect is the default", () => {
  expect(projectMiniMaxCodeModels(signedIn)).toEqual([
    { id: "minimax/MiniMax-M4", displayName: "M4", effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "max" },
    { id: "minimax/MiniMax-M3.1-Flash", displayName: "M3.1-Flash", default: true, effortLevels: ["default", "low", "medium", "high", "xhigh", "max"], defaultEffort: "default" },
    // Neither M3 takes the menu of the model in effect.
    { id: "minimax/MiniMax-M3#none-thinking", displayName: "M3" },
    { id: "minimax/MiniMax-M3#thinking", displayName: "M3 · thinking" },
  ]);
});

test("only the model in effect falls back to the session's thought_level menu", () => {
  expect(projectMiniMaxCodeModels({
    configOptions: [
      { id: "model", category: "model", currentValue: "p/a", options: [{ value: "p/a", name: "A" }, { value: "p/b", name: "B" }] },
      { id: "thinkingEffort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
    ],
  })).toEqual([
    { id: "p/a", displayName: "A", default: true, effortLevels: ["low", "high"], defaultEffort: "high" },
    { id: "p/b", displayName: "B" },
  ]);
});

test("a default effort outside the model's levels is left out", () => {
  expect(projectMiniMaxCodeModels({
    configOptions: [{ id: "model", currentValue: "p/a", options: [modelChoice("p/a", "p/a", { defaultEffort: "auto", effortOptions: ["low", "high"] })] }],
  })).toEqual([{ id: "p/a", default: true, effortLevels: ["low", "high"] }]);
});

test("an answer without a model option projects nothing", () => {
  expect(projectMiniMaxCodeModels({ configOptions: [{ id: "permissionMode", currentValue: "auto" }] })).toBeUndefined();
  expect(projectMiniMaxCodeModels(null)).toBeUndefined();
});

test("the lister opens a session in the listing directory, closes it, and ends mcode", async () => {
  acp.request.mockImplementation(async (method) => {
    switch (method) {
      case "initialize":
        return { agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, close: {} } } };
      case "session/new":
        return signedIn;
      case "session/close":
        return {};
      default:
        throw new Error(`unexpected ${method}`);
    }
  });
  const listed = await miniMaxCodeListModels(installation, { cwd: "workspace" });
  expect(listed).toMatchObject({ kind: "ok", models: expect.arrayContaining([expect.objectContaining({ id: "minimax/MiniMax-M4" })]) });
  expect(acp.request.mock.calls.map(([method]) => method)).toEqual(["initialize", "session/new", "session/close"]);
  expect(acp.request.mock.calls[2]?.[1]).toEqual({ sessionId: "mvs_listing" });
  expect(vi.mocked(startAcpProcess).mock.calls.at(-1)?.[1]).toEqual(["acp"]);
  expect(vi.mocked(startAcpProcess).mock.calls.at(-1)?.[3]).toMatchObject({ cwd: path.resolve("workspace") });
  expect(acp.kill).toHaveBeenCalledOnce();
});

test("without a sign-in the lister reports unauthenticated", async () => {
  acp.request.mockImplementation(async (method) => {
    if (method === "initialize") {
      return {};
    }
    throw new RequestError(-32_000, "Authentication required: Run `mcode login` and try again.");
  });
  await expect(miniMaxCodeListModels(installation)).resolves.toEqual({
    kind: "unauthenticated",
    detail: "Authentication required: Run `mcode login` and try again.",
  });
  expect(acp.kill).toHaveBeenCalledOnce();
});

test("an mcode that ends mid-handshake fails the listing and is not left running", async () => {
  acp.request.mockImplementation(async (method) => {
    if (method === "initialize") {
      return {};
    }
    throw new Error("ACP connection closed");
  });
  await expect(miniMaxCodeListModels(installation)).rejects.toThrow(/Failed to list MiniMax Code models: ACP connection closed/u);
  expect(acp.kill).toHaveBeenCalledOnce();
});

test("an mcode that never answers is ended at the deadline", async () => {
  acp.request.mockImplementation(async (method) => (method === "initialize" ? {} : new Promise(() => {})));
  await expect(miniMaxCodeListModels(installation, { timeoutMs: 50 })).rejects.toThrow(/timed out/u);
  expect(acp.kill).toHaveBeenCalled();
});

test("a non-executable installation is unsupported", async () => {
  await expect(miniMaxCodeListModels({ kind: "available", via: "bundled", version: "0.8.8" })).resolves.toMatchObject({ kind: "unsupported" });
});

test("the runtime exposes the lister", () => {
  expect(typeof createMiniMaxCodeRuntime().listModels).toBe("function");
});
