/* oxlint-disable eslint/max-statements -- Verifies host and child run-cleanup behavior across subprocess IPC. */
import { expect, test } from "vitest";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { openCursorChannel } from "../../packages/oar/src/runtimes/cursor/subprocess/channel.js";
import { proxySdk } from "../../packages/oar/src/runtimes/cursor/subprocess/proxy.js";
import { bundled, FAKE_SDK_MODULE, fakeCursorRuntime, tempDirectory } from "../fixtures/cursor-subprocess.js";

test("cursor subprocess releases finished run references on host and child and cleans up failed send listeners", async () => {
  const channel = await openCursorChannel(FAKE_SDK_MODULE, process.env, false);
  try {
    const sdk = proxySdk(channel);
    const agent = await sdk.Agent.create({ model: { id: "composer" }, local: { cwd: tempDirectory(), sandboxOptions: { enabled: false } } });
    const deltas: unknown[] = [];
    const run = await agent.send("echo:hello", { onDelta: ({ update }) => { deltas.push(update); } });
    await run.wait();
    expect(deltas.length).toBeGreaterThan(0);

    // Releasing the run removes it from the child's runs map and forgets the host event callback.
    run.release?.();
    await expect.poll(async () => {
      try {
        await run.wait();
        return "still-present";
      } catch {
        return "released";
      }
    }).toBe("released");

    // Failed send rejects without throwing on cleanup and leaves the agent usable.
    await expect(agent.send("slow-fail-send", { onDelta: () => {} })).rejects.toThrow("send failed");
    const nextRun = await agent.send("echo:after-fail", { onDelta: () => {} });
    await nextRun.wait();
    nextRun.release?.();
    agent.close();
  } finally {
    await channel.stop();
  }
});

test("cursor subprocess reports the SDK's post-send model selection back to the host", async () => {
  const channel = await openCursorChannel(FAKE_SDK_MODULE, process.env, false);
  try {
    const sdk = proxySdk(channel);
    const agent = await sdk.Agent.create({ model: { id: "composer" }, local: { cwd: tempDirectory(), sandboxOptions: { enabled: false } } });
    const run = await agent.send("echo:hello", { model: { id: "gpt-5.4-mini", params: [{ id: "reasoning", value: "high" }] }, onDelta: () => {} });
    await run.wait();
    expect(agent.model).toEqual({ id: "gpt-5.4-mini", params: [{ id: "reasoning", value: "high" }] });
    run.release?.();
    agent.close();
  } finally {
    await channel.stop();
  }
});

test("cursor subprocess session completes multiple turns cleanly with automatic run release", async () => {
  const session = await fakeCursorRuntime("subprocess").session(bundled, { cwd: tempDirectory(), model: "composer" });
  try {
    for (const label of ["first", "second", "third"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential turns verify per-turn run release.
      const started = await session.prompt(`echo:${label}`);
      expect(started.response.body.kind).toBe("accepted");
      // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential turns verify per-turn run release.
      expect(await awaitTurnEnd(session, started.seq)).toEqual({ kind: "completed" });
    }
  } finally {
    await session.dispose();
  }
});
