import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { asRecord } from "../packages/oar/src/shared/json.js";

const isolatedModule = pathToFileURL(path.join(import.meta.dirname, "../packages/oar/src/shared/executable/isolated.ts")).href;

test("runIsolated clears its pipe-drain timer on close so a host reaches beforeExit immediately", () => {
  const script = `
    import { runIsolated } from ${JSON.stringify(isolatedModule)};
    const res = await runIsolated(process.execPath, ["-e", "console.log('ok')"], { env: process.env, timeoutMs: 5000 });
    const afterRun = Date.now();
    process.once("beforeExit", () => {
      console.log(JSON.stringify({ exitCode: res.exitCode, stdout: res.stdout.trim(), postRunMs: Date.now() - afterRun }));
    });
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    timeout: 15_000,
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  const parsed = asRecord(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}"));
  expect(parsed).toMatchObject({ exitCode: 0, stdout: "ok" });
  // Previously a leaked ref'd 2000ms PIPE_DRAIN_MS timer delayed beforeExit by ~2000ms after runIsolated resolved.
  expect(typeof parsed?.postRunMs === "number" ? parsed.postRunMs : Infinity).toBeLessThan(1000);
});
