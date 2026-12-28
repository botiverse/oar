import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { factoryRuntime } from "../../packages/oar/src/runtimes/factory/index.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { asRecord, asRecordList, parseJson } from "../../packages/oar/src/shared/json.js";
import { startFactoryAimock } from "../harness/factory-aimock.js";
import { expectAvailable } from "./support/asserts.js";

const enabled = process.env.OAR_TEST === "factory-aimock";

test.skipIf(!enabled)("an effort opens only where the model lists it, and is the one the provider receives, on a new session and a resume", async () => {
  const provider = await startFactoryAimock();
  try {
    const settingsPath = path.join(provider.env.HOME ?? "", ".factory", "settings.json");
    const settings = asRecord(parseJson(await readFile(settingsPath, "utf8")));
    const [custom] = asRecordList(settings?.customModels);
    // droid lists off, low, medium and high for a custom model with a `reasoningEffort`.
    await writeFile(settingsPath, JSON.stringify({ ...settings, customModels: [{ ...custom, displayName: "Effort", reasoningEffort: "high" }] }));
    const installation = await factoryRuntime.installation();
    expectAvailable(installation, "Factory droid");
    const base = { cwd: provider.cwd, env: provider.env, model: "custom:Effort-0" };
    const sent = (): unknown => provider.mock.getRequests().map(request => asRecord(request.body)?.reasoning_effort).at(-1);
    const first = await factoryRuntime.session(installation, { ...base, effort: "low" });
    try {
      await promptAndWait(first, "first", { timeoutMs: 30_000 });
      expect(sent()).toBe("low");
    } finally { await first.dispose(); }
    // From 1.28.0 droid reports xhigh as applied and sends high.
    await expect(factoryRuntime.session(installation, { ...base, effort: "xhigh" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort" });
    await expect(factoryRuntime.session(installation, { ...base, effort: "xhigh", resume: first.id })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort" });
    const resumed = await factoryRuntime.session(installation, { ...base, effort: "medium", resume: first.id });
    try {
      await promptAndWait(resumed, "second", { timeoutMs: 30_000 });
      expect(sent()).toBe("medium");
    } finally { await resumed.dispose(); }
  } finally { await provider.stop(); }
}, 90_000);
