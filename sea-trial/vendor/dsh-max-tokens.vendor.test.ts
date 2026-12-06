import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import { awaitTurnEnd, promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { dshEnabled, nativeOf, say, untilEvent, withDshFixture } from "./support/dsh-fixture.js";
import { lastInput, toolResults, type ProviderRequest } from "./support/dsh-provider.js";

const DEFAULT_MODEL_MAX_TOKENS = 4096;
const MODELS = [{ id: "aimock-model", contextWindow: 128_000, maxTokens: DEFAULT_MODEL_MAX_TOKENS }];

function wireMaxTokens(request: ProviderRequest | undefined): unknown {
  return request?.body.max_completion_tokens ?? request?.body.max_tokens;
}

function headerMaxTokens(nativeHeader: unknown): unknown {
  const header = asRecord(asRecord(asRecord(nativeHeader)?.data)?.header);
  return asRecord(header?.config)?.maxTokens;
}

describe.skipIf(!dshEnabled)("DSH native maxTokens", () => {
  // oxlint-disable-next-line max-statements -- Sequential open, multi-turn, override-resume, and omitted-resume controls on one saved session.
  test("applies SessionOptions.maxTokens on open and resume, and restores the model default when omitted on resume", async () => {
    await withDshFixture(() => say("ok"), async ({ open, provider }) => {
      const first = await open({ maxTokens: 256 });
      expect(await promptAndWait(first, "first turn")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(wireMaxTokens(provider.requests.at(-1))).toBe(256);
      expect(headerMaxTokens(nativeOf(first, "session/event:request/header").at(-1))).toBe(256);

      expect(await promptAndWait(first, "second turn")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(wireMaxTokens(provider.requests.at(-1))).toBe(256);
      await first.dispose();

      const resumed = await open({ resume: first.id, maxTokens: 512 });
      expect(await promptAndWait(resumed, "resumed with cap")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(wireMaxTokens(provider.requests.at(-1))).toBe(512);
      expect(headerMaxTokens(nativeOf(resumed, "session/event:request/header").at(-1))).toBe(512);
      await resumed.dispose();

      const reverted = await open({ resume: first.id });
      expect(await promptAndWait(reverted, "resumed without cap")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(wireMaxTokens(provider.requests.at(-1))).toBe(DEFAULT_MODEL_MAX_TOKENS);
      expect(headerMaxTokens(nativeOf(reverted, "session/event:request/header").at(-1))).toBe(DEFAULT_MODEL_MAX_TOKENS);
      await reverted.dispose();
    }, { models: MODELS });
  }, 90_000);

  // oxlint-disable-next-line max-statements -- Parent-to-child delegation check comparing parent and child provider payloads.
  test("scopes maxTokens via AgentOptions without clobbering a child subagent's own maxTokens", async () => {
    await withDshFixture((request) => {
      const input = lastInput(request);
      if (input.includes("CHILD_CAP")) { return say("child answer"); }
      if (input.includes("SPAWN_CAP") && toolResults(request) === 0) {
        return { kind: "tool", name: "subagent", arguments: { description: "child cap", prompt: "CHILD_CAP" } };
      }
      return say("parent answer");
    }, async ({ open, provider }) => {
      const session = await open({ maxTokens: 256 });
      const started = await session.prompt("SPAWN_CAP");
      expect(await awaitTurnEnd(session, started.seq)).toEqual({ kind: "completed" });
      await untilEvent(session, (event) => event.kind === "task_ended");
      const parentRequest = provider.requests.find((request) => lastInput(request).includes("SPAWN_CAP"));
      const childRequest = provider.requests.find((request) => lastInput(request).includes("CHILD_CAP"));
      assert.ok(parentRequest !== undefined && childRequest !== undefined, JSON.stringify(provider.requests.map((request) => ({ input: lastInput(request), body: request.body }))));
      expect(wireMaxTokens(parentRequest)).toBe(256);
      expect(wireMaxTokens(childRequest)).toBe(1024);
      await session.dispose();
    }, {
      models: MODELS,
      homePatch: [{ id: "tool-subagent", config: { provider: "spawn", toolName: "subagent", agentOptions: { maxTokens: 1024 } } }],
    });
  }, 90_000);
});
