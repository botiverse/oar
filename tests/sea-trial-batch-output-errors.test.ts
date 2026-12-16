import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
