/* oxlint-disable eslint/max-statements -- Native Antigravity configure ordering and rollback are one protocol contract. */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { antigravityAcpProfile } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { asRecordList, asRecord } from "../../packages/oar/src/shared/json.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-acp-agent.mjs", import.meta.url));
const installation = { kind: "available", via: "executable", command: process.execPath } as const;

async function startAntigravity(env?: Record<string, string>, extra?: Partial<SessionOptions>): Promise<Session> {
  return acpSession({ ...antigravityAcpProfile, args: [fixture, "antigravity"] })(installation, { cwd: process.cwd(), ...(env === undefined ? {} : { env }), ...extra });
}

function optionRows(native: unknown) {
  return asRecordList(asRecord(native)?.configOptions);
}

test("Antigravity ACP configures model and effort at an idle boundary", async () => {
  const session = await startAntigravity();
  try {
    assert.equal(typeof session.configure, "function");
    expect(await session.configure?.({ model: "requested-y", effort: "high" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["requested-y", "high"]);
    const calls = session.records().filter(record => record.kind === "frame" && (record.body.type === "session/set_config_option" || record.body.type === "config_option_update"));
    expect(calls.some(record => record.kind === "frame" && record.body.type === "session/set_config_option"
      && optionRows(record.body.native).some(option => option.id === "model" && option.currentValue === "requested-y"))).toBe(true);
    expect(calls.some(record => record.kind === "frame" && record.body.type === "session/set_config_option"
      && optionRows(record.body.native).some(option => option.id === "thought_level" && option.currentValue === "high"))).toBe(true);
  } finally {
    await session.dispose();
  }
});

test("Antigravity ACP clears effort when a model readback omits the thought-level option", async () => {
  const session = await startAntigravity({ FAKE_ACP_AGY_EFFORT_MENUS: JSON.stringify({ "requested-y": null }) });
  try {
    expect(session.effort().value).toBe("medium");
    expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["requested-y", null]);
    const update = session.records().find(record => record.kind === "frame" && record.body.events.some(event => event.kind === "model" && event.model === "requested-y"));
    expect(update?.kind === "frame" ? update.body.events : []).toContainEqual({ kind: "effort", effort: null });
  } finally {
    await session.dispose();
  }
});

test("Antigravity ACP rolls back a refused combined change", async () => {
  const session = await startAntigravity();
  try {
    expect(await session.configure?.({ model: "requested-y", effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    expect([session.model().value, session.effort().value]).toEqual(["fixture-model-x", "medium"]);
  } finally {
    await session.dispose();
  }
});
