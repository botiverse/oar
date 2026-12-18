import { expect, test } from "vitest";
import { promptAndWait, codexRuntime } from "../../packages/oar/src/index.js";
import { experimentalCodexListThreadTurns } from "../../packages/oar/src/runtimes/codex/index.js";
import { startCodexAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

test.skipIf(process.env.OAR_TEST !== "codex-aimock")("Codex native turn pages traverse a multi-turn session without another model request", async () => {
  const provider = await startCodexAimock((mock) => {
    mock.onMessage(/first marker/u, { content: "first answer" });
    mock.onMessage(/second marker/u, { content: "second answer" });
  });
  try {
    const sessionEnv = provider.env ?? {};
    const installation = await codexRuntime.installation();
    expectAvailable(installation, "codex");
    const session = await codexRuntime.session(installation, { cwd: process.cwd(), env: sessionEnv });
    await promptAndWait(session, "first marker");
    await promptAndWait(session, "second marker");
    const id = session.id;
    await session.dispose();
    const modelRequests = provider.raw.length;

    const first = await experimentalCodexListThreadTurns(installation, {
      threadId: id, limit: 1, sortDirection: "asc", itemsView: "full", env: sessionEnv,
    });
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok") { return; }
    expect(first.data).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(JSON.stringify(first.data)).toContain("first marker");
    expect(JSON.stringify(first.data)).toContain("first answer");

    const second = await experimentalCodexListThreadTurns(installation, {
      threadId: id, cursor: first.nextCursor, limit: 1, sortDirection: "asc", itemsView: "full", env: sessionEnv,
    });
    expect(second.kind).toBe("ok");
    if (second.kind !== "ok") { return; }
    expect(second.data).toHaveLength(1);
    expect(second.data[0]?.id).not.toBe(first.data[0]?.id);
    expect(JSON.stringify(second.data)).toContain("second marker");
    expect(JSON.stringify(second.data)).toContain("second answer");
    expect(second.nextCursor).toBeNull();
    expect(provider.raw).toHaveLength(modelRequests);
  } finally {
    await provider.stop();
  }
}, 90_000);
