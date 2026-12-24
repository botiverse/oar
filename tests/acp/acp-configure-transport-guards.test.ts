/* oxlint-disable eslint/max-statements -- Transport timeout, dispose, and rollback guards share one fixture. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { antigravityAcpProfile } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { grokAcpProfile } from "../../packages/oar/src/runtimes/grok/session.js";
import { kimiAcpProfile } from "../../packages/oar/src/runtimes/kimi/session.js";
import { acpSession, type AcpSessionProfile } from "../../packages/oar/src/shared/acp/session.js";
import type { JsonRecord } from "../../packages/oar/src/shared/json.js";

const installation = { kind: "available", via: "executable", command: process.execPath } as const;

const adapters: readonly { readonly name: string; readonly profile: AcpSessionProfile; readonly effortId: string }[] = [
  { name: "Grok", profile: grokAcpProfile, effortId: "reasoning_effort" },
  { name: "Kimi", profile: kimiAcpProfile, effortId: "thinking" },
];

async function writeTransportAgent(dir: string, effortId: string): Promise<string> {
  const agentPath = path.join(dir, `configure-transport-${effortId}.mjs`);
  const options = (model: string, effort: string) => [
    { id: "model", category: "model", type: "select", currentValue: model, options: [{ value: "m1" }, { value: "m2" }] },
    { id: effortId, category: "thought_level", type: "select", currentValue: effort, options: [{ value: "low" }, { value: "medium" }] },
  ];
  await writeFile(agentPath, [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    `const initial = ${JSON.stringify(options("m1", "low"))};`,
    `const switched = ${JSON.stringify(options("m2", "low"))};`,
    'const mode = process.env.TEST_MODE;',
    'const logPath = process.env.TEST_LOG_PATH;',
    'const readyPath = process.env.TEST_READY_PATH;',
    String.raw`const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");`,
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  if (!line.trim()) { return; }',
    '  const { id, method, params } = JSON.parse(line);',
    String.raw`  appendFileSync(logPath, method + "\n");`,
    '  if (method === "initialize") { send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } }); return; }',
    '  if (method === "session/new") { send({ jsonrpc: "2.0", id, result: { sessionId: "sess-1", configOptions: initial } }); return; }',
    '  if (method === "session/set_model") {',
    '    const configOptions = params.modelId === "m2" ? switched : initial;',
    '    send({ jsonrpc: "2.0", id, result: { configOptions } }); return;',
    '  }',
    '  if (method === "session/set_config_option") {',
    '    if (mode === "effort-timeout") { return; }',
    '    if (mode === "effort-wait-dispose") {',
    '      send({ jsonrpc: "2.0", id, result: { configOptions: switched } });',
    '      writeFileSync(readyPath, "waiting");',
    '    }',
    '  }',
    '});',
  ].join("\n"));
  return agentPath;
}

async function loggedMethods(logPath: string): Promise<string[]> {
  const text = await readFile(logPath, "utf8");
  return text.trim().split("\n");
}

test.each([...adapters, { name: "Antigravity", profile: antigravityAcpProfile, effortId: "thought_level" }])(
  "$name ACP sends no setter when disposed between admission and the transport write",
  async ({ profile, effortId }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "oar-acp-configure-dispose-"));
    try {
      const agentPath = await writeTransportAgent(dir, effortId);
      const log = path.join(dir, "methods.log");
      const session = await acpSession({ ...profile, args: [agentPath] })(installation, { cwd: dir, env: { TEST_LOG_PATH: log } });
      try {
        const pending = session.configure?.({ model: "m2", effort: "medium" });
        // Let admission settle. The transport still has to await process.spawned.
        await Promise.resolve();
        await session.dispose();
        expect(await pending).toMatchObject({ kind: "rejected", code: "disposed" });
        const methods = await loggedMethods(log);
        expect(methods).toContain("session/new");
        expect(methods).not.toContain("session/set_model");
        expect(methods).not.toContain("session/set_config_option");
      } finally {
        await session.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each(adapters)("$name ACP skips rollback when effort configure times out or session disposes", async ({ profile, effortId }) => {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-acp-configure-guards-"));
  try {
    const agentPath = await writeTransportAgent(dir, effortId);
    const timeoutLog = path.join(dir, "timeout.log");
    const timedOut = await acpSession({ ...profile, args: [agentPath], sessionStartTimeoutMs: 15_000, requestTimeoutMs: 400 })(
      installation,
      { cwd: dir, env: { TEST_MODE: "effort-timeout", TEST_LOG_PATH: timeoutLog } },
    );
    try {
      const result = await timedOut.configure?.({ model: "m2", effort: "medium" });
      expect(result).toMatchObject({ kind: "rejected", code: "error" });
      expect(result?.response.body.kind === "rejected" ? result.response.body.reason : "").toContain("session/set_config_option");
      const methods = await loggedMethods(timeoutLog);
      expect(methods.filter(method => method === "session/set_model")).toHaveLength(1);
    } finally {
      await timedOut.dispose();
    }

    const disposeLog = path.join(dir, "dispose.log");
    const readyPath = path.join(dir, "ready");
    const disposed = await acpSession({ ...profile, args: [agentPath], sessionStartTimeoutMs: 15_000, requestTimeoutMs: 2000 })(
      installation,
      { cwd: dir, env: { TEST_MODE: "effort-wait-dispose", TEST_LOG_PATH: disposeLog, TEST_READY_PATH: readyPath } },
    );
    const pending = disposed.configure?.({ model: "m2", effort: "medium" });
    await expect.poll(async () => readFile(readyPath, "utf8").then(() => true, () => false)).toBe(true);
    await disposed.dispose();
    expect(await pending).toMatchObject({ kind: "rejected", code: "disposed" });
    const methods = await loggedMethods(disposeLog);
    expect(methods.filter(method => method === "session/set_model")).toHaveLength(1);
    expect(methods.filter(method => method === "session/set_config_option")).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(adapters)("$name ACP rethrows ACP connection closed during rollback and delegates confirmation timeout", async ({ profile, effortId }) => {
  assert.ok(profile.liveConfigure !== undefined);
  const opening: JsonRecord = {
    configOptions: [
      { id: "model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1" }, { value: "m2" }] },
      { id: effortId, category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low" }, { value: "medium" }] },
    ],
  };
  let current = opening;
  let setModelCalls = 0;
  const waitSignals: (AbortSignal | undefined)[] = [];
  await expect(profile.liveConfigure({
    configuration: { model: "m2", effort: "bogus" },
    sessionId: "sess-1",
    initialized: {},
    response: opening,
    currentConfig: () => current,
    request: async (method) => {
      if (method === "session/set_model") {
        setModelCalls += 1;
        if (setModelCalls === 2) { throw new Error("ACP connection closed"); }
        return {};
      }
      throw new Error(`unexpected ${method}`);
    },
    confirmOption: async (_configId, value, run) => run(async (signal) => {
      waitSignals.push(signal);
      current = {
        configOptions: [
          { id: "model", category: "model", type: "select", currentValue: value, options: [{ value: "m1" }, { value: "m2" }] },
          { id: effortId, category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low" }, { value: "medium" }] },
        ],
      };
      return current;
    }),
  })).rejects.toThrow("ACP connection closed");
  expect(waitSignals).toEqual([undefined]);
});
