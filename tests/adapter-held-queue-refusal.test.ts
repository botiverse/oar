/* oxlint-disable eslint/max-statements, import/max-dependencies -- Cross-runtime regression suite verifying drained held-input refusal across Codex ephemeral, Factory, and Kimi KAP. */
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { conversationOf } from "../packages/oar/src/observe/conversation.js";
import { viewOf } from "../packages/oar/src/observe/session-view.js";
import { awaitIdle, awaitTurnEnd } from "../packages/oar/src/observe/turns.js";
import { codexRuntime } from "../packages/oar/src/runtimes/codex/index.js";
import { createFactorySession } from "../packages/oar/src/runtimes/factory/session.js";
import { recordHeldRefusal } from "../packages/oar/src/shared/held-input.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { createKapTestFixture, randomUUID, waitUntil } from "./fixtures/kimi-kap-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) { cleanups.pop()?.(); } });

function writeScript(prefix: string, name: string, source: string): { readonly dir: string; readonly bin: string } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const script = path.join(dir, name);
  writeFileSync(script, process.platform === "win32" ? source : `#!${process.execPath}\n${source}`, "utf8");
  const bin = process.platform === "win32" ? path.join(dir, `${path.basename(name, path.extname(name))}.cmd`) : script;
  if (process.platform === "win32") { writeFileSync(bin, `@"${process.execPath}" "${script}" %*\r\n`, "utf8"); }
  else { chmodSync(script, 0o755); }
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return { dir, bin };
}

const FAKE_CODEX = `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
const send = (obj) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") { send({ id: msg.id, result: { userAgent: "codex/0.174.0 (linux)" } }); return; }
  if (msg.method === "thread/start") { send({ id: msg.id, result: { thread: { id: "ephem-refuse", ephemeral: true, path: null }, model: "gpt-5" } }); return; }
  if (msg.method === "turn/start") {
    const text = msg.params?.input?.[0]?.text ?? "";
    if (text === "REFUSE_DRAINED") {
      send({ id: msg.id, error: { code: -32602, message: "Input exceeds limit", data: { input_error_code: "input_too_large" } } });
      return;
    }
    turn += 1;
    const tid = "turn-" + turn;
    send({ id: msg.id, result: { turn: { id: tid } } });
    send({ method: "turn/started", params: { threadId: "ephem-refuse", turn: { id: tid } } });
    setTimeout(() => { send({ method: "turn/completed", params: { threadId: "ephem-refuse", turn: { id: tid, status: "completed" } } }); }, 30);
    return;
  }
  send({ id: msg.id, result: {} });
});
`;

const FAKE_DROID = `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const env = { jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: "1.340.0" };
const send = (obj) => { process.stdout.write(JSON.stringify({ ...env, ...obj }) + "\\n"); };
const sessionId = "droid-refuse-1";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "droid.initialize_session") {
    send({ type: "response", id: msg.id, result: { sessionId, session: { messages: [] }, settings: { modelId: "m1" } } });
    return;
  }
  if (msg.method === "droid.add_user_message") {
    const text = msg.params?.text ?? "";
    const turnId = msg.params?.messageId ?? "t";
    if (text === "REFUSE_DRAINED") {
      send({ type: "response", id: msg.id, error: { code: -32602, message: "message too large" } });
      return;
    }
    send({ type: "response", id: msg.id, result: {} });
    send({ type: "notification", method: "droid.session_notification", params: { sessionId, notification: { type: "droid_working_state_changed", newState: "streaming_assistant_message" } } });
    setTimeout(() => {
      send({ type: "notification", method: "droid.session_notification", params: { sessionId, notification: { type: "agent_turn_completed", reason: "completed", turnId } } });
      send({ type: "notification", method: "droid.session_notification", params: { sessionId, notification: { type: "droid_working_state_changed", newState: "idle", backgroundWork: 0 } } });
    }, 30);
    return;
  }
  send({ type: "response", id: msg.id, result: {} });
});
`;

test("recordHeldRefusal skips non-refusals, lifecycle rejections, and unreachable kernels", async () => {
  const kernel = createSessionKernel("held-refusal-helper");
  recordHeldRefusal(kernel, "test/refused", { id: "r1" }, "i1", { kind: "accepted" });
  recordHeldRefusal(kernel, "test/refused", { id: "r2" }, "i2", { kind: "rejected", code: "disposed", reason: "disposed" });
  recordHeldRefusal(kernel, "test/refused", { id: "r3" }, "i3", { kind: "rejected", code: "runtime_exited", reason: "exited" });
  expect(kernel.records()).toEqual([]);
  recordHeldRefusal(kernel, "test/refused", { id: "r4" }, "i4", { kind: "rejected", code: "runtime_refused", failure: "input_too_large", reason: "too big" });
  expect(kernel.records()).toMatchObject([{ kind: "frame", body: { type: "test/refused", responseTo: "r4", events: [{ kind: "input_dropped", reason: "runtime_refused", requestId: "r4", inputId: "i4", failure: "input_too_large", message: "too big" }] } }]);
  await kernel.dispose(() => {});
  const before = kernel.records().length;
  recordHeldRefusal(kernel, "test/refused", { id: "r5" }, "i5", { kind: "rejected", code: "runtime_refused", reason: "after dispose" });
  expect(kernel.records().length).toBe(before);
});

test.each([true, false])("Codex ephemeral refused drained input emits input_dropped and returns status to idle (withInputId=%s)", async (withInputId) => {
  const { dir, bin } = writeScript("oar-codex-refuse-", "fake-codex.mjs", FAKE_CODEX);
  const session = await codexRuntime.session({ kind: "available", via: "executable", command: bin, version: "codex-cli 0.174.0" }, { cwd: dir, ephemeral: true });
  try {
    const q1Id = withInputId ? "00000000-0000-4000-8000-000000000401" : undefined;
    const q2Id = "00000000-0000-4000-8000-000000000402";
    const p1 = await session.prompt("FIRST");
    const q1 = await session.queue("REFUSE_DRAINED", q1Id === undefined ? undefined : { inputId: q1Id });
    const q2 = await session.queue("SECOND_OK", { inputId: q2Id });
    await awaitTurnEnd(session, p1.request.seq);
    expect(await awaitTurnEnd(session, q2.request.seq, q2Id)).toEqual({ kind: "completed" });
    await awaitIdle(session);
    const convInput = [...conversationOf(session.records()).inputs.values()].find((item) => item.input === "REFUSE_DRAINED");
    const viewInput = viewOf(session.records()).messages.find((message) => message.kind === "input" && message.input.input === "REFUSE_DRAINED");
    expect([session.status().value.kind, convInput?.state, convInput?.reason, viewInput?.kind === "input" ? viewInput.input.state : undefined]).toEqual(["idle", "dropped", "runtime_refused", "dropped"]);
    if (q1Id !== undefined) {
      expect(await awaitTurnEnd(session, q1.request.seq, q1Id)).toMatchObject({ kind: "failed", failure: "input_too_large" });
    }
  } finally { await session.dispose(); }
});

test("Factory refused drained input emits input_dropped and returns status to idle", async () => {
  const { dir, bin } = writeScript("oar-factory-refuse-", "fake-droid.mjs", FAKE_DROID);
  const session = await createFactorySession({ abortFallbackMs: 300 })({ kind: "available", via: "executable", command: bin }, { cwd: dir });
  try {
    const q1Id = "00000000-0000-4000-8000-000000000403";
    const q2Id = "00000000-0000-4000-8000-000000000404";
    const p1 = await session.prompt("FIRST");
    const q1 = await session.queue("REFUSE_DRAINED", { inputId: q1Id });
    const q2 = await session.queue("SECOND_OK", { inputId: q2Id });
    await awaitTurnEnd(session, p1.request.seq);
    expect(await awaitTurnEnd(session, q2.request.seq, q2Id)).toEqual({ kind: "completed" });
    await awaitIdle(session);
    const convInput = [...conversationOf(session.records()).inputs.values()].find((item) => item.inputId === q1Id);
    expect([session.status().value.kind, convInput?.state, convInput?.reason]).toEqual(["idle", "dropped", "runtime_refused"]);
    expect(await awaitTurnEnd(session, q1.request.seq, q1Id)).toMatchObject({ kind: "failed" });
  } finally { await session.dispose(); }
});

test("Kimi KAP refused drained input emits input_dropped and returns status to idle", async () => {
  const fx = createKapTestFixture();
  cleanups.push(() => { fx.cleanup(); });
  const session = await fx.open("2.7.2-botiverse.1", { env: { FAKE_KIMI_LOG: fx.logFile } });
  try {
    const pngPath = path.join(fx.dir, "vanish.png");
    writeFileSync(pngPath, Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex"));
    const q1Id = randomUUID();
    const q2Id = randomUUID();
    await session.prompt("HOLD_FOR_CONTROLS", { inputId: randomUUID() });
    const q1 = await session.queue("VANISHED_IMG", { inputId: q1Id, images: [{ path: pngPath, mediaType: "image/png" }] });
    await session.queue("AFTER_REFUSED", { inputId: q2Id });
    unlinkSync(pngPath);
    await session.steer?.("release");
    await waitUntil(() => session.status().value.kind === "idle" && session.records().some((record) => record.kind === "frame" && record.body.events.some((event) => event.kind === "text_delta" && event.text.includes("reply:AFTER_REFUSED"))), "kimi idle after q2");
    const convInput = [...conversationOf(session.records()).inputs.values()].find((item) => item.inputId === q1Id);
    expect([session.status().value.kind, convInput?.state, convInput?.reason]).toEqual(["idle", "dropped", "runtime_refused"]);
    expect(await awaitTurnEnd(session, q1.request.seq, q1Id)).toMatchObject({ kind: "failed" });
  } finally { await session.dispose(); }
});
