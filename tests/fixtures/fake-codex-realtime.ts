import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { codexRuntime, experimentalCodexRealtime, type CodexRealtimeSession } from "../../packages/oar/src/runtimes/codex/index.js";

const FAKE_CODEX_REALTIME = `
import { createInterface } from "node:readline";

const mode = process.env.FAKE_REALTIME_MODE ?? "ok";
const secret = process.env.OPENAI_API_KEY ?? "";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let startCount = 0;

rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req?.id === undefined) return;
  switch (req.method) {
    case "initialize":
      send({ id: req.id, result: { userAgent: "codex/0.174.0" } });
      return;
    case "account/read":
      if (mode === "api_key_auth") {
        send({ id: req.id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } });
      } else if (mode === "signed_out") {
        send({ id: req.id, result: { account: null, requiresOpenaiAuth: true } });
      } else {
        send({ id: req.id, result: { account: { type: "chatgpt", email: "probe@example.invalid", planType: "pro" }, requiresOpenaiAuth: true } });
      }
      return;
    case "account/voiceSettings/read":
      if (Object.prototype.hasOwnProperty.call(req, "params")) {
        send({ id: req.id, error: { code: -32602, message: "invalid type: map, expected unit" } });
        return;
      }
      if (mode === "signed_out") {
        send({ id: req.id, error: { code: -32600, message: "ChatGPT authentication required for voice settings" } });
        return;
      }
      if (mode === "endpoint_unavailable") {
        send({ id: req.id, error: { code: -32601, message: "method not found" } });
        return;
      }
      if (mode === "secret_error") {
        send({ id: req.id, error: { code: -32000, message: "backend failed with " + secret } });
        return;
      }
      send({ id: req.id, result: { selected: "glimmer", voices: [{ voice: "glimmer", name: "Sol" }, { voice: "cove", name: "Cove" }] } });
      return;
    case "account/voiceSettings/write":
      if (mode === "signed_out") {
        send({ id: req.id, error: { code: -32600, message: "ChatGPT authentication required for voice settings" } });
        return;
      }
      if (mode === "endpoint_unavailable") {
        send({ id: req.id, error: { code: -32601, message: "unknown variant \`account/voiceSettings/write\`" } });
        return;
      }
      send({ id: req.id, result: {} });
      return;
    case "thread/realtime/listVoices":
      if (mode === "endpoint_unavailable") {
        send({ id: req.id, error: { code: -32601, message: "unknown variant \`thread/realtime/listVoices\`" } });
        return;
      }
      if (mode === "secret_error") {
        send({ id: req.id, error: { code: -32000, message: "voices failed " + secret } });
        return;
      }
      send({ id: req.id, result: { voices: { v1: ["cove", "sol"], v2: ["marin", "alloy"], v3: ["cove", "sol", "marin"], defaultV1: "cove", defaultV2: "marin" } } });
      return;
    case "thread/loaded/list":
      send({ id: req.id, result: { data: [{ id: "thread-rt-1", turns: [] }], nextCursor: null, backwardsCursor: null } });
      send({ method: "future/notice", params: { threadId: "thread-rt-1", secret } });
      return;
    case "thread/read":
      send({ id: req.id, result: { thread: { id: req.params?.threadId, turns: [] } } });
      return;
    case "oar/test/nativeError":
      send({ id: req.id, error: { code: -32_000, message: "native refusal " + secret } });
      return;
    case "oar/test/echoParams":
      send({ id: req.id, result: { echoed: req.params ?? null } });
      return;
    case "thread/start":
      send({ id: req.id, result: { thread: { id: "thread-rt-1" }, model: "gpt-5.4" } });
      return;
    case "thread/realtime/start": {
      startCount += 1;
      const version = req.params?.version ?? "v1";
      const sdp = req.params?.transport?.sdp ?? "";
      if (mode === "early_notifications") {
        send({ method: "thread/realtime/started", params: { threadId: "thread-rt-1", realtimeSessionId: "rt-early", version } });
        send({ method: "thread/realtime/sdp", params: { threadId: "thread-rt-1", sdp: "v=0\\r\\nanswer-early\\r\\n" } });
        send({ id: req.id, result: {} });
        return;
      }
      if (mode === "late_close_then_start") {
        send({ id: req.id, result: {} });
        send({ method: "thread/realtime/closed", params: { threadId: "thread-rt-1", reason: "requested" } });
        send({ method: "thread/realtime/started", params: { threadId: "thread-rt-1", realtimeSessionId: "rt-after-close", version } });
        send({ method: "thread/realtime/sdp", params: { threadId: "thread-rt-1", sdp: "v=0\\r\\nanswer-after-close\\r\\n" } });
        return;
      }
      if (mode === "start_error") {
        send({ id: req.id, result: {} });
        send({ method: "thread/realtime/error", params: { threadId: "thread-rt-1", message: "upstream rejected " + secret } });
        return;
      }
      if (mode === "close_before_sdp") {
        send({ id: req.id, result: {} });
        send({ method: "thread/realtime/started", params: { threadId: "thread-rt-1", realtimeSessionId: "rt-drop", version } });
        send({ method: "thread/realtime/closed", params: { threadId: "thread-rt-1", reason: "transport_closed" } });
        return;
      }
      if (mode === "hang") {
        send({ id: req.id, result: {} });
        return;
      }
      if (mode === "hang_rpc") {
        return;
      }
      if (mode === "empty_sdp") {
        send({ id: req.id, result: {} });
        send({ method: "thread/realtime/started", params: { threadId: "thread-rt-1", realtimeSessionId: "rt-empty", version } });
        send({ method: "thread/realtime/sdp", params: { threadId: "thread-rt-1", sdp: "" } });
        return;
      }
      if (mode === "sdp_before_started") {
        send({ id: req.id, result: {} });
        send({ method: "thread/realtime/sdp", params: { threadId: "thread-rt-1", sdp: "v=0\\r\\nanswer-reversed\\r\\n" } });
        send({ method: "thread/realtime/started", params: { threadId: "thread-rt-1", realtimeSessionId: "rt-rev", version } });
        return;
      }
      if (mode === "exit_mid_start") {
        send({ id: req.id, result: {} });
        setTimeout(() => process.exit(1), 20);
        return;
      }
      send({ id: req.id, result: {} });
      send({ method: "thread/realtime/started", params: { threadId: "thread-rt-1", realtimeSessionId: "rt-" + String(startCount), version } });
      send({ method: "thread/realtime/sdp", params: { threadId: "thread-rt-1", sdp: "v=0\\r\\nanswer-for:" + sdp.slice(0, 12) + "\\r\\n" } });
      send({ method: "thread/realtime/transcript/delta", params: { threadId: "thread-rt-1", role: "assistant", delta: "hi " + secret } });
      send({ method: "thread/realtime/transcript/done", params: { threadId: "thread-rt-1", role: "assistant", text: "hi done" } });
      send({ method: "thread/realtime/item/started", params: { threadId: "thread-rt-1", item: { id: "it-1" } } });
      send({ method: "thread/realtime/item/transcript/delta", params: { threadId: "thread-rt-1", itemId: "it-1", delta: "chunk" } });
      send({ method: "thread/realtime/item/completed", params: { threadId: "thread-rt-1", item: { id: "it-1" } } });
      send({ method: "thread/realtime/futureNotice", params: { threadId: "thread-rt-1", extra: 42 } });
      return;
    }
    case "thread/realtime/appendText":
    case "thread/realtime/appendSpeech":
      send({ id: req.id, result: {} });
      return;
    case "thread/realtime/stop":
      send({ id: req.id, result: {} });
      send({ method: "thread/realtime/closed", params: { threadId: "thread-rt-1", reason: "requested" } });
      return;
    default:
      send({ id: req.id, result: {} });
  }
});
rl.on("close", () => process.exit(0));
`;

export interface FakeCodexRealtime {
  readonly command: string;
  readonly dir: string;
  readonly installation: AvailableInstallation;
}

export async function createFakeCodexRealtime(): Promise<FakeCodexRealtime> {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-codex-rt-"));
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const script = path.join(dir, "fake-codex.mjs");
  await writeFile(script, process.platform === "win32" ? FAKE_CODEX_REALTIME : `#!${process.execPath}\n${FAKE_CODEX_REALTIME}`);
  const command = process.platform === "win32" ? path.join(dir, "fake-codex.cmd") : script;
  await (process.platform === "win32" ? writeFile(command, `@"${process.execPath}" "${script}" %*\r\n`) : chmod(script, 0o755));
  return { command, dir, installation: { kind: "available", via: "executable", command, version: "0.174.0" } };
}

export async function openFakeRealtimeSession(
  fake: FakeCodexRealtime,
  env: Record<string, string> = {},
): Promise<{ readonly session: Session; readonly realtime: CodexRealtimeSession }> {
  const session = await codexRuntime.session(fake.installation, { cwd: fake.dir, env: { CODEX_HOME: fake.dir, ...env } });
  onTestFinished(async () => { await session.dispose(); });
  const realtime = experimentalCodexRealtime(session);
  if (realtime === null) { throw new Error("expected Codex realtime handle"); }
  return { session, realtime };
}
