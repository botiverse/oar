import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { devinRuntime } from "../../packages/oar/src/index.js";
import { writeFakeNodeBin } from "../fixtures/fake-node-bin.js";
import { recordedInteraction } from "../fixtures/login-interaction.js";

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of homes.splice(0)) { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-devin-login-"));
  homes.push(dir);
  const marker = path.join(dir, "stored");
  const command = writeFakeNodeBin(dir, "devin", String.raw`
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const file = process.env.FAKE_LOGIN_FILE;
const args = process.argv.slice(2).join(" ");
if (args === "auth status") {
  if (!existsSync(file)) { console.log("Not logged in."); }
  else {
    console.log("Logged in (via Devin).");
    if (readFileSync(file, "utf8") === "expired") { console.log("  Failed to fetch from server: invalid api key"); }
  }
} else if (args === "auth logout") {
  if (process.env.FAKE_LOGOUT_ERROR) { console.error("devin-session-token$synthetic-secret"); process.exit(1); }
  rmSync(file, { force: true });
} else if (args === "auth login --force-manual-token-flow" && process.stdin.isTTY) {
  if (existsSync(file)) { console.log("You are already logged in. Use 'devin auth logout' first."); }
  else {
    const link = process.env.FAKE_LINK ?? "https://app.devin.ai/auth/cli/continue?state=synthetic&code_challenge=test&code_challenge_method=S256&cli_pkce_marker=1";
    console.log("Visit \x1b]8;;" + link + "\x07" + link + "\x1b]8;;\x07 to sign in, then copy the code and paste it below.");
    process.stdout.write("Code:");
    for await (const answer of createInterface({ input: process.stdin })) {
      if (answer !== "synthetic-code") { console.error("Bad code " + answer); process.exit(1); }
      writeFileSync(file, "valid");
      console.log("Login successful! Credentials stored.");
      process.exit(0);
    }
  }
} else { process.exit(1); }
`);
  const installation = { kind: "available", via: "executable", command, version: "3000.17.20" } as const;
  const options = { openBrowser: false, env: { FAKE_LOGIN_FILE: marker, WINDSURF_API_KEY: null, DEVIN_WEBAPP_URL: null } };
  return { marker, installation, options };
}

const terminalTest = test.skipIf((process.platform !== "linux" || /microsoft/iu.test(release())) && process.platform !== "darwin");

terminalTest("native code flow gives one URL and one prompt, checks an existing login and signs out explicitly", async () => {
  const { installation, options, marker } = fixture();
  const ui = recordedInteraction(["synthetic-code"]);
  expect(await devinRuntime.login(installation, ui, options)).toMatchObject({ kind: "logged_in", account: { method: "Devin" } });
  expect(ui.events).toMatchObject([{ kind: "auth_url", url: "https://app.devin.ai/auth/cli/continue?state=synthetic&code_challenge=test&code_challenge_method=S256&cli_pkce_marker=1" }]);
  expect(ui.prompts).toMatchObject([{ kind: "manual_code" }]);
  writeFileSync(marker, "expired");
  expect(await devinRuntime.login(installation, ui, options)).toMatchObject({ kind: "failed", reason: "not_logged_in" });
  expect(existsSync(marker)).toBe(true);
  expect(await devinRuntime.logout(installation, options)).toEqual({ kind: "logged_out" });
  expect(existsSync(marker)).toBe(false);
});

terminalTest("abort a pending code and withhold the CLI diagnostic on rejection", async () => {
  const { installation, options, marker } = fixture();
  const controller = new AbortController();
  const ui = recordedInteraction(["never"], { signal: controller.signal, onPrompt: () => { controller.abort(); } });
  expect(await devinRuntime.login(installation, ui, options)).toEqual({ kind: "cancelled" });
  const result = await devinRuntime.login(installation, recordedInteraction(["secret-canary"]), options);
  expect(result).toMatchObject({ kind: "failed", reason: "rejected" });
  expect(JSON.stringify(result)).not.toContain("secret-canary");
  expect(existsSync(marker)).toBe(false);
});

terminalTest("callback failures, line injection and timeouts never write a login", async () => {
  const { installation, options, marker } = fixture();
  const { login } = devinRuntime;
  const broken = recordedInteraction([new Error("canary")]);
  expect(await login(installation, broken, options)).toMatchObject({ reason: "interaction_failed" });
  expect(await login(installation, recordedInteraction(["synthetic-code\nsecond"]), options)).toMatchObject({ reason: "rejected" });
  expect(await login(installation, recordedInteraction([]), { ...options, timeoutMs: 200 })).toMatchObject({ reason: "timed_out" });
  expect(existsSync(marker)).toBe(false);
});

test("environment override never removes stored credentials", async () => {
  const { installation, options, marker } = fixture();
  writeFileSync(marker, "valid");
  const env = { ...options.env, WINDSURF_API_KEY: "synthetic-override" };
  expect(await devinRuntime.logout(installation, { env })).toMatchObject({ kind: "failed", reason: "rejected" });
  expect(existsSync(marker)).toBe(true);
});


terminalTest("unexpected link fields never reach the host", async () => {
  const { installation, options } = fixture();
  const ui = recordedInteraction([]);
  const link = "https://app.devin.ai/auth/cli/continue?state=a&code_challenge=b&code_challenge_method=S256&cli_pkce_marker=1&token=private";
  const env = { ...options.env, FAKE_LINK: link };
  expect(await devinRuntime.login(installation, ui, { ...options, env })).toMatchObject({ kind: "failed" });
  expect(ui.events).toEqual([]);
  expect(ui.prompts).toEqual([]);
});

test("logout failures never relay raw Devin stderr", async () => {
  const { installation, options, marker } = fixture();
  writeFileSync(marker, "valid");
  const env = { ...options.env, FAKE_LOGOUT_ERROR: "yes" };
  const result = await devinRuntime.logout(installation, { env });
  expect(result.kind).toBe("failed");
  expect(JSON.stringify(result)).not.toContain("synthetic-secret");
});

test.skipIf(process.platform !== "linux")("a temp path that splits PATH cannot guarantee browser suppression", async () => {
  const { installation, options } = fixture();
  const root = mkdtempSync(path.join(tmpdir(), "oar:devin-"));
  homes.push(root);
  vi.stubEnv("TMPDIR", root);
  const result = await devinRuntime.login(installation, recordedInteraction([]), { ...options, timeoutMs: 3000 });
  expect(result).toMatchObject({ kind: "unsupported", reason: "browser_suppression_unavailable" });
});
