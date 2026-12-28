/* oxlint-disable eslint/max-statements -- ACP model/effort switching and rollback are one native contract. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { grokRuntime, type Session } from "../../packages/oar/src/index.js";
import { startGrokAimock } from "../harness/aimock-acp.js";
import { expectAvailable } from "./support/asserts.js";

test.skipIf(process.env.OAR_TEST !== "grok-aimock")("Grok ACP live configure switches model and effort, and rolls back a refused combined change", async () => {
  const provider = await startGrokAimock((mock) => { mock.onMessage(/^[\s\S]*$/u, { content: "ok" }); });
  let session: Session | undefined = undefined;
  try {
    const configPath = path.join(provider.env.GROK_HOME ?? "", "config.toml");
    const config = await readFile(configPath, "utf8");
    const baseUrl = /base_url = "([^"]+)"/u.exec(config)?.[1];
    assert.ok(baseUrl !== undefined);
    // Grok only advertises reasoning_effort for its known reasoning models.
    // Keep both models on the local aimock endpoint while using the real IDs
    // whose per-model effort menus are shipped by the Grok executable.
    const configured = `${config.replace('default = "aimock-model"', 'default = "grok-4.5"')}\n[model.grok-4.5]\nmodel = "grok-4.5"\nbase_url = ${JSON.stringify(baseUrl)}\napi_key = "aimock"\napi_backend = "chat_completions"\ncontext_window = 128000\nmax_completion_tokens = 1000\n[model.grok-4.6]\nmodel = "grok-4.6"\nbase_url = ${JSON.stringify(baseUrl)}\napi_key = "aimock"\napi_backend = "chat_completions"\ncontext_window = 128000\nmax_completion_tokens = 1000\n`;
    await writeFile(configPath, configured);
    const installation = await grokRuntime.installation();
    expectAvailable(installation, "grok");
    session = await grokRuntime.session(installation, { cwd: process.cwd(), env: provider.env });
    expect(typeof session.configure).toBe("function");
    const originalModel = session.model().value;
    expect(await session.configure?.({ model: "grok-4.6", effort: "high" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["grok-4.6", "high"]);
    expect(await session.configure?.({ model: "aimock-model" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["aimock-model", null]);
    expect(await session.configure?.({ model: originalModel ?? "aimock-model", effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    expect([session.model().value, session.effort().value]).toEqual(["aimock-model", null]);
  } finally {
    await session?.dispose();
    await provider.stop();
  }
}, 120_000);
