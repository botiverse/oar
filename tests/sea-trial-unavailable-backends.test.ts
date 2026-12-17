import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test("the final summary distinguishes unavailable skips from executed clean backends", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-unavailable-"));
  dirs.push(runDir);
  let stdout = "";
  const code = await runAll(["mock", "scripted"], {}, {
    stdout: { write: (text: string) => { stdout += text; return true; } },
    stderr: { write: () => true },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({
      target,
      code: 0,
      summary: [],
      ...(target === "mock" ? { unavailable: true } : {}),
    }),
  });

  expect(code).toBe(0);
  expect(stdout).toContain("all 2 backends clean (1 unavailable skipped)\n");
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({ results: [{ target: "mock", unavailable: true }, { target: "scripted" }] });
});
