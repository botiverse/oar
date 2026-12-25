import { expect, test, vi } from "vitest";
import { createVibeRuntime } from "../../../packages/oar/src/community/vibe/index.js";
import { configureVibeApprovals, vibeEnvironment } from "../../../packages/oar/src/community/vibe/approvals.js";
import type { ExecutableInstallation } from "../../../packages/oar/src/contracts/installation.js";
import { installedSessionCapabilities } from "../../../packages/oar/src/contracts/runtime.js";
import type { SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import type { JsonRecord } from "../../../packages/oar/src/shared/json.js";

const runtime = createVibeRuntime();
const cwd = process.cwd();
const executable: ExecutableInstallation = {
  kind: "available", via: "executable", command: "must-not-run-vibe-acp",
};
const refusal = { name: "UnsupportedOptionError", option: "approvals" };

test.each([undefined, "unknown", "3.2.1", "3.2.8", "3.2.9-rc.1"])("Vibe %s refuses host and decline before spawn", async version => {
  const installation = version === undefined ? executable : { ...executable, version };
  const reason = installedSessionCapabilities(runtime, installation).refusedSessionOptions?.approvals;
  expect(reason).toContain("3.2.9");
  await Promise.all((["host", "decline"] as const).map(async approvals => {
    await expect(runtime.session(installation, { cwd, approvals })).rejects.toMatchObject({ ...refusal, message: reason });
  }));
});

test("a bundled installation cannot advertise approvals", async () => {
  const bundled = { kind: "available", via: "bundled" } as const;
  expect(installedSessionCapabilities(runtime, bundled).refusedSessionOptions?.approvals).toBeTruthy();
  await expect(runtime.session(bundled, { cwd, approvals: "host" })).rejects.toMatchObject(refusal);
});

test.each(["3.2.9", "3.3.0"])("Vibe %s supports approvals without changing unrelated refusals", async version => {
  const installation = { ...executable, version };
  const refused = installedSessionCapabilities(runtime, installation).refusedSessionOptions;
  expect(refused?.approvals).toBeUndefined();
  expect(refused?.launchArgs).toBeTruthy();
  expect(refused?.nativePermissions).toBeTruthy();
  await expect(runtime.session(installation, { cwd, approvals: "host", launchArgs: ["--yolo"] }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
  await expect(runtime.session(installation, { cwd, approvals: "decline", nativePermissions: "inherit" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "nativePermissions" });
});

test.each(["host", "decline"] as const)("Vibe %s owns all spellings of the child policy settings", approvals => {
  const env = Object.freeze({
    VIBE_HOME: "/tmp/test",
    vibe_enable_auto_approve: "true",
    Vibe_Bypass_Tool_Permissions: "1",
    VIBE_DEFAULT_APPROVAL_POLICY: "auto-approve",
    vibe_default_approval_policy: "accept-edits",
    VIBE_EXTRA_SETTING: null,
  });
  const before = process.env.VIBE_DEFAULT_APPROVAL_POLICY;
  const child = vibeEnvironment({ cwd, env, approvals });
  expect(child).toMatchObject({
    VIBE_HOME: "/tmp/test",
    VIBE_ENABLE_AUTO_APPROVE: "false",
    VIBE_BYPASS_TOOL_PERMISSIONS: "false",
    VIBE_DEFAULT_APPROVAL_POLICY: "ask",
  });
  expect(child.VIBE_EXTRA_SETTING).toBeUndefined();
  for (const key of ["VIBE_ENABLE_AUTO_APPROVE", "VIBE_BYPASS_TOOL_PERMISSIONS", "VIBE_DEFAULT_APPROVAL_POLICY"]) {
    expect(Object.keys(child).filter(name => name.toUpperCase() === key)).toEqual([key]);
  }
  expect(process.env.VIBE_DEFAULT_APPROVAL_POLICY).toBe(before);
  expect(env.VIBE_DEFAULT_APPROVAL_POLICY).toBe("auto-approve");
});

test("without approvals Vibe keeps the native launch policy and does not require mode reporting", async () => {
  const env = { VIBE_ENABLE_AUTO_APPROVE: "true", VIBE_BYPASS_TOOL_PERMISSIONS: "true", VIBE_DEFAULT_APPROVAL_POLICY: "auto-approve" };
  expect(vibeEnvironment({ cwd, env })).toMatchObject(env);
  const request = vi.fn();
  await configureVibeApprovals({ request, sessionId: "saved", options: { cwd }, response: {} });
  expect(request).not.toHaveBeenCalled();
});

function selector(currentValue = "ask") {
  return {
    id: "mode", category: "mode", type: "select", currentValue,
    options: ["ask", "accept-edits"].map(value => ({ name: value, value })),
  };
}

function opening(current = "ask") {
  return {
    configOptions: [selector(current)],
    modes: { currentModeId: current, availableModes: [{ id: "ask" }, { id: "accept-edits" }] },
  };
}

function negotiate(options: SessionOptions, response: JsonRecord, answer: unknown) {
  const request = vi.fn(async (_method: string, _params: JsonRecord) => {
    if (answer instanceof Error) { throw answer; }
    return answer;
  });
  return { request, result: configureVibeApprovals({ request, response, sessionId: "saved", options }) };
}

test.each(["ask", "accept-edits"])("reasserts ask when loading a session reporting %s", async current => {
  const { request, result } = negotiate({ cwd, resume: "saved", approvals: "decline" }, opening(current), { configOptions: [selector()] });
  await result;
  expect(request.mock.calls).toEqual([["session/set_config_option", { sessionId: "saved", configId: "mode", value: "ask" }]]);
});

const ask = selector();
const malformed: [string, JsonRecord][] = [
  ["missing selector", {}],
  ["two selectors", { configOptions: [ask, ask] }],
  ["different category", { configOptions: [{ ...ask, category: "model" }] }],
  ["wrong type", { configOptions: [{ ...ask, type: "boolean" }] }],
  ["missing ask", { configOptions: [{ ...ask, options: [] }] }],
  ["duplicate ask", { configOptions: [{ ...ask, options: [...ask.options, { value: "ask" }] }] }],
  ["unrecognized policy", { configOptions: [selector("custom")] }],
  ["auto-approve still selectable", { configOptions: [{ ...ask, options: [...ask.options, { value: "auto-approve" }] }] }],
  ["contradictory current mode", { ...opening(), modes: opening("accept-edits").modes }],
  ["bypass still offered in modes", {
    ...opening(), modes: { currentModeId: "ask", availableModes: [{ id: "ask" }, { id: "auto-approve" }] },
  }],
];

test.each<[string, JsonRecord]>([
  ...malformed.map(([label, data]): [string, JsonRecord] => [label, { modes: opening().modes, ...data }]),
  ["missing initial modes", { configOptions: [ask] }],
  ["empty mode list", { ...opening(), modes: { currentModeId: "ask", availableModes: [] } }],
])("Vibe refuses an unsafe opening before a setter call (%s)", async (_label, response) => {
  const { request, result } = negotiate({ cwd, approvals: "host" }, response, null);
  await expect(result).rejects.toMatchObject(refusal);
  expect(request).not.toHaveBeenCalled();
});

test.each<[string, unknown]>([
  ...malformed, ["missing response", null], ["edits still auto-approved", opening("accept-edits")],
])("Vibe refuses an unsafe setter reply without retrying (%s)", async (_label, answer) => {
  const { request, result } = negotiate({ cwd, approvals: "decline" }, opening(), answer);
  await expect(result).rejects.toMatchObject(refusal);
  expect(request).toHaveBeenCalledTimes(1);
});

test("a rejected policy change fails the open even when the initial mode was ask", async () => {
  const failure = new Error("native policy switch refused");
  const { result } = negotiate({ cwd, approvals: "host" }, opening(), failure);
  await expect(result).rejects.toBe(failure);
});
