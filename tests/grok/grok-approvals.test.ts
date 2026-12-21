import { expect, test } from "vitest";
import { grokAcpProfile, grokSession } from "../../packages/oar/src/runtimes/grok/session.js";
import { acpLaunchArgs } from "../../packages/oar/src/shared/acp/launch-args.js";

const unavailable = { kind: "available", via: "executable", command: "oar-must-not-spawn" } as const;
const init = {};

test("omitted, host and decline approvals select the matching Grok launch modes", () => {
  expect(acpLaunchArgs(grokAcpProfile, { cwd: "/work" })).toEqual(["agent", "--always-approve", "--no-leader", "stdio"]);
  expect(acpLaunchArgs(grokAcpProfile, { cwd: "/work", approvals: "host" })).toEqual(["--permission-mode", "default", "agent", "--no-leader", "stdio"]);
  expect(acpLaunchArgs(grokAcpProfile, { cwd: "/work", approvals: "decline" })).toEqual(["--permission-mode", "dontAsk", "agent", "--no-leader", "stdio"]);
  expect(grokAcpProfile.sessionMeta?.({ cwd: "/work" }, init)).toEqual({ yoloMode: true });
  expect(grokAcpProfile.sessionMeta?.({ cwd: "/work", approvals: "host" }, init)).toEqual({});
  expect(grokAcpProfile.sessionMeta?.({ cwd: "/work", approvals: "decline" }, init)).toEqual({});
});

test("launchArgs join before stdio after the explicit approval mode", () => {
  expect(acpLaunchArgs(grokAcpProfile, { cwd: "/work", approvals: "host", launchArgs: ["--flag", "value"] }))
    .toEqual(["--permission-mode", "default", "agent", "--no-leader", "--flag", "value", "stdio"]);
});

test.each(["--always-approve", "--always-approve=true", "--yolo", "--yolo=true", "--permission-mode", "--permission-mode=bypassPermissions"])("approvals refuse launchArgs %s before anything starts", async (flag) => {
  await expect(grokSession(unavailable, { cwd: "/", approvals: "host", launchArgs: [flag] }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs", message: "Grok approvals cannot be combined with launchArgs that auto-approve tool executions" });
});
