import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Session, SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";
import { asRecord, parseJson, type JsonRecord } from "../../../packages/oar/src/shared/json.js";

const PROMPT = "You are the host's agent. @AGENTS.md {{x}}\n\nSecond paragraph.\n";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) { cleanup(); } });

function fakeOmp(): { readonly open: (options: Partial<SessionOptions>) => Promise<Session>; readonly logged: () => JsonRecord[] } {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-prompt-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const command = path.join(home, "omp");
  copyFileSync(new URL("fake-omp.mjs", import.meta.url), command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  const log = path.join(home, "omp.log");
  writeFileSync(log, "");
  return {
    open: async (options) => createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home, FAKE_OMP_LOG: log }, ...options }),
    logged: () => readFileSync(log, "utf8").split("\n").flatMap((line) => asRecord(parseJson(line)) ?? []),
  };
}

/** The value omp was launched with after `--system-prompt`. */
function promptArgument(logged: readonly JsonRecord[]): string {
  const argv = logged.find((entry) => Array.isArray(entry.argv))?.argv;
  const value: unknown = Array.isArray(argv) ? argv[argv.indexOf("--system-prompt") + 1] : undefined;
  if (typeof value !== "string") { throw new TypeError("omp was launched without --system-prompt"); }
  return value;
}

test.skipIf(process.platform === "win32")("omp reads the prompt as given from a private file that lives as long as the process", async () => {
  const { open, logged } = fakeOmp();
  const session = await open({ systemPrompt: PROMPT });
  const file = promptArgument(logged());
  try {
    expect(logged()).toContainEqual({ systemPrompt: PROMPT, mode: "600" });
    expect(readFileSync(file, "utf8")).toBe(PROMPT);
  } finally { await session.dispose(); }
  expect(existsSync(path.dirname(file))).toBe(false);
});

test.skipIf(process.platform === "win32")("a refused open leaves no prompt file behind", async () => {
  const { open, logged } = fakeOmp();
  await expect(open({ systemPrompt: PROMPT, model: "aimock/missing" })).rejects.toMatchObject({ failure: "model_unavailable" });
  expect(existsSync(path.dirname(promptArgument(logged())))).toBe(false);
});

test.skipIf(process.platform === "win32")("an empty replacement is refused before omp starts; omitting it passes no flag", async () => {
  const { open, logged } = fakeOmp();
  await expect(open({ systemPrompt: "" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "systemPrompt" });
  expect(logged()).toEqual([]);
  await (await open({})).dispose();
  expect(JSON.stringify(logged()[0])).not.toContain("--system-prompt");
});
