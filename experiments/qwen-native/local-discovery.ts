/** Count every request to an isolated local provider, including metadata reads before the first prompt. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock } from "@copilotkit/aimock";
import { createQwenProviderAuth, promptAndWait, qwenRuntime } from "../../packages/oar/src/index.js";

const scope = process.argv[2] ?? "user";
assert.ok(scope === "user" || scope === "workspace");
const installation = await qwenRuntime.installation();
assert.ok(installation.kind === "available" && installation.via === "executable");
const home = await mkdtemp(path.join(tmpdir(), "oar-qwen-discovery-"));
const cwd = path.join(home, "project");
const env: Record<string, string | null> = Object.fromEntries(Object.keys(process.env).map(name => [name, null]));
Object.assign(env, {
  HOME: home, USERPROFILE: home, PATH: process.env.PATH, QWEN_HOME: path.join(home, ".qwen"),
  QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(home, "system.json"), QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(home, "defaults.json"),
  QWEN_CODE_TELEMETRY_ENABLED: "false", NO_PROXY: "*",
});
const mock = new LLMock({ port: 0 });
const calls: { method: string; path: string; authorization: boolean }[] = [];
const server = createServer((incoming, response) => {
  const route = incoming.url ?? "";
  const known = ["/v1/models", "/props", "/v1/chat/completions"].includes(route);
  calls.push({ method: incoming.method ?? "", path: known ? route : "other", authorization: incoming.headers.authorization !== undefined });
  if (incoming.method !== "POST" || route !== "/v1/chat/completions") {
    incoming.resume();
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Synthetic refusal" } }));
    return;
  }
  const proxy = request(new URL(route, mock.url), { method: "POST", headers: { "content-type": "application/json" } }, reply => {
    response.writeHead(reply.statusCode ?? 502, reply.headers);
    reply.pipe(response);
  });
  proxy.on("error", () => { response.destroy(); });
  incoming.pipe(proxy);
});
try {
  await mkdir(cwd);
  await mkdir(path.join(home, ".qwen"));
  mock.onMessage(/discovery marker/u, { content: "ok" });
  await mock.start();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${String(address.port)}/v1`;
  const auth = await createQwenProviderAuth(installation, { cwd, env });
  const params = { providerId: "custom-openai-compatible", baseUrl, protocol: "openai", wireApi: "chat-completions",
    modelIds: ["fixture-model"], scope } as const;
  const phases: Record<string, typeof calls> = {};
  const record = (name: string): void => { phases[name] = calls.splice(0); };
  const connected = await auth.connect({ ...params, apiKey: "synthetic" });
  assert.equal(connected.success, true);
  record("connect");
  const providers = await auth.listProviders();
  assert.ok(providers.some(provider => provider.id === params.providerId && provider.existingConfig?.hasApiKey === true));
  record("listProviders");
  const reconnected = await auth.connect(params);
  assert.equal(reconnected.success, true);
  record("reconnect");
  assert.equal(qwenRuntime.authStatus.localOnly, true);
  await qwenRuntime.authStatus(installation, { env });
  record("authStatus");
  const models = await qwenRuntime.listModels(installation, { cwd, env });
  assert.ok(models.kind === "ok" && models.models.some(model => model.id === "fixture-model"));
  record("listModels");
  const session = await qwenRuntime.session(installation, { cwd, env, nativeMemoryDefault: "off" });
  record("open");
  try {
    const turn = await promptAndWait(session, "discovery marker", { timeoutMs: 30_000 });
    assert.ok(turn.kind === "ended" && turn.outcome.kind === "completed" && turn.text.trim() === "ok");
    record("firstTurn");
  } finally { await session.dispose(); }
  record("dispose");
  console.log(JSON.stringify({ version: installation.version, scope, phases }));
} finally {
  server.close();
  server.closeAllConnections();
  await mock.stop();
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
