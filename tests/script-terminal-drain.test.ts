/* oxlint-disable unicorn/prefer-event-target -- Fake ChildProcess stands in for Node's EventEmitter-based child process. */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { signInWithPi } from "../packages/oar/src/runtimes/pi/cli-login.js";
import { openScriptTerminal, type ScriptTerminalHost } from "../packages/oar/src/shared/executable/script-terminal.js";

const REDIRECT = "http://127.0.0.1:41234/oauth2callback";
const URL_LINE = `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(REDIRECT)}&state=drain-canary`;
const NOTICE = "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.\n  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services";
const QUESTION = "Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here:";
const CHALLENGE = `Open this URL to sign in:\n  ${URL_LINE}\n${NOTICE}\n${QUESTION} (${REDIRECT}): `;
const CALLBACK = `${REDIRECT}?state=drain-canary&code=drain-code`;

function fakeStreamTerminal() {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), { pid: 99_999, stdin, stdout });
  const host: ScriptTerminalHost = {
    findScript: () => "/usr/bin/script",
    // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Minimal fake ChildProcess for deterministic exit/drain ordering.
    spawn: (() => child) as unknown as ScriptTerminalHost["spawn"],
    listProcesses: () => [{ pid: process.pid, parentPid: 1, startedAt: "1" }],
    signal: (_pid, sig) => {
      child.emit("exit", null, sig);
      child.emit("close", null, sig);
    },
    hostPid: process.pid,
    hostStartedAt: () => "1",
    killMarked: async () => {},
  };
  return { child, stdin, stdout, host };
}

function openFake(host: ScriptTerminalHost) {
  return openScriptTerminal({ command: "pi", cwd: process.cwd(), env: {}, cols: 80, rows: 24, platform: "linux" }, host);
}

function recordFakeTerminal() {
  vi.useFakeTimers();
  const fake = fakeStreamTerminal();
  const terminal = openFake(fake.host);
  const events: string[] = [];
  terminal?.onData((chunk) => { events.push(`data:${chunk}`); });
  terminal?.onExit(() => { events.push("exit"); });
  return { ...fake, terminal, events };
}

afterEach(() => {
  vi.useRealTimers();
});

test("openScriptTerminal waits for buffered stdout after exit, flushes trailing bytes, and fires onExit once", async () => {
  const { child, stdout, terminal, events } = recordFakeTerminal();
  child.emit("exit", 0, null);
  expect(events).toEqual([]);
  stdout.end(Buffer.concat([Buffer.from("saved"), Buffer.from([0xE2, 0x9D])]));
  child.emit("close", 0, null);
  await vi.advanceTimersByTimeAsync(5000);
  expect(events).toEqual(["data:saved", "data:\uFFFD", "exit"]);
  await terminal?.kill();
});

test("openScriptTerminal closes stdout on drain timeout, drops late data, and fires onExit once", async () => {
  const { child, stdout, terminal, events } = recordFakeTerminal();
  child.emit("exit", 0, null);
  expect(events).toEqual([]);
  await vi.advanceTimersByTimeAsync(2500);
  expect(stdout.destroyed).toBe(true);
  stdout.emit("data", Buffer.from("late"));
  child.emit("close", 0, null);
  expect(events).toEqual(["exit"]);
  await terminal?.kill();
});

test("signInWithPi succeeds when child exit precedes the final saved stdout chunk", async () => {
  const { child, stdin, stdout, host } = fakeStreamTerminal();
  stdin.once("data", () => {
    child.emit("exit", 0, null);
    stdout.end("\nGoogle AI Ultra plan connected. Credentials saved to /tmp/auth.json\n");
    child.emit("close", 0, null);
  });
  queueMicrotask(() => { stdout.write(CHALLENGE); });
  await expect(signInWithPi("pi", {}, { onEvent() {}, prompt: async () => CALLBACK }, (input) => openScriptTerminal(input, host))).resolves.toBeUndefined();
});

test("signInWithPi ignores trailing saved text in the same chunk after synchronous abort inside onEvent", async () => {
  const { stdout, host } = fakeStreamTerminal();
  const controller = new AbortController();
  const seen: string[] = [];
  queueMicrotask(() => { stdout.write(`${CHALLENGE}\nGoogle AI Ultra plan connected. Credentials saved to /tmp/auth.json\n`); });
  const result = await signInWithPi("pi", {}, {
    signal: controller.signal,
    onEvent(event) {
      seen.push(event.kind);
      if (event.kind === "auth_url") { controller.abort(); }
    },
    async prompt() { seen.push("prompt"); return CALLBACK; },
  }, (input) => openScriptTerminal(input, host)).catch((error: unknown) => error);
  expect(result).toEqual(new Error("Pi sign-in cancelled or timed out"));
  expect(seen).toEqual(["auth_url"]);
  expect(JSON.stringify(result)).not.toMatch(/drain-canary|drain-code/u);
});
