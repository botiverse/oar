/** Compare the Codex picker, native thread settings and one local Responses request per fresh session. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock } from "@copilotkit/aimock";
import { codexRuntime, promptAndWait } from "../../packages/oar/src/index.js";
import { startAppServerClient } from "../../packages/oar/src/runtimes/codex/app-server-client.js";
import { codexVersion } from "../../packages/oar/src/runtimes/codex/refusal.js";
import { asRecord, asRecordList, parseJson } from "../../packages/oar/src/shared/json.js";
import { startRawCapture, type RawCapture } from "../../sea-trial/harness/raw-capture.js";

const command = process.env.OAR_CODEX_BIN;
assert.ok(command !== undefined && path.isAbsolute(command), "set OAR_CODEX_BIN to the absolute path of the Codex executable");
const installation = { kind: "available", via: "executable", command } as const;

async function isolated(root: string): Promise<{ cwd: string; env: Record<string, string | null> }> {
  const home = await mkdtemp(path.join(root, "home-"));
  const cwd = await mkdtemp(path.join(root, "work-"));
  const env = Object.fromEntries(Object.keys(process.env).map(key => [key, null]));
  return { cwd, env: { ...env, HOME: home, USERPROFILE: home, CODEX_HOME: home,
    PATH: process.env.PATH ?? "", CODEX_API_KEY: "synthetic-effort-probe" } };
}

async function picker(root: string, launchArgs: readonly string[]): Promise<Map<string, string[]>> {
  const { cwd, env } = await isolated(root);
  const client = startAppServerClient(installation.command, env, {}, cwd, { launchArgs });
  const timer = setTimeout(() => { client.kill(); }, 15_000);
  const models = new Map<string, string[]>();
  try {
    const initialized = await client.request("initialize", { clientInfo: { name: "oar", version: "0.0.0" }, capabilities: { experimentalApi: true } });
    client.notify("initialized", {});
    const version = codexVersion(initialized);
    assert.equal(version, "0.177.4");
    const reply = await client.request("config/read", { cwd, includeLayers: false });
    const config = asRecord(reply.config);
    assert.equal(config?.model_provider, "host");
    assert.equal(config.model_reasoning_effort, null);
    let cursor: unknown = null;
    do {
      // oxlint-disable-next-line no-await-in-loop -- Each page supplies the next cursor.
      const page = await client.request("model/list", cursor === null ? {} : { cursor });
      for (const entry of asRecordList(page.data).filter(row => row.hidden !== true)) {
        assert.ok(typeof entry.model === "string" && !models.has(entry.model));
        const levels = asRecordList(entry.supportedReasoningEfforts).map(level => {
          assert.ok(typeof level.reasoningEffort === "string");
          return level.reasoningEffort;
        });
        models.set(entry.model, levels);
      }
      cursor = page.nextCursor;
    } while (typeof cursor === "string" && cursor.length > 0);
    console.log(JSON.stringify({ version, platform: process.platform, catalog: Object.fromEntries(models) }));
  } finally { clearTimeout(timer); client.kill(); await client.exited; }
  const listing = await codexRuntime.listModels(installation, await isolated(root));
  assert.equal(listing.kind, "ok");
  assert.deepEqual(listing.models.map(model => [model.id, model.effortLevels]), [...models]);
  return models;
}

interface Fixture {
  readonly root: string;
  readonly launchArgs: readonly string[];
  readonly capture: RawCapture;
}

async function measure({ root, launchArgs, capture }: Fixture, model: string, effort: string): Promise<void> {
  const before = capture.requests.length;
  const session = await codexRuntime.session(installation, { ...await isolated(root), launchArgs, model, effort });
  try {
    const frame = session.records().find(record => record.kind === "frame" && record.body.type === "thread/start");
    assert.ok(frame?.kind === "frame");
    const native = asRecord(frame.body.native);
    assert.equal(native?.model, model);
    const opened = session.effort().value;
    assert.equal(opened, native.reasoningEffort);
    const turn = await promptAndWait(session, "hello", { timeoutMs: 30_000 });
    assert.equal(turn.kind, "ended");
    assert.equal(turn.outcome.kind, "completed");
    const after = session.effort().value;
    const requests = capture.requests.slice(before);
    assert.deepEqual(requests.map(request => request.path), ["/v1/responses"]);
    const body = asRecord(requests[0]?.body);
    assert.equal(body?.model, model);
    const metadata = asRecord(body.client_metadata)?.["x-codex-turn-metadata"];
    assert.ok(typeof metadata === "string");
    const metadataEffort = asRecord(parseJson(metadata))?.reasoning_effort;
    const requestEffort = asRecord(body.reasoning)?.effort;
    assert.ok(typeof requestEffort === "string" && typeof metadataEffort === "string");
    console.log(JSON.stringify({ model, effort, native: native.reasoningEffort, opened, after, metadataEffort, requestEffort }));
  } finally { await session.dispose(); }
}

async function run(root: string, capture: RawCapture): Promise<void> {
  const launchArgs = [
    "-c", 'model_provider="host"',
    "-c", 'model_providers.host.name="Host"',
    "-c", `model_providers.host.base_url="${capture.url}/v1"`,
    "-c", 'model_providers.host.wire_api="responses"',
    "-c", 'model_providers.host.env_key="CODEX_API_KEY"',
  ];
  const models = await picker(root, launchArgs);
  assert.equal(models.get("gpt-6.3-astra")?.includes("persistent"), true);
  assert.equal(models.get("gpt-6.3-astra")?.includes("ultra"), true);
  assert.equal(models.get("gpt-5.5")?.includes("high"), true);
  assert.equal(capture.requests.length, 0);
  const cases = [...models].flatMap(([model, levels]) => levels.map(effort => ({ model, effort })));
  for (const effort of ["ultra", "oar-no-such-effort"]) {
    assert.equal(models.get("gpt-5.5")?.includes(effort), false);
    cases.push({ model: "gpt-5.5", effort });
  }
  for (const model of ["gpt-5.1", "oar-test-unknown-343"]) {
    assert.equal(models.has(model), false);
    cases.push({ model, effort: "high" }, { model, effort: "ultra" });
  }
  for (const { model, effort } of cases) {
    // oxlint-disable-next-line no-await-in-loop -- Attribute each captured request to exactly one session.
    await measure({ root, launchArgs, capture }, model, effort);
  }
  assert.equal(capture.requests.length, cases.length);
}

const root = await mkdtemp(path.join(tmpdir(), "oar-codex-effort-"));
const mock = new LLMock({ port: 0 });
mock.onMessage(/hello/u, { content: "ok" });
try {
  await mock.start();
  const capture = await startRawCapture(mock.url);
  try { await run(root, capture); } finally { await capture.stop(); }
} finally {
  await mock.stop();
  await rm(root, { recursive: true, force: true });
}
