/* oxlint-disable eslint/max-statements, unicorn/prefer-event-target -- Output failures use synchronous EventEmitter and real process fixtures. */
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { runAll } from "../sea-trial/all.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

test.each(["summary", "final"])("a %s output failure retains the report and returns a failure", async stage => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-output-errors-"));
  dirs.push(runDir);
  let stderr = "";
  const code = await runAll(["mock"], {}, {
    stdout: {
      write(text: string) {
        if ((stage === "summary" && text.startsWith("──")) || (stage === "final" && text.startsWith("all "))) {
          throw new Error("closed output");
        }
        return true;
      },
    },
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: ["mock summary"] }),
  });

  expect(code).toBe(1);
  expect(stderr).toBe("sea-trial all: cannot write output: closed output\n");
  const reportPath = path.join(runDir, "report.json");
  const report: unknown = JSON.parse(readFileSync(reportPath, "utf8"));
  expect(report).toMatchObject({
    runDir,
    results: [{ target: "mock", code: 0, summary: ["mock summary"] }],
  });
});

test("an undefined synchronous throw is still an output failure", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-output-errors-"));
  dirs.push(runDir);
  let stderr = "";
  let writes = 0;
  const code = await runAll(["mock"], {}, {
    stdout: {
      write: () => {
        writes += 1;
        // oxlint-disable-next-line eslint/no-throw-literal, typescript/only-throw-error -- Exercise a non-Error thrown value at the output boundary.
        throw undefined;
      },
    },
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: ["mock summary"] }),
  });

  expect(code).toBe(1);
  expect(writes).toBe(1);
  expect(stderr).toBe("sea-trial all: cannot write output: undefined\n");
  expect(readFileSync(path.join(runDir, "report.json"), "utf8")).toContain("mock summary");
});

test.each([false, true])("a synchronous EventEmitter writer settles with failure=%s", async failing => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-output-errors-"));
  dirs.push(runDir);
  const writes: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    write(text: string) {
      writes.push(text);
      if (failing) { throw new Error("synchronous emitter failure"); }
      return true;
    },
  });
  let stderr = "";
  const code = await runAll(["mock"], {}, {
    stdout,
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: ["ok"] }),
  });

  expect(code).toBe(failing ? 1 : 0);
  expect(writes).toHaveLength(failing ? 1 : 4);
  expect(stdout.listenerCount("error")).toBe(0);
  expect(stderr).toBe(failing ? "sea-trial all: cannot write output: synchronous emitter failure\n" : "");
  expect(readFileSync(path.join(runDir, "report.json"), "utf8")).toContain("ok");
});

test("a synchronous JSON output failure retains the report", async () => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-output-errors-"));
  dirs.push(runDir);
  let stderr = "";
  const code = await runAll(["mock", "--json"], {}, {
    stdout: { write: () => { throw new Error("closed JSON output"); } },
    stderr: { write: (text: string) => { stderr += text; return true; } },
  }, {
    resolveRunDir: () => runDir,
    execute: async target => ({ target, code: 0, summary: ["mock summary"] }),
  });

  expect(code).toBe(1);
  expect(stderr).toBe("sea-trial all: cannot write output: closed JSON output\n");
  expect(readFileSync(path.join(runDir, "report.json"), "utf8")).toContain("mock summary");
});

test.each([{ mode: "text", args: [] }, { mode: "JSON", args: ["--json"] }])(
  "a real closed stdout pipe in $mode mode produces one concise error and retains the report", async ({ args }) => {
  const runDir = mkdtempSync(path.join(tmpdir(), "oar-sea-trial-output-errors-"));
  dirs.push(runDir);
  const child = spawn(process.execPath, [
    "--import", "tsx", "sea-trial/all.ts", "--backend", "mock", "--case", "installation.snapshot", ...args,
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, OAR_TRIAL_RUN_DIR: runDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.stdout.destroy();
  const closed: unknown = await once(child, "close");

  expect(closed).toEqual([1, null]);
  expect(stderr).toContain("sea-trial all: cannot write output:");
  expect(stderr.match(/cannot write output/gu)).toHaveLength(1);
  expect(stderr).not.toMatch(/\n\s+at /u);
  const report: unknown = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
  expect(report).toMatchObject({
    selection: { backends: ["mock"], cases: ["installation.snapshot"] },
    results: [{ target: "mock", code: 0 }],
  });
}, 30_000);
