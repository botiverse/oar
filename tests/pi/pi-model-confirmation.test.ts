import { afterEach, expect, test, vi } from "vitest";
import { ModelConfirmationError, RuntimeFailureError } from "../../packages/oar/src/index.js";
import { createPiSession } from "../../packages/oar/src/runtimes/pi/session.js";
import { createPiRuntime } from "../../packages/oar/src/runtimes/pi/index.js";
import { openPiAgentSession } from "../../packages/oar/src/runtimes/pi/open.js";

const sdk = vi.hoisted(() => ({
  getAgentDir: () => "/fake/agent",
  SettingsManager: { create: () => ({ getProjectSettings: () => ({}), getGlobalSettings: () => ({}) }), inMemory: vi.fn(() => ({ getProjectSettings: () => ({}), getGlobalSettings: () => ({}) })), },
  SessionManager: { create: () => ({}) },
  createAgentSessionServices: vi.fn(async (_options: { resourceLoaderOptions?: Record<string, unknown> & { appendSystemPromptOverride?: (base: string[]) => string[] } }) => ({})),
  createAgentSessionFromServices: vi.fn(),
  ModelRegistry: class { getApiKeyAndHeaders() { return { ok: false }; } },
}));
vi.mock("@earendil-works/pi-coding-agent", () => sdk);
vi.mock("../../packages/oar/src/runtimes/pi/static-modules.js", () => ({ preparePi: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });

function fakeServices(model: { provider: string; id: string } | undefined) {
  vi.stubEnv("PI_OFFLINE", "0");
  const selected = { provider: "fixture", id: "requested" };
  const lookup = vi.fn(() => selected);
  sdk.createAgentSessionServices.mockResolvedValue({ modelRuntime: { getModel: lookup } });
  const session = { model, dispose: vi.fn(), bindExtensions: vi.fn(), extensionRunner: { emit: vi.fn() }, subscribe: vi.fn(() => () => {}), getActiveToolNames: () => [] };
  sdk.createAgentSessionFromServices.mockResolvedValue({ session });
  return { selected, lookup, session };
}

test.each([undefined, { provider: "fixture", id: "other" }])("Pi disposes a session whose model readback did not confirm its selection: %j", async (model) => {
  const { selected, lookup, session } = fakeServices(model);
  const opening = createPiSession()({ kind: "available", via: "bundled" }, { cwd: "/work", model: "fixture/requested" });
  await expect(opening).rejects.toBeInstanceOf(ModelConfirmationError);
  await expect(opening).rejects.toMatchObject({ requested: "fixture/requested", reported: model === undefined ? null : "fixture/other",
    message: `pi did not apply model fixture/requested: the session reports ${model === undefined ? "no model" : "fixture/other"}` });
  await expect(opening).rejects.not.toHaveProperty("catalogSelectorIds");
  expect(lookup).toHaveBeenCalledWith("fixture", "requested");
  expect(sdk.createAgentSessionFromServices).toHaveBeenCalledWith(expect.objectContaining({ model: selected }));
  expect(session.dispose).toHaveBeenCalledOnce();
  expect(session.bindExtensions).not.toHaveBeenCalled();
});

test("an unregistered Pi model keeps model_unavailable rather than becoming a confirmation mismatch", async () => {
  vi.stubEnv("PI_OFFLINE", "0");
  sdk.createAgentSessionServices.mockResolvedValue({ modelRuntime: { getModel: () => undefined } });
  const opening = openPiAgentSession({ cwd: "/work", model: "fixture/missing" });
  await expect(opening).rejects.toBeInstanceOf(RuntimeFailureError);
  await expect(opening).rejects.toMatchObject({ failure: "model_unavailable" });
  expect(sdk.createAgentSessionFromServices).not.toHaveBeenCalled();
});

test("Pi host-only sessions exclude native resources while preserving settings and extension binding", async () => {
  const { session } = fakeServices({ provider: "fixture", id: "requested" });
  await createPiSession()({ kind: "available", via: "bundled" }, { cwd: "/work", userConfiguration: "exclude" });
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]).toMatchObject({
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: "",
      appendSystemPrompt: [],
    },
  });
  expect(sdk.SettingsManager.inMemory).toHaveBeenCalledOnce();
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]).toHaveProperty("settingsManager");
  expect(session.bindExtensions).toHaveBeenCalledOnce();
});

test("Pi applies an MCP-only exclusion without dropping native settings", async () => {
  const { session } = fakeServices({ provider: "fixture", id: "requested" });
  await createPiSession()({ kind: "available", via: "bundled" }, { cwd: "/work", userConfiguration: { exclude: ["mcp"] } });
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]).toMatchObject({ resourceLoaderOptions: { noExtensions: true } });
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]).not.toMatchObject({ resourceLoaderOptions: { noSkills: true } });
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]).not.toMatchObject({ resourceLoaderOptions: { noThemes: true } });
  expect(sdk.SettingsManager.inMemory).not.toHaveBeenCalled();
  expect(session.bindExtensions).toHaveBeenCalledOnce();
});

// One at a time: with two opens at once, Vitest gives the second the real SDK, which reads the developer's own ~/.pi/agent.
test.each(["include", { exclude: [] }] as const)("Pi normalizes include and empty exclusion without applying host-only controls: %j", async (userConfiguration) => {
  fakeServices({ provider: "fixture", id: "requested" });
  await createPiSession()({ kind: "available", via: "bundled" }, { cwd: "/work", userConfiguration });
  expect(sdk.SettingsManager.inMemory).not.toHaveBeenCalled();
  expect(sdk.createAgentSessionServices).not.toHaveBeenCalledWith({
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
  });
});

test("Pi maps individual exclusion categories without dropping native login or host append", async () => {
  const { session } = fakeServices({ provider: "fixture", id: "requested" });
  await createPiSession()({ kind: "available", via: "bundled" }, { cwd: "/work", userConfiguration: { exclude: ["instructions"] }, appendSystemPrompt: "host append" });
  expect(sdk.SettingsManager.inMemory).not.toHaveBeenCalled();
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]).toMatchObject({
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      systemPrompt: "",
      appendSystemPrompt: [],
    },
  });
  const loader = sdk.createAgentSessionServices.mock.calls[0]?.[0];
  expect(loader?.resourceLoaderOptions?.appendSystemPromptOverride?.([])).toEqual(["host append"]);
  expect(loader).not.toMatchObject({ resourceLoaderOptions: { noExtensions: true } });
  expect(loader).not.toMatchObject({ resourceLoaderOptions: { noThemes: true } });
  expect(session.bindExtensions).toHaveBeenCalledOnce();
});

test("Pi RPC keeps user configuration refusal before launch", async () => {
  const runtime = createPiRuntime({ execution: "subprocess" });
  expect(runtime.refusedSessionOptions?.userConfiguration).toBeTypeOf("string");
  await expect(runtime.session({ kind: "available", via: "bundled" }, { cwd: "/work", userConfiguration: "exclude" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "userConfiguration" });
});

test("Pi applies a settings-only exclusion without disabling inline MCP", async () => {
  const { session } = fakeServices({ provider: "fixture", id: "requested" });
  await createPiSession()({ kind: "available", via: "bundled" }, { cwd: "/work", userConfiguration: { exclude: ["settings"] } });
  expect(sdk.SettingsManager.inMemory).toHaveBeenCalledOnce();
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]).toMatchObject({ resourceLoaderOptions: { noThemes: true } });
  expect(sdk.createAgentSessionServices.mock.calls[0]?.[0]?.resourceLoaderOptions).not.toHaveProperty("noExtensions");
  expect(session.bindExtensions).toHaveBeenCalledOnce();
});

test("Pi refuses an explicit empty systemPrompt even when user instructions are excluded", async () => {
  await Promise.all((["exclude", { exclude: ["instructions"] }] as const).map(async (userConfiguration) => {
    await expect(createPiSession()({ kind: "available", via: "bundled" }, { cwd: "/work", userConfiguration, systemPrompt: "" }))
      .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "systemPrompt" });
  }));
  expect(sdk.createAgentSessionServices).not.toHaveBeenCalled();
});
