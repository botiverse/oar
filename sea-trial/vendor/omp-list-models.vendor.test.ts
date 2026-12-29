import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import type { ListModelsResult } from "../../packages/oar/src/index.js";
import { startOmpAimock } from "../harness/omp-aimock.js";
import { expectAvailable } from "./support/asserts.js";

/** Real omp's listing in a fresh home holding only `modelsYml`, or the scripted provider without one. */
async function list(modelsYml?: string): Promise<ListModelsResult> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock(() => {});
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-omp-models-"));
  try {
    if (modelsYml !== undefined) { await writeFile(path.join(aimock.env.HOME ?? "", ".omp", "agent", "models.yml"), modelsYml); }
    return await runtime.listModels(installation, { cwd, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null } });
  } finally {
    await aimock.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp model listing", () => {
  test("the configured model is the default, with its own levels and the level a session opens at", async () => {
    expect(await list()).toEqual({ kind: "ok", models: [
      { id: "aimock/aimock-model", displayName: "aimock", effortLevels: ["off", "low", "high"], default: true, defaultEffort: "high", provider: { id: "aimock" } },
    ] });
  }, 60_000);

  test("no provider at all is a missing login; a models.yml omp cannot read is a failure", async () => {
    expect(await list("providers: {}\n")).toMatchObject({ kind: "unauthenticated" });
    await expect(list("providers:\n  aimock:\n   baseUrl: [\n")).rejects.toThrow("models.yml");
  }, 60_000);
});
