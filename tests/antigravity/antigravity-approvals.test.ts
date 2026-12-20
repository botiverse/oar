import { expect, test } from "vitest";
import { antigravityAcpArgs, antigravityAcpProfile, antigravitySession } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { acpLaunchArgs } from "../../packages/oar/src/shared/acp/launch-args.js";

const unavailable = { kind: "available", via: "executable", command: "oar-must-not-spawn" } as const;

test("omitted, host and decline approvals select the matching Antigravity launch", () => {
  expect(antigravityAcpArgs()).toEqual(["acp", "--dangerously-skip-permissions", "--process-per-session"]);
  expect(antigravityAcpArgs(process.env, { cwd: "/work", approvals: "host" })).toEqual(["acp", "--process-per-session"]);
  expect(antigravityAcpArgs(process.env, { cwd: "/work", approvals: "decline" })).toEqual(["acp", "--process-per-session"]);
  expect(antigravityAcpArgs({ GEMINI_HOME: "/tmp/gemini" }, { cwd: "/work", approvals: "host" })).toEqual(["acp", "--process-per-session", "--gemini-dir", "/tmp/gemini"]);
});

test("explicit approvals keep the non-bypass launch with host launchArgs", () => {
  const profile = { ...antigravityAcpProfile, args: (options: Parameters<typeof antigravityAcpArgs>[1]) => antigravityAcpArgs({}, options) };
  expect(acpLaunchArgs(profile, { cwd: "/work", approvals: "host", launchArgs: ["--flag", "value"] }))
    .toEqual(["acp", "--process-per-session", "--flag", "value"]);
});

test("approvals refuse a launchArg that skips permission prompts before anything starts", async () => {
  await expect(antigravitySession(unavailable, { cwd: "/", approvals: "host", launchArgs: ["--dangerously-skip-permissions"] }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs", message: "Antigravity approvals cannot be combined with launchArgs that skip permission prompts" });
});
