/* oxlint-disable eslint/max-statements -- Live configure keeps the native and record-stream assertions together. */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createPiRuntime, type Session } from "../../packages/oar/src/index.js";
import { startPiAimock } from "../harness/aimock.js";
import { piRpcTestOptions } from "../harness/pi-rpc.js";
import { expectAvailable } from "./support/asserts.js";

const rpc = process.env.OAR_TEST === "pi-rpc-aimock";
const enabled = rpc || process.env.OAR_TEST === "pi-aimock";
const runtime = createPiRuntime(rpc ? piRpcTestOptions() : { execution: "in-process" });

async function open(extension?: string): Promise<{ readonly session: Session; readonly stop: () => Promise<void> }> {
  const provider = await startPiAimock((mock) => { mock.onMessage(/^[\s\S]*$/u, { content: "ok" }); }, { reasoningModel: true, captureRaw: true });
  try {
    if (extension !== undefined) {
      const agentDir = process.env.OAR_PI_AGENT_DIR;
      assert.ok(agentDir !== undefined);
      await mkdir(path.join(agentDir, "extensions"), { recursive: true });
      await writeFile(path.join(agentDir, "extensions", "configure-delay.ts"), extension);
    }
    const installation = await runtime.installation();
    expectAvailable(installation, "pi");
    const options = { cwd: process.cwd(), model: "aimock/aimock-thinking", effort: "low" } as const;
    const session = await runtime.session(installation, options);
    return { session, stop: async () => { await session.dispose(); await provider.stop(); } };
  } catch (error) {
    await provider.stop();
    throw error;
  }
}

test.skipIf(!enabled)("Pi live configure switches model and effort, refuses clamped effort, and rolls back the combined request", async () => {
  const { session, stop } = await open();
  try {
    expect(await session.configure?.({ effort: "high" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["aimock/aimock-thinking", "high"]);
    expect(await session.configure?.({ model: "aimock/aimock-model", effort: "high" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    expect([session.model().value, session.effort().value]).toEqual(["aimock/aimock-thinking", "high"]);
    expect(await session.configure?.({ model: "aimock/aimock-model" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["aimock/aimock-model", "off"]);
    const restored = await session.configure?.({ model: "aimock/aimock-thinking", effort: "high" });
    expect(restored).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["aimock/aimock-thinking", "high"]);
  } finally { await stop(); }
}, 120_000);

test.skipIf(!enabled)("Pi live configure keeps native model and effort changes out of global settings", async () => {
  const { session, stop } = await open();
  try {
    const agentDir = process.env.OAR_PI_AGENT_DIR;
    assert.ok(agentDir !== undefined);
    const settings = path.join(agentDir, "settings.json");
    const before = await readFile(settings, "utf8");
    expect(await session.configure?.({ effort: "high" })).toMatchObject({ kind: "accepted" });
    expect(await readFile(settings, "utf8")).toBe(before);
  } finally { await stop(); }
}, 120_000);

test.skipIf(!enabled)("Pi live configure uses non-persistent native changes and orders a held prompt after its response", async () => {
  const { session, stop } = await open(`export default pi => pi.on("model_select", async () => { await new Promise(resolve => setTimeout(resolve, 100)); });`);
  try {
    const configure = session.configure?.({ model: "aimock/aimock-model" });
    await new Promise<void>(resolve => { setTimeout(resolve, 10); });
    const queued = await session.queue("after configure");
    const configured = await configure;
    expect(configured).toMatchObject({ kind: "accepted" });
    expect(queued.response.body).toMatchObject({ kind: "accepted", queued: "adapter" });
    const configureRequest = session.records().find(record => record.kind === "request" && record.body.kind === "configure");
    const configureResponse = session.records().find(record => record.kind === "response" && configureRequest?.kind === "request" && record.requestId === configureRequest.id);
    const drainedPrompt = session.records().find(record => record.kind === "request" && record.body.kind === "prompt" && record.body.input === "after configure");
    assert.ok(configureResponse !== undefined && drainedPrompt !== undefined);
    expect(configureResponse.seq).toBeLessThan(drainedPrompt.seq);
  } finally { await stop(); }
}, 120_000);
