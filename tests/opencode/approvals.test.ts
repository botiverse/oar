import { prepareOpenCodeApprovals } from "../../packages/oar/src/runtimes/opencode/approvals.js";
import { inlineContent, withInlineContent } from "../../packages/oar/src/runtimes/opencode/inline-prompt-config.js";
import { preparePromptOptions } from "../../packages/oar/src/runtimes/opencode/prompt-config.js";
import { createOpenCodeSharedSession } from "../../packages/oar/src/runtimes/opencode/shared-session.js";
import { sessionEnvironment } from "../../packages/oar/src/shared/environment.js";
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
  for (const approvals of ["host", "decline"] as const) {
    for (const flag of ["--auto", "--auto=true", "--yolo", "--yolo=true", "--dangerously-skip-permissions", "--dangerously-skip-permissions=true"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Each flag alias must fail before spawning.
      await expect(opencodeRuntime.session(installed, { cwd: "/work", approvals, launchArgs: [flag], systemPrompt: "test" }))
        .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
    }
  }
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

test("prepareOpenCodeApprovals rejects invalid OPENCODE_CONFIG_CONTENT before spawning", async () => {
  let runs = 0;
  await expect(prepareOpenCodeApprovals("not-spawned", {
    cwd: "/work",
    approvals: "host",
    env: { OPENCODE_CONFIG_CONTENT: "not-json" },
  }, async () => {
    runs += 1;
    return { ok: true, exitCode: 0, stderr: "", stdout: "[]" };
  })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
  expect(runs).toBe(0);
});

test("inline OPENCODE_CONFIG_CONTENT helpers read and strip Windows case aliases", () => {
  const alias = JSON.stringify({ permission: { "*": "allow" } });
  const env = { OPENCODE_CONFIG_CONTENT: "{}", opencode_config_content: alias, KEEP_VAR: "1" };
  expect(inlineContent({ cwd: "/work", env }, "win32")).toBe(alias);

  const rewritten = withInlineContent({ cwd: "/work", env }, JSON.stringify({ agents: { build: { permissions: [ask] } } }));
  expect(Object.keys(rewritten.env ?? {})).toEqual(["KEEP_VAR", "OPENCODE_CONFIG_CONTENT"]);
  const winEnv = sessionEnvironment(rewritten.env, { opencode_config_content: alias }, "win32");
  expect(winEnv.opencode_config_content).toBeUndefined();
  expect(JSON.parse(winEnv.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({ agents: { build: { permissions: [ask] } } });
});

test("approvals and prompt preparation strip Windows OPENCODE_CONFIG_CONTENT aliases", async () => {
  const alias = JSON.stringify({ permission: { "*": "allow" } });
  const outputs: unknown[] = [original, gated, { data: [] }];
  const approvalPrepared = await prepareOpenCodeApprovals("not-spawned", {
    cwd: "/work", approvals: "host", env: { OPENCODE_CONFIG_CONTENT: "{}", opencode_config_content: alias },
  }, async () => ({ ok: true, exitCode: 0, stderr: "", stdout: JSON.stringify(outputs.shift()) }));
  expect(Object.keys(approvalPrepared.options.env ?? {})).toEqual(["OPENCODE_CONFIG_CONTENT"]);
  expect(sessionEnvironment(approvalPrepared.options.env, { opencode_config_content: alias }, "win32").opencode_config_content).toBeUndefined();

  const promptPrepared = await preparePromptOptions(
    { cwd: "/work", systemPrompt: "custom", env: { OPENCODE_CONFIG_CONTENT: "{}", opencode_config_content: alias } },
    "agents", ["build"], async () => {},
  );
  try {
    expect(Object.keys(promptPrepared.options.env ?? {})).toEqual(["OPENCODE_CONFIG_CONTENT"]);
    expect(sessionEnvironment(promptPrepared.options.env, { opencode_config_content: alias }, "win32").opencode_config_content).toBeUndefined();
  } finally {
    await promptPrepared.cleanup();
  }
});

test("OpenCode shared session keeps version refusals first and falls back to isolated on auto", async () => {
  const shared = createOpenCodeSharedSession();
  for (const requested of ["shared", "auto"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- Check both placement modes against pre-2.2.7 refusal order.
    await expect(shared(installation("opencode v2.2.5"), { cwd: "/work", approvals: "host" }, { requested, placement: "shared" }))
      .rejects.toThrow("2.2.7 or later");
  }
  const sharedRefusal = shared(installation("opencode v2.7.0"), { cwd: "/work", approvals: "host" }, { requested: "shared", placement: "shared" });
  await expect(sharedRefusal).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
  await expect(sharedRefusal).rejects.toThrow("isolated process");
  await expect(shared(installation("opencode v2.7.0"), { cwd: "/work", approvals: "host", launchArgs: ["--yolo"] }, { requested: "auto", placement: "shared" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
});
