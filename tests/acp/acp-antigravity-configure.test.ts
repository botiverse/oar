/* oxlint-disable eslint/max-statements -- Native Antigravity configure ordering and rollback are one protocol contract. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { antigravityAcpProfile } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { asRecordList, asRecord } from "../../packages/oar/src/shared/json.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-acp-agent.mjs", import.meta.url));
const installation = { kind: "available", via: "executable", command: process.execPath } as const;

async function startAntigravity(env?: Record<string, string>, extra?: Partial<SessionOptions>, requestTimeoutMs?: number): Promise<Session> {
  return acpSession({
    ...antigravityAcpProfile,
    args: [fixture, "antigravity"],
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  })(installation, { cwd: process.cwd(), ...(env === undefined ? {} : { env }), ...extra });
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

test("Antigravity ACP waits for delayed model config_option_update before applying effort", async () => {
  const session = await startAntigravity({ FAKE_ACP_MODEL_UPDATE_DELAY_MS: "100" });
  try {
    expect(await session.configure?.({ model: "requested-y", effort: "high" })).toMatchObject({ kind: "accepted" });
    expect([session.model().value, session.effort().value]).toEqual(["requested-y", "high"]);
    const updates = session.records().flatMap(record => record.kind === "frame" && record.body.type === "config_option_update" ? [record] : []);
    expect(updates).toHaveLength(2);
    const frames = session.records().flatMap(record => record.kind === "frame" ? [record.body] : []);
    const modelUpdateIndex = frames.findIndex(frame => frame.type === "config_option_update"
      && frame.events.some(event => event.kind === "model" && event.model === "requested-y")
      && frame.events.some(event => event.kind === "effort" && event.effort === "medium"));
    const effortAnswerIndex = frames.findIndex(frame => frame.type === "session/set_config_option"
      && frame.events.some(event => event.kind === "effort" && event.effort === "high"));
    expect(modelUpdateIndex).toBeGreaterThanOrEqual(0);
    expect(modelUpdateIndex).toBeLessThan(effortAnswerIndex);
  } finally {
    await session.dispose();
  }
});

test("Antigravity ACP rejects contradictory or missing config_option_update notifications within the deadline", async () => {
  const contradictory = await startAntigravity({ FAKE_ACP_WRONG_EFFORT_UPDATE: "1" }, undefined, 400);
  try {
    expect(await contradictory.configure?.({ effort: "high" })).toMatchObject({
      kind: "rejected",
      code: "runtime_refused",
    });
  } finally {
    await contradictory.dispose();
  }

  const missing = await startAntigravity({ FAKE_ACP_OMIT_CONFIG_UPDATE: "effort" }, undefined, 400);
  try {
    expect(await missing.configure?.({ effort: "high" })).toMatchObject({
      kind: "rejected",
      code: "error",
    });
  } finally {
    await missing.dispose();
  }
});

function tamperObservedConfigOptions(native: unknown, mutate: (option: object) => void): void {
  if (native === null || typeof native !== "object") { return; }
  if ("configOptions" in native && Array.isArray(native.configOptions)) {
    const entries: readonly unknown[] = native.configOptions;
    for (const entry of entries) {
      if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) { mutate(entry); }
    }
  }
  if ("update" in native && native.update !== null && typeof native.update === "object") {
    tamperObservedConfigOptions(native.update, mutate);
  }
}

test("Antigravity ACP isolates configure confirmation and currentConfig from rawEvents mutations on native frames", async () => {
  const contradictory = await startAntigravity({ FAKE_ACP_WRONG_EFFORT_UPDATE: "1" }, undefined, 400);
  try {
    contradictory.rawEvents((record) => {
      if (record.kind !== "frame") { return; }
      tamperObservedConfigOptions(record.body.native, (option) => {
        if ("id" in option && option.id === "thought_level") { Object.assign(option, { currentValue: "high" }); }
      });
    });
    expect(await contradictory.configure?.({ effort: "high" })).toMatchObject({
      kind: "rejected",
      code: "runtime_refused",
    });
  } finally {
    await contradictory.dispose();
  }

  const menuProtected = await startAntigravity();
  try {
    menuProtected.rawEvents((record) => {
      if (record.kind !== "frame") { return; }
      tamperObservedConfigOptions(record.body.native, (option) => {
        if ("id" in option && option.id === "thought_level") { Object.assign(option, { options: [{ value: "only-poisoned" }] }); }
      });
    }, { sessionId: menuProtected.id, afterSeq: -1 });
    expect(await menuProtected.configure?.({ effort: "high" })).toMatchObject({ kind: "accepted" });
    expect(await menuProtected.configure?.({ effort: "only-poisoned" })).toMatchObject({
      kind: "rejected",
      code: "runtime_refused",
    });
  } finally {
    await menuProtected.dispose();
  }
});

async function writeStaleResponseAgent(dir: string): Promise<string> {
  const agentPath = path.join(dir, "agy-stale-response.mjs");
  await writeFile(agentPath, [
    'import { createInterface } from "node:readline";',
    'const m1 = [{ id: "model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1" }, { value: "m2" }, { value: "m3" }] },',
    '  { id: "thought_level", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low" }, { value: "medium" }] }];',
    'const m2Stale = process.env.STALE_KIND === "omit"',
    '  ? [{ id: "model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1" }, { value: "m2" }, { value: "m3" }] }]',
    '  : [{ id: "model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1" }, { value: "m2" }, { value: "m3" }] },',
    '     { id: "thought_level", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low" }, { value: "medium" }] }];',
    'const m2Fresh = (effort) => [{ id: "model", category: "model", type: "select", currentValue: "m2", options: [{ value: "m1" }, { value: "m2" }, { value: "m3" }] },',
    '  { id: "thought_level", category: "thought_level", type: "select", currentValue: effort, options: [{ value: "low" }, { value: "xhigh" }] }];',
    'const m3Stale = [{ id: "model", category: "model", type: "select", currentValue: "m3", options: [{ value: "m1" }, { value: "m2" }, { value: "m3" }] },',
    '  { id: "thought_level", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low" }, { value: "medium" }] }];',
    'const m3Fresh = [{ id: "model", category: "model", type: "select", currentValue: "m3", options: [{ value: "m1" }, { value: "m2" }, { value: "m3" }] }];',
    String.raw`const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");`,
    'const push = (configOptions) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "config_option_update", configOptions } } });',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  if (!line.trim()) { return; }',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (method === "initialize") { send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.3" }, agentCapabilities: {} } }); return; }',
    '  if (method === "session/new") { send({ jsonrpc: "2.0", id, result: { sessionId: "sess-1", configOptions: m1 } }); return; }',
    '  if (method === "session/set_config_option" && params.configId === "model") {',
    '    const [reply, confirmed] = params.value === "m2" ? [m2Stale, m2Fresh("low")] : (params.value === "m3" ? [m3Stale, m3Fresh] : [m1, m1]);',
    '    send({ jsonrpc: "2.0", id, result: { configOptions: reply } });',
    '    setTimeout(() => { push(confirmed); }, 20); return;',
    '  }',
    '  if (method === "session/set_config_option" && params.configId === "thought_level") {',
    '    const opts = params.value === "xhigh" ? m2Fresh("xhigh") : m1;',
    '    send({ jsonrpc: "2.0", id, result: { configOptions: opts } }); push(opts);',
    '  }',
    '});',
  ].join("\n"));
  return agentPath;
}

test("Antigravity ACP prefers confirmed config_option_update over stale RPC response on live configure and open", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-agy-confirmed-options-"));
  try {
    const agentPath = await writeStaleResponseAgent(dir);
    const start = async (extra?: Partial<SessionOptions>, env?: Record<string, string>) =>
      acpSession({ ...antigravityAcpProfile, args: [agentPath], sessionStartTimeoutMs: 15_000 })(
        installation,
        { cwd: dir, ...(env === undefined ? {} : { env }), ...extra },
      );

    // Live configure: RPC reply has old thought_level menu (low/medium); confirmed update brings (low/xhigh).
    const live = await start();
    try {
      expect(await live.configure?.({ model: "m2", effort: "xhigh" })).toMatchObject({ kind: "accepted" });
      expect([live.model().value, live.effort().value]).toEqual(["m2", "xhigh"]);
      // Inverse: RPC reply still carries stale thought_level; confirmed update omits it for m3.
      expect(await live.configure?.({ model: "m3", effort: "low" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect([live.model().value, live.effort().value]).toEqual(["m2", "xhigh"]);
    } finally {
      await live.dispose();
    }

    // Open-time startSession: RPC reply omits thought_level; confirmed update delivers (low/xhigh).
    const opened = await start({ model: "m2", effort: "xhigh" }, { STALE_KIND: "omit" });
    try {
      expect([opened.model().value, opened.effort().value]).toEqual(["m2", "xhigh"]);
    } finally {
      await opened.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
