import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ProviderLoginEvent, ProviderLoginInteraction } from "../../packages/oar/src/contracts/provider-auth.js";
import { createPiCliProviderAuth } from "../../packages/oar/src/runtimes/pi/index.js";
import { findScriptUtility } from "../../packages/oar/src/shared/executable/script-terminal.js";

const provider = "google-ai-ultra";
const redirect = "http://127.0.0.1:41234/oauth2callback";
const url = `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(redirect)}&state=login-canary`;
const notice = "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.\n  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services";
const question = "Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here:";
const callback = `${redirect}?state=login-canary&code=callback-canary`;
const installation = { kind: "available", via: "executable", version: "1.9.0", command: "missing-pi-for-test" } as const;
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function fixture(mode: string) {
  // Node resolves the executable path for __dirname even when TMPDIR is a symlink.
  const prefix = join(tmpdir(), "oar-pi-cli-");
  const dir = realpathSync(mkdtempSync(prefix));
  directories.push(dir);
  if (mode === "fail") { writeFileSync(join(dir, "configured"), "old login"); }
  const command = join(dir, "pi 'quoted'");
  const challenge = `Open this URL to sign in:\n  ${url}\n${notice}\n\u001B[1G\u001B[0J${question} (${redirect}): `;
  // A real PTY, a split readline prompt, and a deliberately noisy child.
  writeFileSync(command, `#!/usr/bin/env node
const fs = require("node:fs");
const mode = ${JSON.stringify(mode)};
const provider = "google-ai-ultra";
if (process.env.PI_CODING_AGENT_DIR !== __dirname) process.exit(3);
const file = __dirname + "/configured";
const op = process.argv.slice(2).join(" ");
if (op === "auth check --provider google-ai-ultra --json --no-refresh") {
  if (mode === "broken") { console.error("callback-canary"); process.exit(2); }
  if (fs.existsSync(file)) console.log(JSON.stringify({provider,status:"ready",authType:"oauth"}));
  else { console.log(JSON.stringify({provider,status:"not_ready",reason:"credentials_not_configured"})); process.exitCode = 1; }
} else if (op === "auth logout google-ai-ultra") {
  fs.unlinkSync(file);
} else if (op === "auth login google-ai-ultra --no-browser" && process.stdin.isTTY) {
  const challenge = ${JSON.stringify(challenge)};
  process.stdout.write(challenge.slice(0, 60));
  setTimeout(() => {
    process.stdout.write(challenge.slice(60));
    const finish = () => {
      if (mode !== "unsaved") fs.writeFileSync(file, "");
      console.log("\\nGoogle AI Ultra plan connected. Credentials saved to " + file);
    };
    if (mode === "refreshing") {
      finish();
      setInterval(() => {}, 1000);
    } else if (mode === "local") {
      console.log("\\nFinishing sign-in...");
      setTimeout(finish, 10);
    } else {
      process.stdin.once("data", data => {
        process.stdin.pause();
        console.error(data.toString());
        if (mode === "fail" || data.toString().trim() !== ${JSON.stringify(callback)}) process.exit(1);
        finish();
      });
    }
  }, 15);
} else process.exit(3);
`, { mode: 0o755 });
  return createPiCliProviderAuth({ ...installation, command }, { env: { OAR_PI_AGENT_DIR: dir, PI_CODING_AGENT_DIR: join(dir, "wrong") } });
}

function interactionFor(events: ProviderLoginEvent[], input = callback): ProviderLoginInteraction {
  return {
    onEvent(event) { events.push(event); },
    async prompt(prompt) {
      expect(prompt).toMatchObject({ kind: "manual_code", message: question });
      return input;
    },
  };
}

test.each([
  { kind: "available", via: "bundled" }, { ...installation, version: "1.8.9" },
  { ...installation, version: "1.9.0-beta.1" }, { ...installation, version: "" },
] as const)("no application login for an unsupported installation %j", async (candidate) => {
  const auth = createPiCliProviderAuth(candidate);
  expect(auth.loginProviders()).toEqual([]);
  await expect(auth.login(provider, "oauth", interactionFor([]))).rejects.toThrow("Unsupported");
  await expect(auth.status(provider)).rejects.toThrow("Unsupported");
  await expect(auth.logout(provider)).rejects.toThrow("Unsupported");
});

test.runIf(process.platform === "win32")("Windows has no terminal login", () => {
  expect(createPiCliProviderAuth(installation).loginProviders()).toEqual([]);
});

const terminalTest = test.skipIf((process.platform !== "linux" && process.platform !== "darwin") || findScriptUtility() === null);

terminalTest("only the approved provider uses this installation, including the status read and logout", async () => {
  const auth = fixture("remote");
  expect(auth.loginProviders()).toEqual([{ providerId: provider, name: "Google AI Ultra plan", methods: [
    { method: "oauth", name: "Google AI Ultra plan", subscription: true, loginLabel: "Sign in with Google (AI Ultra)" },
  ] }]);
  await expect(auth.login("radius", "oauth", interactionFor([]))).rejects.toThrow("Unsupported");
  await expect(auth.status("radius")).rejects.toThrow("Unsupported");
  await expect(auth.logout("radius")).rejects.toThrow("Unsupported");
  await expect(auth.login(provider, "api_key", interactionFor([]))).rejects.toThrow("OAuth");
});

terminalTest("the same CLI and store handle remote login, status and logout", async () => {
  const auth = fixture("remote");
  expect(await auth.status(provider)).toEqual({ providerId: provider, configured: false });
  const events: ProviderLoginEvent[] = [];
  expect(await auth.login(provider, "oauth", interactionFor(events))).toEqual({ providerId: provider, configured: true, method: "oauth", subscription: true });
  expect(events).toEqual([{ kind: "auth_url", url }, { kind: "info", message: notice }]);
  await auth.logout(provider);
  expect(await auth.status(provider)).toEqual({ providerId: provider, configured: false });
});

terminalTest("a local callback cancels the outstanding secret input", async () => {
  const closed = vi.fn();
  const result = await fixture("local").login(provider, "oauth", {
    onEvent() {},
    async prompt({ signal }) {
      const pending = Promise.withResolvers<string>();
      signal?.addEventListener("abort", () => { closed(); pending.reject(new Error("input closed")); });
      return pending.promise;
    },
  });
  expect(result.configured).toBe(true);
  expect(closed).toHaveBeenCalledOnce();
});

terminalTest("cancelling Pi's catalog refresh after a save still checks the committed login", async () => {
  const controller = new AbortController();
  const result = await fixture("refreshing").login(provider, "oauth", {
    signal: controller.signal, onEvent() {},
    async prompt({ signal }) {
      signal?.addEventListener("abort", () => { controller.abort(); });
      return Promise.withResolvers<string>().promise;
    },
  });
  expect(controller.signal.aborted).toBe(true);
  expect(result.configured).toBe(true);
});

terminalTest("cancelling while the host ignores prompt cancellation still ends the child", async () => {
  const controller = new AbortController();
  await expect(fixture("remote").login(provider, "oauth", {
    signal: controller.signal, onEvent() {},
    async prompt() { controller.abort(); return Promise.withResolvers<string>().promise; },
  })).rejects.toThrow("cancelled");
});

terminalTest("even a child echoing a callback cannot put it in logs, errors or interaction events", async () => {
  const events: ProviderLoginEvent[] = [];
  const stdout = vi.spyOn(process.stdout, "write");
  const stderr = vi.spyOn(process.stderr, "write");
  const auth = fixture("fail");
  expect(await auth.status(provider)).toMatchObject({ configured: true });
  const result = await auth.login(provider, "oauth", interactionFor(events)).catch((error: unknown) => error);
  expect(result).toEqual(new Error("Pi sign-in failed"));
  expect(events).toEqual([{ kind: "auth_url", url }, { kind: "info", message: notice }]);
  expect(JSON.stringify([stdout.mock.calls, stderr.mock.calls, result])).not.toMatch(/login-canary|callback-canary/u);
});

terminalTest.each(["auth_url", "info"] as const)("aborting inside %s event halts synchronously without emitting later events or opening the prompt", async (stopOn) => {
  const controller = new AbortController();
  const seen: string[] = [];
  const result = await fixture("remote").login(provider, "oauth", {
    signal: controller.signal,
    onEvent(event) {
      seen.push(event.kind);
      if (event.kind === stopOn) { controller.abort(); }
    },
    async prompt() {
      seen.push("prompt");
      return callback;
    },
  }).catch((error: unknown) => error);
  expect(result).toEqual(new Error("Pi sign-in cancelled or timed out"));
  expect(seen).toEqual(stopOn === "auth_url" ? ["auth_url"] : ["auth_url", "info"]);
});

terminalTest("requires a fresh save and an affirmative status, never infers logout on check failure", async () => {
  await expect(fixture("unsaved").login(provider, "oauth", interactionFor([]))).rejects.toThrow("did not save");
  await expect(fixture("broken").status(provider)).rejects.toThrow("Pi could not check");
  const invalid = interactionFor([], callback.replace("login-canary", "wrong"));
  await expect(fixture("remote").login(provider, "oauth", invalid)).rejects.toThrow("Pi sign-in failed");
});
