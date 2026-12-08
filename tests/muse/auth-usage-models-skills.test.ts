import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import type { ProviderLoginEvent } from "../../packages/oar/src/contracts/provider-auth.js";
import { museRuntime } from "../../packages/oar/src/index.js";
import { readMuseContributorMode } from "../../packages/oar/src/runtimes/muse/auth.js";
import { fakeAgentBinary } from "../fixtures/process-tree.js";

const fakeMuse = path.resolve(import.meta.dirname, "fake-muse-serve.mjs");

async function withFakeInstall(prefix: string, run: (dir: string, inst: AvailableInstallation) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    await run(dir, { kind: "available", via: "executable", command: fakeAgentBinary(dir, [fakeMuse]), version: "1.4.25" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("authStatus omits trainingOptIn when unset and reports loggedOut / envKey modes", async () => {
  await withFakeInstall("oar-muse-auth-", async (dir, inst) => {
    const xdg = path.join(dir, "xdg");
    const unset = await museRuntime.authStatus(inst, { env: { XDG_CONFIG_HOME: xdg, FAKE_MUSE_AUTH: "accountLogin" } });
    expect(unset).toMatchObject({ kind: "logged_in", account: { credential: "account", method: "accountLogin", email: "meta-user@example.com" } });
    expect(unset.kind === "logged_in" ? unset.account?.trainingOptIn : "wrong").toBeUndefined();
    expect(await museRuntime.authStatus(inst, { env: { XDG_CONFIG_HOME: xdg, FAKE_MUSE_AUTH: "loggedOut" } })).toMatchObject({ kind: "logged_out" });
    expect(await museRuntime.authStatus(inst, { env: { XDG_CONFIG_HOME: xdg, FAKE_MUSE_AUTH: "envKey" } })).toMatchObject({ kind: "logged_in", account: { credential: "api_key", method: "envKey" } });
  });
});

test("authStatus exposes Contributor mode honestly without mutating settings.json", async () => {
  await withFakeInstall("oar-muse-contrib-", async (dir, inst) => {
    const xdg = path.join(dir, "xdg");
    const settingsFile = path.join(xdg, "muse", "settings.json");
    mkdirSync(path.dirname(settingsFile), { recursive: true });
    const original = `${JSON.stringify({ schema_version: 1, contributor_mode_enabled: false }, null, 2)}\n`;
    writeFileSync(settingsFile, original, "utf8");

    expect(await museRuntime.authStatus(inst, { env: { XDG_CONFIG_HOME: xdg, FAKE_MUSE_AUTH: "accountLogin" } }))
      .toMatchObject({ kind: "logged_in", account: { trainingOptIn: false } });
    expect(await museRuntime.authStatus(inst, { env: { XDG_CONFIG_HOME: xdg, FAKE_MUSE_AUTH: "accountLogin", MUSE_CONTRIBUTOR_MODE: "1" } }))
      .toMatchObject({ kind: "logged_in", account: { trainingOptIn: true } });
    expect(readFileSync(settingsFile, "utf8")).toBe(original);
    expect(readMuseContributorMode({ XDG_CONFIG_HOME: xdg, MUSE_CONTRIBUTOR_MODE: "false" })).toBe(false);
  });
});

test("login emits device_code and confirms account", async () => {
  await withFakeInstall("oar-muse-login-", async (dir, inst) => {
    const events: ProviderLoginEvent[] = [];
    const result = await museRuntime.login(
      inst,
      { onEvent: (event) => { events.push(event); }, prompt: async () => "" },
      { env: { XDG_CONFIG_HOME: dir, FAKE_MUSE_AUTH: "loggedOut" } },
    );
    expect(events.some((event) => event.kind === "device_code" && event.userCode === "TEST-1234")).toBe(true);
    expect(result).toMatchObject({ kind: "logged_in", account: { credential: "account", method: "accountLogin" } });
  });
});

test("login cancels cleanly on AbortSignal", async () => {
  await withFakeInstall("oar-muse-cancel-", async (dir, inst) => {
    const controller = new AbortController();
    const cancelled = await museRuntime.login(
      inst,
      {
        signal: controller.signal,
        onEvent: (event) => { if (event.kind === "device_code") { controller.abort(); } },
        prompt: async () => "",
      },
      { env: { XDG_CONFIG_HOME: dir, FAKE_MUSE_AUTH: "loggedOut", FAKE_MUSE_LOGIN_HOLD: "1" } },
    );
    expect(cancelled).toMatchObject({ kind: "cancelled" });
  });
});

test("logout clears session and accountUsage maps windows, reauth, and API-key unsupported", async () => {
  await withFakeInstall("oar-muse-usage-", async (dir, inst) => {
    expect(await museRuntime.logout(inst, { env: { XDG_CONFIG_HOME: dir, FAKE_MUSE_AUTH: "loggedOut" } })).toMatchObject({ kind: "logged_out" });
    expect(await museRuntime.accountUsage(inst, { env: { XDG_CONFIG_HOME: dir, FAKE_MUSE_AUTH: "accountLogin" } })).toMatchObject({
      kind: "available",
      plan: "Everyday",
      rateLimited: false,
      windows: [{ id: "window", label: "5 hours", usedRatio: 0.18 }, { id: "weekly", label: "Weekly", usedRatio: 0.42 }],
    });
    expect(await museRuntime.accountUsage(inst, { env: { XDG_CONFIG_HOME: dir, FAKE_MUSE_AUTH: "loggedOut" } })).toMatchObject({ kind: "reauth_required", reason: "not_authenticated" });
    expect(await museRuntime.accountUsage(inst, { env: { XDG_CONFIG_HOME: dir, FAKE_MUSE_AUTH: "envKey" } })).toMatchObject({ kind: "unsupported", reason: "unsupported_auth_mode" });
  });
});

test("listModels and skills project native MSP and CLI JSON outputs", async () => {
  await withFakeInstall("oar-muse-meta-", async (dir, inst) => {
    expect(await museRuntime.listModels(inst, { env: { XDG_CONFIG_HOME: dir } })).toMatchObject({
      kind: "ok",
      models: [
        { id: "muse-code-1", displayName: "Muse Code 1", default: true, effortLevels: ["low", "medium", "high"], defaultEffort: "medium" },
        { id: "muse-code-fast", displayName: "Muse Code Fast", effortLevels: ["low", "medium"] },
      ],
    });
    expect(await museRuntime.skills(inst, { cwd: dir, env: { XDG_CONFIG_HOME: dir } })).toMatchObject({
      kind: "ok",
      view: "discovered",
      items: [
        { name: "doctor", source: "bundled", scope: "builtin" },
        { name: "project-lint", source: "project", scope: "project" },
        { name: "plugin:meta:3d", source: "plugin", scope: "other" },
      ],
    });
    for (const badStdout of ["Warning: update available", "{}", "{\"skills\":[123]}"]) {
      // oxlint-disable-next-line no-await-in-loop -- Probe each malformed stdout payload independently.
      expect(await museRuntime.skills(inst, { cwd: dir, env: { XDG_CONFIG_HOME: dir, FAKE_MUSE_SKILLS_STDOUT: badStdout } }))
        .toMatchObject({ kind: "unavailable", code: "query_failed" });
    }
  });
});
