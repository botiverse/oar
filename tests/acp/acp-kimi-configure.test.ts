/* oxlint-disable eslint/max-statements -- End-to-end control assertions keep the stream ordering evidence together. */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { kimiAcpProfile } from "../../packages/oar/src/runtimes/kimi/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-acp-agent.mjs", import.meta.url));
const installation = { kind: "available", via: "executable", command: process.execPath } as const;

async function startKimi(mode = "kimi-live"): Promise<Session> {
  return acpSession({ ...kimiAcpProfile, args: [fixture, mode] })(installation, { cwd: process.cwd() });
}

test("Kimi ACP exposes live configure only after model and thinking readback", async () => {
  const session = await startKimi();
  assert.equal(typeof session.configure, "function");
  const result = await session.configure?.({ model: "requested-y", effort: "high" });
  expect(result).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("requested-y");
  expect(session.effort().value).toBe("high");
  const records = session.records();
  const configure = records.find(record => record.kind === "request" && record.body.kind === "configure");
  const modelUpdate = records.find(record => record.kind === "frame" && record.body.type === "config_option_update" && record.body.events.some(event => event.kind === "model" && event.model === "requested-y"));
  const effortUpdate = records.find(record => record.kind === "frame" && record.body.type === "config_option_update" && record.body.events.some(event => event.kind === "effort" && event.effort === "high"));
  const response = records.find(record => record.kind === "response" && configure?.kind === "request" && record.requestId === configure.id);
  assert.ok(configure?.kind === "request");
  assert.ok(modelUpdate !== undefined);
  assert.ok(effortUpdate !== undefined);
  assert.ok(response !== undefined);
  assert.ok(configure.seq < modelUpdate.seq);
  assert.ok(modelUpdate.seq < effortUpdate.seq);
  assert.ok(effortUpdate.seq < response.seq);
  await session.dispose();
});

test("Kimi ACP refuses configure while a turn or held input is pending", async () => {
  const active = await startKimi();
  await active.prompt("hold");
  expect(await active.configure?.({ model: "requested-y" })).toMatchObject({ kind: "rejected", code: "busy" });
  await active.dispose();

  const queued = await startKimi();
  await queued.queue("later");
  expect(await queued.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "busy" });
  await queued.dispose();
});

test("Kimi ACP leaves configure absent when the open response has no effort selector", async () => {
  const session = await startKimi("no-thought-level");
  expect("configure" in session).toBe(false);
  await session.dispose();
});

test("Kimi ACP turns a native configuration refusal into runtime_refused", async () => {
  const session = await startKimi();
  const result = await session.configure?.({ effort: "bogus" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  await session.dispose();
});

