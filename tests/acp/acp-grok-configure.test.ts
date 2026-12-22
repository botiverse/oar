/* oxlint-disable eslint/max-statements -- Native configure ordering is the subject of each test. */
import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { fileURLToPath } from "node:url";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { grokAcpProfile } from "../../packages/oar/src/runtimes/grok/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-acp-agent.mjs", import.meta.url));
const installation = { kind: "available", via: "executable", command: process.execPath } as const;

async function startGrok(mode = "grok-live", env?: Record<string, string>, extra?: Partial<SessionOptions>): Promise<Session> {
  return acpSession({ ...grokAcpProfile, args: [fixture, mode] })(installation, { cwd: process.cwd(), ...(env === undefined ? {} : { env }), ...extra });
}

test("Grok ACP exposes configure only from verified opening readback and orders model then effort", async () => {
  const session = await startGrok();
  assert.equal(typeof session.configure, "function");
  expect(await session.configure?.({ model: "requested-y", effort: "high" })).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("requested-y");
  expect(session.effort().value).toBe("high");
  const records = session.records();
  const configure = records.find(record => record.kind === "request" && record.body.kind === "configure");
  const modelFrame = records.find(record => record.kind === "frame" && record.body.events.some(event => event.kind === "model" && event.model === "requested-y"));
  const effortFrame = records.find(record => record.kind === "frame" && record.body.events.some(event => event.kind === "effort" && event.effort === "high"));
  const response = records.find(record => record.kind === "response" && configure?.kind === "request" && record.requestId === configure.id);
  assert.ok(configure?.kind === "request" && modelFrame !== undefined && effortFrame !== undefined && response !== undefined);
  assert.ok(configure.seq < modelFrame.seq);
  assert.ok(modelFrame.seq < effortFrame.seq);
  assert.ok(effortFrame.seq < response.seq);
  await session.dispose();
});

test("Grok ACP rejects configure while a turn or adapter-held input is pending", async () => {
  const active = await startGrok();
  await active.prompt("hold");
  expect(await active.configure?.({ model: "requested-y" })).toMatchObject({ kind: "rejected", code: "busy" });
  await active.dispose();
  const queued = await startGrok();
  await queued.queue("later");
  expect(await queued.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "busy" });
  await queued.dispose();
});

test("Grok ACP maps native effort refusal and validates before busy gating", async () => {
  const session = await startGrok();
  await session.prompt("hold");
  expect(await session.configure?.({})).toMatchObject({ kind: "rejected", code: "unsupported" });
  await session.dispose();
  const refused = await startGrok();
  expect(await refused.configure?.({ effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  await refused.dispose();
});

test("Grok ACP waits for native readback instead of trusting a request echo", async () => {
  const session = await startGrok("grok-live");
  expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("requested-y");
  await session.dispose();
});

test("Grok ACP accepts the wrapped model readback used by newer shells", async () => {
  const session = await startGrok("grok-live", { FAKE_ACP_GROK_META_WRAPPED: "1" });
  expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("requested-y");
  await session.dispose();
});

test("Grok ACP clears the folded effort when a model readback has no effort selector", async () => {
  const session = await startGrok("grok-live", { FAKE_ACP_GROK_NO_EFFORT_MODEL: "requested-y" });
  try {
    expect(session.effort().value).toBe("medium");
    expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "accepted" });
    expect(session.model().value).toBe("requested-y");
    expect(session.effort().value).toBeNull();
    const update = session.records().find(record => record.kind === "frame" && record.body.type === "config_option_update" && record.body.events.some(event => event.kind === "model" && event.model === "requested-y"));
    expect(update?.kind === "frame" ? update.body.events : []).toContainEqual({ kind: "effort", effort: null });
  } finally {
    await session.dispose();
  }
});

test("Grok ACP meta-only model switches replace stale opening models.currentModelId for subsequent rollback", async () => {
  const session = await startGrok("grok-live", { FAKE_ACP_GROK_META_ONLY: "1" });
  try {
    expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["requested-y", "medium"]);
    expect(await session.configure?.({ model: "requested-z", effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    expect([session.model().value, session.effort().value]).toEqual(["requested-y", "medium"]);
  } finally {
    await session.dispose();
  }
});

test("Grok ACP open-time _meta model updates preserved configOptions model row for configure rollback", async () => {
  const session = await startGrok("grok-live", { FAKE_ACP_GROK_NO_OPEN_PUSH: "1" }, { model: "requested-y" });
  try {
    expect(session.model().value).toBe("requested-y");
    expect(await session.configure?.({ model: "requested-z", effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    expect([session.model().value, session.effort().value]).toEqual(["requested-y", "medium"]);
  } finally {
    await session.dispose();
  }
});
