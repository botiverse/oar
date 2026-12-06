import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { awaitTurnEnd, dshRuntime, type Session } from "../../packages/oar/src/index.js";
import { asNumber, asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import { dshEnabled, say, withDshFixture } from "./support/dsh-fixture.js";

interface CapturedRequest {
  readonly maxTokens: number | null;
}

interface MockDeepSeekServer {
  readonly url: string;
  readonly requests: CapturedRequest[];
  stop(): Promise<void>;
}

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function writeReply(res: http.ServerResponse, id: string, text: string, stopReason: "end_turn" | "max_tokens" = "end_turn"): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.write(sse("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: "deepseek-flash", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }));
  res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
  res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }));
  res.write(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
  res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 2 } }));
  res.write(sse("message_stop", { type: "message_stop" }));
  res.end();
}

async function startLoopbackDeepSeek(stopReasonFor?: (maxTokens: number | null) => "end_turn" | "max_tokens"): Promise<MockDeepSeekServer> {
  const requests: CapturedRequest[] = [];
  let messageCalls = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const body = asRecord(parseJson(Buffer.concat(chunks).toString("utf8")));
      if (req.url?.includes("/models") === true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }] }));
        return;
      }
      if (req.url?.includes("/messages") === true) {
        messageCalls += 1;
        const maxTokens = asNumber(body?.max_tokens);
        requests.push({ maxTokens });
        writeReply(res, `msg_${String(messageCalls)}`, "ok", stopReasonFor?.(maxTokens) ?? "end_turn");
        return;
      }
      writeReply(res, `msg_${String(messageCalls)}`, "ok");
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    stop: async () => new Promise<void>((resolve) => { server.close(() => { resolve(); }); }),
  };
}

async function withOfficialDeepSeekHome<T>(
  stopReasonFor: ((maxTokens: number | null) => "end_turn" | "max_tokens") | undefined,
  body: (fixture: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly server: MockDeepSeekServer }) => Promise<T>,
): Promise<T> {
  const server = await startLoopbackDeepSeek(stopReasonFor);
  const root = await mkdtemp(path.join(tmpdir(), "oar-dsh-max-tokens-vendor-"));
  const home = path.join(root, "home");
  const dshHome = path.join(root, "dsh");
  const cwd = path.join(root, "project");
  await Promise.all([home, dshHome, cwd].map(async (directory) => { await mkdir(directory); }));
  const env = {
    HOME: home, USERPROFILE: home, DSH_HOME: dshHome,
    DEEPSEEK_BASE_URL: server.url, DEEPSEEK_API_KEY: "sk-synthetic-max-tokens-test",
    DSH_TELEMETRY_DISABLED: "1", NO_PROXY: "*",
  };
  try { return await body({ cwd, env, server }); }
  finally { await server.stop(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
}

function bodyMaxTokens(request: { readonly body: Readonly<Record<string, unknown>> } | undefined): number | null {
  return asNumber(request?.body.max_completion_tokens) ?? asNumber(request?.body.max_tokens);
}

async function sendTurn(session: Session, text: string): Promise<void> {
  const reply = await session.prompt(text);
  expect(reply.kind).toBe("accepted");
  expect(await awaitTurnEnd(session, reply.seq)).toEqual({ kind: "completed" });
}

describe.skipIf(!dshEnabled)("DSH maxTokens", () => {
  test("applies maxTokens across turns, overrides on resume, and restores default when omitted on resume", async () => {
    const installation = await dshRuntime.installation();
    assert.equal(installation.kind, "available");
    await withOfficialDeepSeekHome(undefined, async ({ cwd, env, server }) => {
      const first = await dshRuntime.session(installation, {
        cwd, env, model: "deepseek-official/deepseek-flash", maxTokens: 321,
      });
      const turn1 = await first.prompt("turn 1");
      expect(turn1.kind).toBe("accepted");
      expect(await awaitTurnEnd(first, turn1.seq)).toEqual({ kind: "completed" });
      const turn2 = await first.prompt("turn 2");
      expect(turn2.kind).toBe("accepted");
      expect(await awaitTurnEnd(first, turn2.seq)).toEqual({ kind: "completed" });
      const sessionId = first.id;
      await first.dispose();

      const resumedUpdated = await dshRuntime.session(installation, {
        cwd, env, resume: sessionId, model: "deepseek-official/deepseek-flash", maxTokens: 654,
      });
      const turn3 = await resumedUpdated.prompt("turn 3");
      expect(turn3.kind).toBe("accepted");
      expect(await awaitTurnEnd(resumedUpdated, turn3.seq)).toEqual({ kind: "completed" });
      await resumedUpdated.dispose();

      const resumedDefault = await dshRuntime.session(installation, {
        cwd, env, resume: sessionId, model: "deepseek-official/deepseek-flash",
      });
      const turn4 = await resumedDefault.prompt("turn 4");
      expect(turn4.kind).toBe("accepted");
      expect(await awaitTurnEnd(resumedDefault, turn4.seq)).toEqual({ kind: "completed" });
      await resumedDefault.dispose();

      expect(server.requests.map((request) => request.maxTokens).slice(0, 3)).toEqual([321, 321, 654]);
      const defaultMax = server.requests[3]?.maxTokens;
      expect(typeof defaultMax === "number" && defaultMax > 654).toBe(true);
    });
  }, 90_000);

  test("maps max_tokens provider stop_reason to limit_reached", async () => {
    const installation = await dshRuntime.installation();
    assert.equal(installation.kind, "available");
    await withOfficialDeepSeekHome((maxTokens) => (maxTokens === 42 ? "max_tokens" : "end_turn"), async ({ cwd, env, server }) => {
      const session = await dshRuntime.session(installation, {
        cwd, env, model: "deepseek-official/deepseek-flash", maxTokens: 42,
      });
      const started = await session.prompt("hit limit");
      expect(started.kind).toBe("accepted");
      expect(await awaitTurnEnd(session, started.seq)).toMatchObject({ kind: "failed", failure: "limit_reached" });
      await session.dispose();
      expect(server.requests.map((request) => request.maxTokens)).toEqual([42]);
    });
  }, 60_000);

  test("preserves supplied and omitted maxTokens across resume before and after manual compaction", async () => {
    const compactionConfig = {
      models: [{ id: "aimock-model", input: ["text"], contextWindow: 32_768, maxTokens: 2048 }],
      homePatch: [{ id: "compaction-basic", config: { auto: false, retainTokens: 200, headroomTokens: 128, maxTokens: 1024 } }],
    };
    await withDshFixture(() => say("Short reply."), async ({ open, provider }) => {
      const first = await open({ model: "aimock/aimock-model", maxTokens: 321 });
      await sendTurn(first, `alpha${" source".repeat(1600)}`);
      await sendTurn(first, `bravo${" source".repeat(1600)}`);
      expect(bodyMaxTokens(provider.requests.at(-1))).toBe(321);
      const { id: sessionId } = first;
      await first.dispose();

      const resumedUpdated = await open({ resume: sessionId, model: "aimock/aimock-model", maxTokens: 654 });
      assert.ok(resumedUpdated.compact !== undefined);
      await sendTurn(resumedUpdated, `charlie${" source".repeat(1600)}`);
      expect(bodyMaxTokens(provider.requests.at(-1))).toBe(654);
      const updatedCompaction = await resumedUpdated.compact({ timeoutMs: 30_000 });
      expect(updatedCompaction.kind).toBe("completed");
      await sendTurn(resumedUpdated, "after compaction updated");
      expect(bodyMaxTokens(provider.requests.at(-1))).toBe(654);
      await resumedUpdated.dispose();

      const resumedDefault = await open({ resume: sessionId, model: "aimock/aimock-model" });
      assert.ok(resumedDefault.compact !== undefined);
      await sendTurn(resumedDefault, `delta${" source".repeat(1600)}`);
      await sendTurn(resumedDefault, `echo${" source".repeat(1600)}`);
      expect(bodyMaxTokens(provider.requests.at(-1))).toBe(2048);
      const defaultCompaction = await resumedDefault.compact({ timeoutMs: 30_000 });
      expect(defaultCompaction.kind).toBe("completed");
      await sendTurn(resumedDefault, "after compaction default");
      expect(bodyMaxTokens(provider.requests.at(-1))).toBe(2048);
      await resumedDefault.dispose();
    }, compactionConfig);
  }, 120_000);
});
