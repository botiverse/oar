import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { resolveRunDir } from "../sea-trial/harness/trace.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-run-dir-"));
  dirs.push(dir);
  return dir;
}

test("default run directories are unique even within the same millisecond", () => {
  vi.useFakeTimers();
  vi.setSystemTime("2026-12-16T12:00:00.000Z");
  const cwd = tempDir();
  const first = resolveRunDir({}, cwd);
  const second = resolveRunDir({}, cwd);
  expect(first).not.toBe(second);
  expect(path.basename(first)).toMatch(/^run-2026-12-16T12-00-00\.000Z-[A-Za-z0-9]{6}$/u);
  expect(path.basename(second)).toMatch(/^run-2026-12-16T12-00-00\.000Z-[A-Za-z0-9]{6}$/u);
  expect(existsSync(first)).toBe(true);
  expect(existsSync(second)).toBe(true);
});

test("an explicitly configured run directory retains its exact absolute path", () => {
  const cwd = tempDir();
  const configured = resolveRunDir({ OAR_TRIAL_RUN_DIR: "chosen/run" }, cwd);
  expect(configured).toBe(path.join(cwd, "chosen", "run"));
  expect(resolveRunDir({ OAR_TRIAL_RUN_DIR: "chosen/run" }, cwd)).toBe(configured);
});

test("an empty run directory setting uses a fresh default", () => {
  const cwd = tempDir();
  const first = resolveRunDir({ OAR_TRIAL_RUN_DIR: "" }, cwd);
  const second = resolveRunDir({ OAR_TRIAL_RUN_DIR: "" }, cwd);
  expect(first).not.toBe(second);
  expect(path.dirname(first)).toBe(path.join(cwd, "oar-trial-run"));
  expect(path.dirname(second)).toBe(path.join(cwd, "oar-trial-run"));
});
