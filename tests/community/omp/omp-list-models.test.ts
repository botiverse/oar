import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { ListModelsResult } from "../../../packages/oar/src/contracts/list-models.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) { cleanup(); } });

async function list(scenario: string): Promise<{ readonly result: Promise<ListModelsResult>; readonly home: string; readonly launch: () => string[] }> {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-models-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const command = path.join(home, "omp");
  copyFileSync(new URL("fake-omp.mjs", import.meta.url), command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  const log = path.join(home, "log");
  const result = createOmpRuntime().listModels({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home, FAKE_OMP_SCENARIO: scenario, FAKE_OMP_LOG: log }, timeoutMs: 10_000 });
  await Promise.allSettled([result]);
  // oxlint-disable-next-line typescript/no-unsafe-return -- the fake's first log line is its own argv.
  return { result, home, launch: () => JSON.parse(readFileSync(log, "utf8").split("\n")[0] ?? "").argv };
}

test.skipIf(process.platform === "win32")("every row is listed with its levels; only the current model has a default level", async () => {
  const { result, home, launch } = await list("ok");
  expect(await result).toEqual({ kind: "ok", models: [
    { id: "aimock/plain", provider: { id: "aimock" } },
    { id: "aimock/aimock-model", displayName: "The mock", effortLevels: ["off", "low", "high"], default: true, defaultEffort: "high", provider: { id: "aimock" } },
    { id: "router/vendor/thinker", displayName: "Thinker", effortLevels: ["low", "medium"], provider: { id: "router" } },
  ] });
  expect(launch()).toEqual(["--mode", "rpc", "--no-title", "--approval-mode", "yolo", "--no-session"]);
  expect(existsSync(path.join(home, ".omp"))).toBe(false);
});

test.skipIf(process.platform === "win32")("with no usable provider omp exits, which reads as unauthenticated", async () => {
  expect(await (await list("no-provider")).result).toMatchObject({ kind: "unauthenticated", detail: expect.stringContaining("Use /login") });
});

test.skipIf(process.platform === "win32").each(["picker-fails", "bad-config"])("a catalog omp cannot load fails with its reason (%s)", async (scenario) => {
  await expect((await list(scenario)).result).rejects.toThrow("models.yml: bad indentation");
});

test.skipIf(process.platform === "win32")("an extension that asks something at startup is answered, so the listing is not held up", async () => {
  expect(await (await list("startup-dialog")).result).toMatchObject({ kind: "ok" });
});
