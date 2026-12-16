import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { parseAllArgs } from "../sea-trial/cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-batch-concurrency-"));
  dirs.push(dir);
  return dir;
}

function output() {
  let stderr = "";
  return {
    io: {
      stdout: { write: () => true },
      stderr: { write: (text: string) => { stderr += text; return true; } },
    },
    stderr: () => stderr,
  };
}

test("batch concurrency has an independent environment setting and explicit precedence", () => {
  expect(parseAllArgs([], { OAR_TEST_BATCH_CONCURRENCY: "2", OAR_TEST_CONCURRENCY: "3" })).toMatchObject({
    kind: "run", concurrency: 2,
  });
  expect(parseAllArgs(["--concurrency", "4"], {
    OAR_TEST_BATCH_CONCURRENCY: "2", OAR_TEST_CONCURRENCY: "3",
  })).toMatchObject({ kind: "run", concurrency: 4 });
  expect(parseAllArgs([], { OAR_TEST_BATCH_CONCURRENCY: "" })).toMatchObject({ kind: "run", concurrency: undefined });
  expect(parseAllArgs([], { OAR_TEST_CONCURRENCY: "3" })).toMatchObject({ kind: "run", concurrency: undefined });
});

test("runAll passes the inherited batch limit to the backend scheduler", async () => {
  const out = output();
  let requested: number | undefined = undefined;
  expect(await runAll(["mock", "scripted"], { OAR_TEST_BATCH_CONCURRENCY: "1" }, out.io, {
    resolveRunDir: () => tempDir(),
    execute: async target => ({ target, code: 0, summary: [] }),
    // oxlint-disable-next-line eslint/max-params -- Match the production scheduler signature to observe its fourth argument.
    runBackends: async (targets, run, _cores, concurrency) => {
      requested = concurrency;
      const results = [];
      // eslint-disable-next-line no-await-in-loop -- This scheduler control observes the inherited sequential limit.
      for (const target of targets) { results.push(await run(target)); }
      return results;
    },
  })).toBe(0);
  expect(requested).toBe(1);
});

test.each(["0", "-1", "1.5", "nope", "9007199254740992"])("invalid inherited batch concurrency %s prevents artifacts and children", async concurrency => {
  const out = output();
  const resolveRunDir = vi.fn(() => tempDir());
  const execute = vi.fn(async (target: string) => ({ target, code: 0, summary: [] }));
  expect(await runAll(["mock"], { OAR_TEST_BATCH_CONCURRENCY: concurrency }, out.io, { resolveRunDir, execute })).toBe(1);
  expect(resolveRunDir).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(out.stderr()).toBe("sea-trial all: OAR_TEST_BATCH_CONCURRENCY must be a positive safe integer\n");
});
