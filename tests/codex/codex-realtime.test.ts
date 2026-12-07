import { expect, onTestFinished, test } from "vitest";
import {
  experimentalCodexListRealtimeVoices,
  experimentalCodexReadVoiceSettings,
  experimentalCodexRealtime,
  experimentalCodexWriteVoiceSettings,
  type CodexRealtimeEvent,
} from "../../packages/oar/src/runtimes/codex/index.js";
import { scriptedRuntime } from "../../packages/oar/src/testing/index.js";
import { createFakeCodexRealtime, openFakeRealtimeSession } from "../fixtures/fake-codex-realtime.js";

test("experimentalCodexRealtime returns null for non-Codex sessions", async () => {
  const runtime = scriptedRuntime({ id: "fake", turn: () => {} });
  const installed = await runtime.installation?.();
  expect(installed?.kind).toBe("available");
  if (installed?.kind !== "available") { return; }
  const session = await runtime.session(installed, { cwd: process.cwd() });
  onTestFinished(async () => { await session.dispose(); });
  expect(experimentalCodexRealtime(session)).toBeNull();
});

test("startWebrtc defaults to v3, returns SDP answer, supports append/stop, and preserves raw frames", async () => {
  const { session, realtime } = await openFakeRealtimeSession(await createFakeCodexRealtime());
  const closed = Promise.withResolvers<void>();
  realtime.onEvent((event) => { if (event.kind === "closed") { closed.resolve(); } });
  const started = await realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" });
  expect({ started, active: realtime.active() }).toEqual({
    started: { realtimeSessionId: "rt-1", version: "v3", sdp: "v=0\r\nanswer-for:v=0\r\noffer\r\n\r\n" },
    active: true,
  });
  await Promise.all([realtime.appendText("hello context", "developer"), realtime.appendSpeech("read this aloud")]);
  await realtime.stop();
  await closed.promise;
  expect(realtime.active()).toBe(false);
  expect(session.records().flatMap((record) => record.kind === "frame" ? [record.body.type] : []))
    .toEqual(expect.arrayContaining(["thread/realtime/started", "thread/realtime/sdp", "thread/realtime/closed"]));
});

test("onEvent delivers redacted realtime events and isolates throwing listeners", async () => {
  const { realtime } = await openFakeRealtimeSession(await createFakeCodexRealtime(), { OPENAI_API_KEY: "sk-realtime-secret-99999" });
  const seen: CodexRealtimeEvent[] = [];
  const allArrived = Promise.withResolvers<void>();
  realtime.onEvent(() => { throw new Error("boom"); });
  const unsubscribe = realtime.onEvent((event) => { seen.push(event); if (event.kind === "other") { allArrived.resolve(); } });
  await realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" });
  await allArrived.promise;
  unsubscribe();
  expect(seen.map((event) => event.kind)).toEqual(expect.arrayContaining(["started", "sdp", "transcript_delta", "transcript_done", "item_started", "item_transcript_delta", "item_completed", "other"]));
  expect(JSON.stringify(seen)).not.toContain("sk-realtime-secret-99999");
});

test("startWebrtc handles early notifications, reversed sdp/started, and ignores stale requested close", async () => {
  const fake = await createFakeCodexRealtime();
  const early = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "early_notifications" });
  const earlyRes = await early.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" });
  const reversed = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "sdp_before_started" });
  const revRes = await reversed.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" });
  const afterClose = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "late_close_then_start" });
  const afterCloseRes = await afterClose.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" });
  expect([earlyRes.realtimeSessionId, revRes.realtimeSessionId, afterCloseRes.realtimeSessionId]).toEqual(["rt-early", "rt-rev", "rt-after-close"]);
});

test("startWebrtc validates inputs and redacts realtime error notifications", async () => {
  const secret = "sk-realtime-err-secret-777";
  const { realtime } = await openFakeRealtimeSession(await createFakeCodexRealtime(), { FAKE_REALTIME_MODE: "start_error", OPENAI_API_KEY: secret });
  await expect(realtime.startWebrtc({ sdp: "  " })).rejects.toThrow("non-empty SDP");
  await expect(realtime.startWebrtc({ sdp: "v=0", timeoutMs: 0 })).rejects.toThrow(RangeError);
  await expect(realtime.startWebrtc({ sdp: "v=0", timeoutMs: 2_147_483_648 })).rejects.toThrow(RangeError);
  await expect(realtime.startWebrtc({ sdp: "v=0", timeoutMs: Number.MAX_SAFE_INTEGER })).rejects.toThrow(RangeError);
  const message = await realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" }).then(() => "", (error: unknown) => error instanceof Error ? error.message : "");
  expect(message).toContain("upstream rejected");
  expect(message).not.toContain(secret);
  expect(realtime.active()).toBe(false);
});

test("startWebrtc rejects on premature close and app-server exit", async () => {
  const fake = await createFakeCodexRealtime();
  const dropped = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "close_before_sdp" });
  await expect(dropped.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" })).rejects.toThrow("transport_closed");
  const exited = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "exit_mid_start" });
  await expect(exited.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" })).rejects.toThrow("exited");
  await expect(exited.realtime.stop()).rejects.toThrow("no longer running");
});

test("startWebrtc rejects concurrent handshakes, timeouts, aborts, hung RPCs, and active duplicates", async () => {
  const fake = await createFakeCodexRealtime();
  const { realtime } = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "hang_rpc" });
  const first = realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n", timeoutMs: 80 });
  await expect(realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" })).rejects.toThrow("already in progress");
  await expect(first).rejects.toThrow("Timed out");
  const controller = new AbortController();
  const aborted = realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n", signal: controller.signal });
  controller.abort();
  await expect(aborted).rejects.toThrow("aborted");
});

test("startWebrtc rejects already-active calls, pre-aborted signals, empty SDP answers, stop mid-handshake, and dispose", async () => {
  const fake = await createFakeCodexRealtime();
  const active = await openFakeRealtimeSession(fake);
  await active.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" });
  await expect(active.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" })).rejects.toThrow("already active");
  await active.session.dispose();
  expect(active.realtime.active()).toBe(false);
  const preAborted = AbortSignal.abort();
  const empty = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "empty_sdp" });
  await expect(empty.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n", signal: preAborted })).rejects.toThrow("aborted");
  await expect(empty.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" })).rejects.toThrow("empty SDP");
});

test("session.dispose settles a pending startWebrtc with session disposed and stop cancels mid-handshake", async () => {
  const fake = await createFakeCodexRealtime();
  const pendingDispose = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "hang_rpc" });
  const waitDispose = expect(pendingDispose.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" })).rejects.toThrow("session disposed");
  await pendingDispose.session.dispose();
  await waitDispose;
  const pendingStop = await openFakeRealtimeSession(fake, { FAKE_REALTIME_MODE: "hang" });
  const waitStop = expect(pendingStop.realtime.startWebrtc({ sdp: "v=0\r\noffer\r\n" })).rejects.toThrow("stopped before SDP answer");
  await pendingStop.realtime.stop();
  await waitStop;
});

test("voice settings read and write handle ok, auth modes, unsupported, and validation", async () => {
  const fake = await createFakeCodexRealtime();
  expect(await experimentalCodexReadVoiceSettings(fake.installation, { env: { CODEX_HOME: fake.dir } })).toEqual({
    kind: "ok", selected: "glimmer", voices: [{ voice: "glimmer", name: "Sol" }, { voice: "cove", name: "Cove" }],
  });
  expect(await experimentalCodexWriteVoiceSettings(fake.installation, { voice: "cove", env: { CODEX_HOME: fake.dir } })).toEqual({ kind: "ok" });
  await expect(experimentalCodexWriteVoiceSettings(fake.installation, { voice: "  " })).rejects.toThrow("must not be empty");
  expect(await experimentalCodexReadVoiceSettings(fake.installation, { env: { CODEX_HOME: fake.dir, FAKE_REALTIME_MODE: "api_key_auth" } })).toEqual({ kind: "unsupported", reason: "unsupported_auth_mode" });
  expect(await experimentalCodexReadVoiceSettings(fake.installation, { env: { CODEX_HOME: fake.dir, FAKE_REALTIME_MODE: "signed_out" } })).toEqual({ kind: "reauth_required", reason: "not_authenticated" });
  expect(await experimentalCodexWriteVoiceSettings(fake.installation, { voice: "cove", env: { CODEX_HOME: fake.dir, FAKE_REALTIME_MODE: "endpoint_unavailable" } })).toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
});

function stringifyErrorChain(error: unknown): string {
  const parts: string[] = [];
  let cur: unknown = error;
  while (cur instanceof Error) { parts.push(cur.message, cur.stack ?? ""); cur = cur.cause; }
  return parts.join("\n");
}

test("voice settings and voice list errors redact env secrets across the full cause chain", async () => {
  const fake = await createFakeCodexRealtime();
  const secret = "sk-voice-secret-4242";
  const env = { CODEX_HOME: fake.dir, FAKE_REALTIME_MODE: "secret_error", OPENAI_API_KEY: secret };
  const readChain = await experimentalCodexReadVoiceSettings(fake.installation, { env }).then(() => "", stringifyErrorChain);
  expect(readChain).toContain("Failed to read");
  expect(readChain).not.toContain(secret);
  const listChain = await experimentalCodexListRealtimeVoices(fake.installation, { env }).then(() => "", stringifyErrorChain);
  expect(listChain).toContain("Failed to list");
  expect(listChain).not.toContain(secret);
});

test("realtime voice listing handles ok, endpoint_unavailable, and unsupported_installation", async () => {
  const fake = await createFakeCodexRealtime();
  expect(await experimentalCodexListRealtimeVoices(fake.installation, { env: { CODEX_HOME: fake.dir } })).toEqual({
    kind: "ok",
    voices: { v1: ["cove", "sol"], v2: ["marin", "alloy"], v3: ["cove", "sol", "marin"], defaultV1: "cove", defaultV2: "marin" },
  });
  expect(await experimentalCodexListRealtimeVoices(fake.installation, { env: { CODEX_HOME: fake.dir, FAKE_REALTIME_MODE: "endpoint_unavailable" } })).toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
  expect(await experimentalCodexListRealtimeVoices({ kind: "available", via: "bundled" })).toEqual({ kind: "unsupported", reason: "unsupported_installation" });
});
