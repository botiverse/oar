import { prepareOpenCodeApprovals } from "../../packages/oar/src/runtimes/opencode/approvals.js";
import { expect, test } from "vitest";
import { opencodeRuntime } from "../../packages/oar/src/runtimes/opencode/index.js";

const installation = (version?: string) => ({
  kind: "available" as const, via: "executable" as const, command: "not-spawned",
  ...(version === undefined ? {} : { version }),
});

test.each(["1.19.6", "opencode v2.2.6", "2.2.7-beta.1", "2.2.7oops", "2.7.0junk", "3.0.0", "unknown", undefined])("unverified OpenCode %s refuses approvals", async version => {
  const installed = installation(version);
  expect(opencodeRuntime.sessionCapabilities(installed).refusedSessionOptions?.approvals).toBeDefined();
  for (const approvals of ["host", "decline"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- Each policy must fail before spawning.
    await expect(opencodeRuntime.session(installed, { cwd: "/work", approvals })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
  }
});

test.each(["opencode v2.2.7", "2.3.0", "opencode v2.7.0"])("OpenCode %s supports approvals without auto-approval flags", async version => {
  const installed = installation(version);
  expect(opencodeRuntime.sessionCapabilities(installed).refusedSessionOptions?.approvals).toBeUndefined();
  await expect(opencodeRuntime.session(installed, { cwd: "/work", approvals: "host", launchArgs: ["--auto"], systemPrompt: "test" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
});

const allow = { action: "*", resource: "*", effect: "allow" };
const ask = { ...allow, effect: "ask" };
const deny = { action: "read", resource: "*.env", effect: "deny" };
const original = [{ id: "build", permissions: [allow, deny] }];
const gated = [{ id: "build", permissions: [allow, ask, ask, deny] }];

async function probe(...outputs: unknown[]): ReturnType<typeof prepareOpenCodeApprovals> {
  return prepareOpenCodeApprovals("not-spawned", { cwd: "/work", approvals: "host", env: {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ agents: { build: { permissions: [allow], system: "keep" } } }),
  } }, async () => ({ ok: true, exitCode: 0, stderr: "", stdout: JSON.stringify(outputs.shift()) }));
}

test("OpenCode replays denies in order and checks the opened agent", async () => {
  const prepared = await probe(original, gated, { data: [] });
  expect(JSON.parse(prepared.options.env?.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
    agents: { build: { permissions: [ask, ask, deny], system: "keep" } },
  });
  prepared.verify({ modes: { currentModeId: "build" } });
  expect(() => { prepared.verify({ modes: { currentModeId: "other" } }); }).toThrow("unverified agent");
  expect(() => { prepared.verify({}); }).toThrow("unverified agent");
});

test("OpenCode refuses unverified rules, a trailing allow and unreadable or saved grants", async () => {
  await expect(probe([{ id: "build", permissions: [{}] }])).rejects.toThrow("permission rule");
  await expect(probe(original, [{ id: "build", permissions: [ask, ask, deny, allow] }])).rejects.toThrow("did not confirm");
  await expect(probe(original, gated, {})).rejects.toThrow("no saved permission grants");
  await expect(probe(original, gated, { data: [{}] })).rejects.toThrow("no saved permission grants");
});
