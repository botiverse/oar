import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { ProviderLoginPrompt } from "../../packages/oar/src/contracts/provider-auth.js";
import { antigravityLogin } from "../../packages/oar/src/runtimes/antigravity/auth.js";
import { claudeLogin } from "../../packages/oar/src/runtimes/claude/login.js";
import { writeFakeNodeBin } from "../fixtures/fake-node-bin.js";

const VALID_CLAUDE_URL = `https://claude.ai/oauth/authorize?${"A".repeat(48)}`;
const VALID_GOOGLE_URL = "https://accounts.google.com/o/oauth2/auth?state=xyz";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeClaudeBin(dir: string): string {
  return writeFakeNodeBin(dir, "fake-claude-login", [
    "import { existsSync } from 'node:fs';",
    "const mode = process.env.LOGIN_MODE;",
    "if (process.argv[2] === 'auth' && process.argv[3] === 'status') {",
    String.raw`  process.stdout.write(JSON.stringify({ loggedIn: true, email: 'user@example.com' }) + '\n');`,
    "  process.exit(0);",
    "}",
    `const url = ${JSON.stringify(VALID_CLAUDE_URL)};`,
    "if (mode === 'browser_wins') {",
    String.raw`  process.stdout.write('If the browser did not open, visit: ' + url + '\nPaste code here if prompted >');`,
    "  const poll = setInterval(() => {",
    "    if (process.env.RELEASE_FILE && existsSync(process.env.RELEASE_FILE)) {",
    String.raw`      clearInterval(poll); process.stdout.write('Login successful.\n'); process.exit(0);`,
    "    }",
    "  }, 15);",
    "  setTimeout(() => { clearInterval(poll); process.exit(2); }, 10_000);",
    "} else if (mode === 'same_chunk') {",
    String.raw`  process.stdout.write('If the browser did not open, visit: ' + url + '\nPaste code here if prompted >\n');`,
    "  setTimeout(() => {}, 10_000);",
    "}",
  ].join("\n"));
}

function makeFakeAgyBin(dir: string): string {
  return writeFakeNodeBin(dir, "fake-agy-login", [
    "import { existsSync } from 'node:fs';",
    "const mode = process.env.LOGIN_MODE;",
    `const url = ${JSON.stringify(VALID_GOOGLE_URL)};`,
    String.raw`process.stdout.write('Open this link in a browser to log in with Google:\n' + url + '\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n');`,
    "if (mode === 'early_exit') {",
    "  const poll = setInterval(() => {",
    "    if (process.env.RELEASE_FILE && existsSync(process.env.RELEASE_FILE)) {",
    "      clearInterval(poll); process.exit(1);",
    "    }",
    "  }, 15);",
    "  setTimeout(() => { clearInterval(poll); process.exit(2); }, 10_000);",
    "} else { setTimeout(() => {}, 10_000); }",
  ].join("\n"));
}

function createDismissiblePrompt(rejectMessage: string, releaseFile?: string): {
  readonly prompt: (request: ProviderLoginPrompt) => Promise<string>;
  readonly observed: () => { readonly signal: AbortSignal | undefined; readonly aborted: boolean };
} {
  let observedSignal: AbortSignal | undefined = undefined;
  let aborted = false;
  return {
    prompt: async (request) => {
      const { signal } = request;
      observedSignal = signal;
      const deferred = Promise.withResolvers<string>();
      signal?.addEventListener("abort", () => {
        aborted = true;
        deferred.reject(new Error(rejectMessage));
      }, { once: true });
      if (releaseFile !== undefined) { writeFileSync(releaseFile, "ready"); }
      const answer = await deferred.promise;
      return answer;
    },
    observed: () => ({ signal: observedSignal, aborted }),
  };
}

async function neverSettlingPrompt(): Promise<string> {
  const answer = await Promise.withResolvers<string>().promise;
  return answer;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claudeLogin aborts prompt.signal when browser callback wins and ignores dismissal rejection", async () => {
  const dir = makeTempDir("oar-claude-prompt-sig-");
  const releaseFile = path.join(dir, "prompt-mounted");
  const tracker = createDismissiblePrompt("prompt modal dismissed", releaseFile);
  const result = await claudeLogin(
    { kind: "available", via: "executable", command: makeFakeClaudeBin(dir), version: "2.1.351" },
    { onEvent() {}, prompt: tracker.prompt },
    { env: { LOGIN_MODE: "browser_wins", RELEASE_FILE: releaseFile }, openBrowser: false, timeoutMs: 10_000 },
  );
  expect(result).toEqual({ kind: "logged_in", account: { email: "user@example.com" } });
  expect(tracker.observed().signal?.aborted).toBe(true);
  expect(tracker.observed().aborted).toBe(true);
});

test("claudeLogin aborts prompt.signal on timeout without misclassifying dismissal as interaction_failed", async () => {
  const command = makeFakeClaudeBin(makeTempDir("oar-claude-prompt-timeout-"));
  const tracker = createDismissiblePrompt("prompt closed on timeout");
  const result = await claudeLogin(
    { kind: "available", via: "executable", command, version: "2.1.351" },
    { onEvent() {}, prompt: tracker.prompt },
    { env: { LOGIN_MODE: "same_chunk" }, openBrowser: false, timeoutMs: 2000 },
  );
  expect(result).toMatchObject({ kind: "failed", reason: "timed_out" });
  expect(tracker.observed().signal?.aborted).toBe(true);
});

test("claudeLogin does not invoke prompt() after synchronous abort inside onEvent", async () => {
  const command = makeFakeClaudeBin(makeTempDir("oar-claude-sync-abort-"));
  const controller = new AbortController();
  let promptCalls = 0;
  const result = await claudeLogin(
    { kind: "available", via: "executable", command, version: "2.1.351" },
    {
      signal: controller.signal,
      onEvent() { controller.abort(); },
      prompt: async () => { promptCalls += 1; return neverSettlingPrompt(); },
    },
    { env: { LOGIN_MODE: "same_chunk" }, openBrowser: false, timeoutMs: 5000 },
  );
  expect(result).toEqual({ kind: "cancelled" });
  expect(promptCalls).toBe(0);
});

test("claudeLogin resolves cancelled when onEvent aborts and throws, while plain throw stays interaction_failed", async () => {
  const command = makeFakeClaudeBin(makeTempDir("oar-claude-abort-throw-"));
  const controller = new AbortController();
  const cancelledResult = await claudeLogin(
    { kind: "available", via: "executable", command, version: "2.1.351" },
    {
      signal: controller.signal,
      onEvent() { controller.abort(); throw new Error("ui closed on cancel"); },
      prompt: neverSettlingPrompt,
    },
    { env: { LOGIN_MODE: "same_chunk" }, openBrowser: false, timeoutMs: 5000 },
  );
  expect(cancelledResult).toEqual({ kind: "cancelled" });

  const failedResult = await claudeLogin(
    { kind: "available", via: "executable", command, version: "2.1.351" },
    { onEvent() { throw new Error("display crashed"); }, prompt: neverSettlingPrompt },
    { env: { LOGIN_MODE: "same_chunk" }, openBrowser: false, timeoutMs: 5000 },
  );
  expect(failedResult).toEqual({ kind: "failed", reason: "interaction_failed", detail: "display crashed" });
});

test("antigravityLogin aborts prompt.signal when process exits early and ignores dismissal rejection", async () => {
  const dir = makeTempDir("oar-agy-prompt-sig-");
  const releaseFile = path.join(dir, "prompt-mounted");
  const tracker = createDismissiblePrompt("prompt dismissed", releaseFile);
  const result = await antigravityLogin(
    { kind: "available", via: "executable", command: makeFakeAgyBin(dir), version: "1.5.32" },
    { onEvent() {}, prompt: tracker.prompt },
    { env: { LOGIN_MODE: "early_exit", RELEASE_FILE: releaseFile }, openBrowser: true, timeoutMs: 10_000 },
  );
  expect(result).toMatchObject({ kind: "failed", reason: "rejected" });
  expect(tracker.observed().signal?.aborted).toBe(true);
  expect(tracker.observed().aborted).toBe(true);
});

test("antigravityLogin does not invoke prompt() after synchronous abort inside onEvent", async () => {
  const command = makeFakeAgyBin(makeTempDir("oar-agy-sync-abort-"));
  const controller = new AbortController();
  let promptCalls = 0;
  const result = await antigravityLogin(
    { kind: "available", via: "executable", command, version: "1.5.32" },
    {
      signal: controller.signal,
      onEvent() { controller.abort(); },
      prompt: async () => { promptCalls += 1; return neverSettlingPrompt(); },
    },
    { env: { LOGIN_MODE: "hang" }, openBrowser: true, timeoutMs: 5000 },
  );
  expect(result).toEqual({ kind: "cancelled" });
  expect(promptCalls).toBe(0);
});

test("antigravityLogin resolves cancelled when onEvent aborts and throws, while plain throw stays interaction_failed", async () => {
  const command = makeFakeAgyBin(makeTempDir("oar-agy-abort-throw-"));
  const controller = new AbortController();
  const cancelledResult = await antigravityLogin(
    { kind: "available", via: "executable", command, version: "1.5.32" },
    {
      signal: controller.signal,
      onEvent() { controller.abort(); throw new Error("ui closed"); },
      prompt: neverSettlingPrompt,
    },
    { env: { LOGIN_MODE: "hang" }, openBrowser: true, timeoutMs: 5000 },
  );
  expect(cancelledResult).toEqual({ kind: "cancelled" });

  const failedResult = await antigravityLogin(
    { kind: "available", via: "executable", command, version: "1.5.32" },
    { onEvent() { throw new Error("display crashed"); }, prompt: neverSettlingPrompt },
    { env: { LOGIN_MODE: "hang" }, openBrowser: true, timeoutMs: 5000 },
  );
  expect(failedResult).toEqual({ kind: "failed", reason: "interaction_failed", detail: "display crashed" });
});

function listNonCommunityTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "community") { out.push(...listNonCommunityTsFiles(full)); }
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

/** RuntimeLogin implementations (contracts/login.ts): cancellation resolves `{ kind: "cancelled" }`. */
const RUNTIME_LOGIN_PROMPT_FILES: readonly string[] = [
  "runtimes/antigravity/auth.ts",
  "runtimes/claude/login.ts",
  "runtimes/devin/login.ts",
];

/** ProviderAuthFacade.login implementations (contracts/provider-auth.ts): cancellation rejects. */
const PROVIDER_AUTH_PROMPT_FILES: readonly string[] = [
  "runtimes/opencode/provider-auth-prompts.ts",
  "runtimes/pi/auth.ts",
  "runtimes/pi/cli-login.ts",
];

const SHARED_PROMPT_WRAPPERS: readonly string[] = [
  "shared/runtime.ts",
];

test("coverage guard: every non-community interaction.prompt site is accounted for and wires AbortSignal", () => {
  const srcRoot = path.resolve("packages/oar/src");
  const discovered = listNonCommunityTsFiles(srcRoot)
    .filter((file) => /\binteraction\.prompt\(/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(srcRoot, file).replaceAll("\\", "/"))
    .toSorted();

  const expected = [...RUNTIME_LOGIN_PROMPT_FILES, ...PROVIDER_AUTH_PROMPT_FILES, ...SHARED_PROMPT_WRAPPERS].toSorted();
  expect(discovered).toEqual(expected);

  for (const relativePath of [...RUNTIME_LOGIN_PROMPT_FILES, ...PROVIDER_AUTH_PROMPT_FILES]) {
    const source = readFileSync(path.join(srcRoot, relativePath), "utf8");
    expect(source, `${relativePath} must wire AbortSignal into interaction.prompt()`).toMatch(/\bsignal\b/u);
  }
});
