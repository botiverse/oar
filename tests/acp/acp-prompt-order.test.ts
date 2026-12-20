import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { opencodeV2AcpProfile } from "../../packages/oar/src/runtimes/opencode/session.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { describe, start } from "../fixtures/acp-session-support.js";
import { fixture, launchId } from "../fixtures/acp-shared-support.js";

const args = [fileURLToPath(new URL("../fixtures/fake-acp-prompt-order.mjs", import.meta.url))];

function frames(session: Session) {
  return session.records().flatMap(record => record.kind === "frame"
    && (record.body.type.startsWith("session/prompt") || record.body.type === "agent_message_chunk") ? [describe(record)] : []);
}

for (const [input, end] of [
  ["result", "event session/prompt → turn_ended:completed"],
  ["error", "event session/prompt/error → turn_ended:failed"],
] as const) {
  test(`one write with notifications on both sides of a prompt ${input} preserves their order`, async () => {
    const session = await start({ args });
    try {
      expect(await promptAndWait(session, input)).toMatchObject({ kind: "ended" });
      await expect.poll(() => frames(session).length).toBe(3);
      expect(frames(session)).toEqual(["event agent_message_chunk → text:before", end, "event agent_message_chunk → text:after"]);
    } finally { await session.dispose(); }
  });
}

test.each(["result", "error"])("OpenCode compaction records the %s before a following update in the same write", async mode => {
  const session = await start({ ...opencodeV2AcpProfile, args: [...args, mode] });
  try {
    expect(await session.compact?.()).toMatchObject(mode === "error"
      ? { kind: "failed", code: "native_failed" } : { kind: "unconfirmed", code: "observation_failed" });
    await expect.poll(() => frames(session).length).toBe(3);
    expect(frames(session)).toEqual(["event agent_message_chunk → text:before", mode === "error" ? "event session/prompt/error" : "event session/prompt", "event agent_message_chunk → text:after"]);
  } finally { await session.dispose(); }
});

test("a refused steer answered first releases its own boundary and leaves a shared peer usable", async () => {
  const f = await fixture({}, { args, steerParams: () => ({}) });
  const [a, b] = await Promise.all([f.open("a"), f.open("b")]);
  expect(launchId(a)).toBe(launchId(b));
  expect(await a.prompt("hold")).toMatchObject({ kind: "accepted" });
  expect(await promptAndWait(b, "result")).toMatchObject({ kind: "ended" });
  expect(await a.steer?.("steer")).toMatchObject({ kind: "accepted" });
  await expect.poll(() => frames(a).length).toBe(4);
  expect(frames(a)).toEqual([
    "event session/prompt/error → input_dropped", "event agent_message_chunk → text:between",
    "event session/prompt → turn_ended:completed", "event agent_message_chunk → text:after",
  ]);
  expect(frames(b)).toEqual(["event agent_message_chunk → text:before", "event session/prompt → turn_ended:completed", "event agent_message_chunk → text:after"]);
});
