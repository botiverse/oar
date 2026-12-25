import { expect, test, vi } from "vitest";
import { createMiniMaxCodeRuntime } from "../../../packages/oar/src/community/minimax-code/index.js";
import { minimaxCodeAcpProfile } from "../../../packages/oar/src/community/minimax-code/session.js";
import type { AvailableInstallation } from "../../../packages/oar/src/contracts/installation.js";
import { installedSessionCapabilities } from "../../../packages/oar/src/contracts/runtime.js";
import type { SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import type { JsonRecord } from "../../../packages/oar/src/shared/json.js";

const cwd = process.cwd();
const runtime = createMiniMaxCodeRuntime();
const refusal = { name: "UnsupportedOptionError", option: "approvals" };
const executable = { kind: "available", via: "executable", command: "mcode-must-not-start" } as const;

test.each<AvailableInstallation>([
  { kind: "available", via: "bundled" }, executable,
  ...["unknown", "0.8.7", "0.8.8-rc.1"].map(version => ({ ...executable, version })),
])("declares and enforces the same approval refusal before launch for %j", async installation => {
  const capabilities = installedSessionCapabilities(runtime, installation);
  const message = capabilities.refusedSessionOptions?.approvals;
  expect(message).toContain("0.8.8");
  for (const approvals of ["host", "decline"] as const) {
    await expect(runtime.session(installation, { cwd, approvals, appendSystemPrompt: "private instructions" }))
      .rejects.toMatchObject({ ...refusal, message });
  }
});

test.each(["0.8.8", "0.9.0"])("offers approvals on mcode %s and retains separate option refusals", async version => {
  const installation = { ...executable, version };
  const refused = installedSessionCapabilities(runtime, installation).refusedSessionOptions;
  expect(refused?.approvals).toBeUndefined();
  expect(refused?.nativePermissions).toBeTruthy();
  expect(refused?.userQuestions).toBeTruthy();
  expect(refused?.launchArgs).toBeTruthy();
  await expect(runtime.session(installation, { cwd, approvals: "host", nativePermissions: "inherit" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "nativePermissions" });
  await expect(runtime.session(installation, { cwd, approvals: "decline", launchArgs: ["--profile", "other"] }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
});

function selector(currentValue = "default") {
  return {
    type: "select", id: "permissionMode", name: "Permission mode", category: "_permission", currentValue,
    options: [
      { value: "default", name: "Ask" },
      { value: "auto", name: "Auto" },
      { value: "bypassPermissions", name: "Full access" },
    ],
    _meta: { "minimax-code/scope": "process" },
  };
}

function menu(...entries: JsonRecord[]) {
  // The plan selector and the session mode are deliberately unrelated.
  return {
    modes: { currentModeId: "plan" },
    configOptions: [{ id: "mode", type: "select", currentValue: "plan" }, ...entries],
  };
}

function configure(options: SessionOptions, response: JsonRecord, answer: unknown = menu(selector())) {
  const request = vi.fn(async (_method: string, _params: JsonRecord) => {
    if (answer instanceof Error) { throw answer; }
    return answer;
  });
  if (!minimaxCodeAcpProfile.configureSession) { throw new Error("missing permission setup"); }
  return { request, result: minimaxCodeAcpProfile.configureSession({ options, request, response, sessionId: "mvs_test" }) };
}

test("omitting approvals leaves a missing menu and a saved bypass untouched", async () => {
  for (const response of [{}, menu(selector("bypassPermissions"))]) {
    const { request, result } = configure({ cwd }, response);
    await result;
    expect(request).not.toHaveBeenCalled();
  }
});

test.each(["default", "auto", "bypassPermissions"])("sets the process policy on resume from %s without changing plan mode", async mode => {
  for (const approvals of ["host", "decline"] as const) {
    const { request, result } = configure({ cwd, resume: "mvs_test", approvals }, menu(selector(mode)));
    await result;
    expect(request.mock.calls).toEqual([[
      "session/set_config_option", { sessionId: "mvs_test", configId: "permissionMode", value: "default" },
    ]]);
  }
});

const ask = selector();
const bypass = selector("bypassPermissions");
const invalid: [string, JsonRecord][] = [
  ["missing menu", {}],
  ["only plan mode", menu()],
  ["ambiguous selector", menu(ask, bypass)],
  ["non-select control", menu({ ...ask, type: "boolean" })],
  ["unrelated category", menu({ ...ask, category: "model" })],
  ["missing scope", menu({ ...ask, _meta: {} })],
  ["profile-wide setter", menu({ ...ask, _meta: { "minimax-code/scope": "profile" } })],
  ["unknown active mode", menu(selector("off"))],
  ["no active value", menu({ ...ask, currentValue: null })],
  ["full access only", menu({ ...bypass, options: [{ value: "bypassPermissions", name: "Ask" }] })],
  ["ambiguous default", menu({ ...ask, options: [...ask.options, { value: "default" }] })],
  ["missing active choice", menu({ ...bypass, options: [{ value: "default" }] })],
];

test.each(invalid)("refuses before mutating a selector with %s", async (_label, response) => {
  const { request, result } = configure({ cwd, approvals: "host" }, response);
  await expect(result).rejects.toMatchObject(refusal);
  expect(request).not.toHaveBeenCalled();
});

test.each<[string, unknown]>([
  ...invalid, ["empty reply", null], ["ignored change", menu(bypass)], ["auto fallback", menu(selector("auto"))],
])("refuses a setter reply with %s without a fallback request", async (_label, answer) => {
  const { request, result } = configure({ cwd, approvals: "decline" }, menu(bypass), answer);
  await expect(result).rejects.toMatchObject(refusal);
  expect(request).toHaveBeenCalledTimes(1);
});

test("a native refusal propagates even if open already reported default", async () => {
  const error = new Error("configuration locked");
  const { request, result } = configure({ cwd, approvals: "host" }, menu(ask), error);
  await expect(result).rejects.toBe(error);
  expect(request).toHaveBeenCalledTimes(1);
});
