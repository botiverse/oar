import { expect, test, vi } from "vitest";
import { createOiRuntime } from "../../../packages/oar/src/community/oi/index.js";
import { oiAcpProfile, oiRpcArgs } from "../../../packages/oar/src/community/oi/session.js";
import { installedSessionCapabilities } from "../../../packages/oar/src/contracts/runtime.js";
import { UnsupportedOptionError } from "../../../packages/oar/src/contracts/errors.js";
import type { ExecutableInstallation } from "../../../packages/oar/src/contracts/installation.js";
import type { SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import type { JsonRecord } from "../../../packages/oar/src/shared/json.js";

const runtime = createOiRuntime();
const cwd = process.cwd();
const unsupported = { name: "UnsupportedOptionError", option: "approvals" };
const installation: ExecutableInstallation = {
  kind: "available", via: "executable", command: "oi-must-not-start",
};

test.each(["0.1.21", "0.1.22-rc.1", "unknown", undefined])("oi %s refuses both approval modes before launch", async version => {
  const found = version === undefined ? installation : { ...installation, version };
  const declared = installedSessionCapabilities(runtime, found);
  const reason = declared.refusedSessionOptions?.approvals;
  expect(reason).toContain("0.1.22");
  for (const approvals of ["host", "decline"] as const) {
    await expect(runtime.session(found, { cwd, approvals })).rejects.toMatchObject({ ...unsupported, message: reason });
  }
});

test.each(["0.1.22", "0.1.22+build.4", "0.2.0"])("oi %s offers approvals without relaxing unrelated refusals", async version => {
  const found = { ...installation, version };
  const declared = installedSessionCapabilities(runtime, found);
  expect(declared.refusedSessionOptions?.approvals).toBeUndefined();
  expect(declared.refusedSessionOptions?.launchArgs).toBeTruthy();
  expect(declared.refusedSessionOptions?.userQuestions).toBeTruthy();
  await expect(runtime.session(found, { cwd, approvals: "host", launchArgs: ["--yolo"] }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
});

test.each(["host", "decline"] as const)("oi %s never combines the permission setter with --yolo", approvals => {
  expect(oiRpcArgs({ cwd, approvals })).toEqual(["rpc"]);
  expect(oiRpcArgs({ cwd, approvals, nativePermissions: "inherit" })).toEqual(["rpc"]);
  expect(oiRpcArgs({ cwd, approvals, ephemeral: true })).toEqual(["rpc", "--no-save"]);
  expect(oiRpcArgs({ cwd, approvals, resume: "saved" })).toEqual(["rpc"]);
});

function selector(currentValue: string) {
  return {
    id: "mode", category: "mode", type: "select", currentValue,
    options: ["yolo", "auto", "ask", "read-only"].map(value => ({ value, name: value })),
  };
}

function reply(current: string) {
  return { configOptions: [{ id: "model", type: "select", currentValue: "demo" }, selector(current)] };
}

function exchange(options: SessionOptions, response: JsonRecord, answer: unknown = reply("ask")) {
  const request = vi.fn(async (_method: string, _params: JsonRecord) => {
    if (answer instanceof Error) { throw answer; }
    return answer;
  });
  if (!oiAcpProfile.configureSession) { throw new Error("Missing oi permission setup"); }
  return {
    request,
    result: oiAcpProfile.configureSession({ request, sessionId: "oi-session", response, options }),
  };
}

test("omitted approvals keep both unattended and inherited sessions compatible with an older menu", async () => {
  for (const options of [{ cwd }, { cwd, nativePermissions: "inherit" }] as const) {
    const { result, request } = exchange(options, {});
    await result;
    expect(request).not.toHaveBeenCalled();
  }
});

test.each(["ask", "auto", "yolo", "read-only"])("selects and verifies a safe mode on resume from %s", async current => {
  const target = current === "read-only" ? current : "ask";
  const response = { ...reply(current), modes: { currentModeId: current } };
  const options = { cwd, resume: "oi-session", nativePermissions: "inherit" } as const;
  for (const approvals of ["host", "decline"] as const) {
    const { result, request } = exchange({ ...options, approvals }, response, reply(target));
    await result;
    expect(request.mock.calls).toEqual([[
      "session/set_config_option", { sessionId: "oi-session", configId: "mode", value: target },
    ]]);
  }
});

const ask = selector("ask");
const yolo = selector("yolo");
const invalidMenus: [string, JsonRecord][] = [
  ["a missing menu", {}],
  ["a modes report alone", { modes: { currentModeId: "ask" } }],
  ["a different setting", { configOptions: [{ ...ask, id: "effort" }] }],
  ["a wrong category", { configOptions: [{ ...ask, category: "model" }] }],
  ["a free-form value", { configOptions: [{ ...ask, type: "text" }] }],
  ["duplicate selectors", { configOptions: [ask, yolo] }],
  ["an unknown mode", reply("future-mode")],
  ["contradictory modes", { ...reply("ask"), modes: { currentModeId: "yolo" } }],
  ["a missing active choice", { configOptions: [{ ...yolo, options: [{ value: "ask" }] }] }],
  ["a missing ask choice", { configOptions: [{ ...yolo, options: [{ value: "yolo" }] }] }],
  ["duplicate ask choices", { configOptions: [{ ...ask, options: [...ask.options, { value: "ask" }] }] }],
];

test.each(invalidMenus)("refuses %s before attempting a mode change", async (_label, response) => {
  const { result, request } = exchange({ cwd, approvals: "host" }, response);
  await expect(result).rejects.toMatchObject(unsupported);
  expect(request).not.toHaveBeenCalled();
});

test.each<[string, unknown]>([
  ...invalidMenus, ["a null reply", null], ["a stale yolo reply", reply("yolo")], ["auto", reply("auto")],
])("refuses %s in the setter response without retrying in bypass", async (_label, answer) => {
  const { result, request } = exchange({ cwd, approvals: "decline" }, reply("yolo"), answer);
  await expect(result).rejects.toMatchObject(unsupported);
  expect(request).toHaveBeenCalledTimes(1);
});

test("never accepts a read-only to ask downgrade", async () => {
  const { result } = exchange({ cwd, approvals: "host" }, reply("read-only"), reply("ask"));
  await expect(result).rejects.toBeInstanceOf(UnsupportedOptionError);
});

test("propagates a native mode refusal even when the initial selector already showed ask", async () => {
  const failure = new Error("native request refused");
  const { result, request } = exchange({ cwd, approvals: "host" }, reply("ask"), failure);
  await expect(result).rejects.toBe(failure);
  expect(request).toHaveBeenCalledTimes(1);
});
