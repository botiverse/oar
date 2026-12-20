import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { devinRuntime } from "../../packages/oar/src/index.js";
import { writeFakeNodeBin } from "../fixtures/fake-node-bin.js";
import { recordedInteraction } from "../fixtures/login-interaction.js";

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of homes.splice(0)) { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

const FAKE_DEVIN_SCRIPT = String.raw`
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const file = process.env.FAKE_LOGIN_FILE;
const args = process.argv.slice(2).join(" ");
if (args === "auth status") {
  if (process.env.FAKE_LOGIN_PID_FILE && existsSync(process.env.FAKE_LOGIN_PID_FILE)) {
    const pid = Number(readFileSync(process.env.FAKE_LOGIN_PID_FILE, "utf8"));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch {}
    writeFileSync(process.env.FAKE_LOGIN_PID_FILE + ".alive", String(alive));
  }
  if (process.env.FAKE_STATUS_STARTED_FILE) {
    writeFileSync(process.env.FAKE_STATUS_STARTED_FILE, "started");
  }
  if (process.env.FAKE_STATUS_DELAY_MS) {
    await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_STATUS_DELAY_MS)));
  }
  if (!existsSync(file)) { console.log("Not logged in."); }
  else {
    console.log("Logged in (via Devin).");
    if (readFileSync(file, "utf8") === "expired") { console.log("  Failed to fetch from server: invalid api key"); }
  }
} else if (args === "auth logout") {
  if (process.env.FAKE_LOGOUT_ERROR) { console.error("devin-session-token$synthetic-secret"); process.exit(1); }
  rmSync(file, { force: true });
} else if (args === "auth login --force-manual-token-flow" && process.stdin.isTTY) {
  if (existsSync(file)) {
    if (process.env.FAKE_LOGIN_PID_FILE) { writeFileSync(process.env.FAKE_LOGIN_PID_FILE, String(process.pid)); }
    console.log("You are already logged in. Use 'devin auth logout' first.");
    if (process.env.FAKE_HOLD_EXISTING_MS) {
      await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_HOLD_EXISTING_MS)));
    }
  } else {
    const link = process.env.FAKE_LINK ?? "https://app.devin.ai/auth/cli/continue?state=synthetic&code_challenge=test&code_challenge_method=S256&cli_pkce_marker=1";
    console.log("Visit \x1b]8;;" + link + "\x07" + link + "\x1b]8;;\x07 to sign in, then copy the code and paste it below.");
    process.stdout.write("Code:");
    const promptReady = process.env.FAKE_PROMPT_READY_FILE;
    if (promptReady) {
      while (!existsSync(promptReady)) { await new Promise(resolve => setTimeout(resolve, 15)); }
      process.exit(1);
    }
    for await (const answer of createInterface({ input: process.stdin })) {
      if (answer !== "synthetic-code") { console.error("Bad code " + answer); process.exit(1); }
      writeFileSync(file, "valid");
      console.log("Login successful! Credentials stored.");
      process.exit(0);
    }
  }
} else { process.exit(1); }
`;

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-devin-login-"));
  homes.push(dir);
  const marker = path.join(dir, "stored");
  const command = writeFakeNodeBin(dir, "devin", FAKE_DEVIN_SCRIPT);
  const installation = { kind: "available", via: "executable", command, version: "3000.17.20" } as const;
  const options = { openBrowser: false, env: { FAKE_LOGIN_FILE: marker, WINDSURF_API_KEY: null, DEVIN_WEBAPP_URL: null } };
  return { marker, installation, options };
}

function abortablePrompt(seen: { signal: AbortSignal | undefined }, promptReady?: string) {
  return {
    onEvent() {},
    async prompt(prompt: { readonly signal?: AbortSignal }): Promise<string> {
      seen.signal = prompt.signal;
      const deferred = Promise.withResolvers<string>();
      prompt.signal?.addEventListener("abort", () => {
        deferred.reject(new DOMException("prompt closed", "AbortError"));
      }, { once: true });
      if (promptReady !== undefined) { writeFileSync(promptReady, "ready"); }
      return deferred.promise;
    },
  };
}

async function waitForFileAndAbort(file: string, controller: AbortController): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(file) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- Poll until fake devin enters auth status.
    await delay(10);
  }
  controller.abort();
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

terminalTest("cancelling when prompt rejects on abort returns cancelled and aborts prompt signal", async () => {
  const { installation, options } = fixture();
  const controller = new AbortController();
  const deferred = Promise.withResolvers<string>();
  const seen: { signal: AbortSignal | undefined } = { signal: undefined };
  controller.signal.addEventListener("abort", () => { deferred.reject(new DOMException("aborted", "AbortError")); }, { once: true });
  const result = await devinRuntime.login(installation, {
    signal: controller.signal,
    onEvent() {},
    async prompt(prompt) {
      seen.signal = prompt.signal;
      setTimeout(() => { controller.abort(); }, 20);
      return deferred.promise;
    },
  }, options);
  expect(result).toEqual({ kind: "cancelled" });
  expect(seen.signal?.aborted).toBe(true);
});

terminalTest("cancelling and throwing inside onEvent returns cancelled", async () => {
  const { installation, options } = fixture();
  const controller = new AbortController();
  const result = await devinRuntime.login(installation, {
    signal: controller.signal,
    onEvent() {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    },
    async prompt() { return "never"; },
  }, options);
  expect(result).toEqual({ kind: "cancelled" });
});

terminalTest("early CLI exit and timeout abort the prompt signal without reporting interaction_failed", async () => {
  const { installation, options, marker } = fixture();
  const promptReady = `${marker}.prompt-ready`;
  const exitSeen: { signal: AbortSignal | undefined } = { signal: undefined };
  const exitResult = await devinRuntime.login(installation, abortablePrompt(exitSeen, promptReady), {
    ...options,
    env: { ...options.env, FAKE_PROMPT_READY_FILE: promptReady },
    timeoutMs: 10_000,
  });
  expect(exitResult).toMatchObject({ kind: "failed", reason: "process_failed" });
  expect(exitSeen.signal?.aborted).toBe(true);

  const timeoutSeen: { signal: AbortSignal | undefined } = { signal: undefined };
  const timeoutResult = await devinRuntime.login(installation, abortablePrompt(timeoutSeen), {
    ...options,
    timeoutMs: 2000,
  });
  expect(timeoutResult).toMatchObject({ kind: "failed", reason: "timed_out" });
  expect(timeoutSeen.signal?.aborted).toBe(true);
});

terminalTest("cancelling during existing-login verification returns cancelled after stopping terminal", async () => {
  const { installation, options, marker } = fixture();
  writeFileSync(marker, "valid");
  const loginPidFile = `${marker}.pid`;
  const started = `${marker}.existing-status-started`;
  const controller = new AbortController();
  const aborting = waitForFileAndAbort(started, controller);
  const result = await devinRuntime.login(installation, {
    signal: controller.signal,
    onEvent() {},
    async prompt() { return "never"; },
  }, {
    ...options,
    env: {
      ...options.env,
      FAKE_LOGIN_PID_FILE: loginPidFile,
      FAKE_HOLD_EXISTING_MS: "5000",
      FAKE_STATUS_STARTED_FILE: started,
      FAKE_STATUS_DELAY_MS: "5000",
    },
  });
  await aborting;
  expect(result).toEqual({ kind: "cancelled" });
  expect(readFileSync(`${loginPidFile}.alive`, "utf8")).toBe("false");
});

terminalTest("cancelling during post-store verification still reports logged_in", async () => {
  const { installation, options, marker } = fixture();
  const started = path.join(path.dirname(marker), "stored-status-started");
  const controller = new AbortController();
  const aborting = waitForFileAndAbort(started, controller);
  const result = await devinRuntime.login(installation, {
    signal: controller.signal,
    onEvent() {},
    async prompt() { return "synthetic-code"; },
  }, {
    ...options,
    env: { ...options.env, FAKE_STATUS_STARTED_FILE: started, FAKE_STATUS_DELAY_MS: "5000" },
  });
  await aborting;
  expect(result).toEqual({ kind: "logged_in" });
});
