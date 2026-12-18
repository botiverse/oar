import { expect, test } from "vitest";
import { promptAndWait, codexRuntime } from "../../packages/oar/src/index.js";
import { experimentalCodexListThreadItems, type CodexNativeItemEntry } from "../../packages/oar/src/runtimes/codex/index.js";
import { startCodexAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

test.skipIf(process.env.OAR_TEST !== "codex-aimock")("Codex native item pages traverse history, filter turns and accept item anchors", async () => {
  const provider = await startCodexAimock((mock) => {
    mock.onMessage(/first item marker/u, { content: "first item answer" });
    mock.onMessage(/second item marker/u, { content: "second item answer" });
  });
  try {
    const sessionEnv = provider.env ?? {};
    const installation = await codexRuntime.installation();
    expectAvailable(installation, "codex");
    const available = installation;
    const session = await codexRuntime.session(available, { cwd: process.cwd(), env: sessionEnv });
    await promptAndWait(session, "first item marker");
    await promptAndWait(session, "second item marker");
    const id = session.id;
    await session.dispose();
    const modelRequests = provider.raw.length;

    const readPage = async (cursor?: string): Promise<CodexNativeItemEntry[]> => {
      const page = await experimentalCodexListThreadItems(available, {
        threadId: id, ...(cursor === undefined ? {} : { cursor }), limit: 1, sortDirection: "asc", env: sessionEnv,
      });
      expect(page.kind).toBe("ok");
      if (page.kind !== "ok") { return []; }
      expect(page.data).toHaveLength(1);
      const rest = page.nextCursor === null ? [] : await readPage(page.nextCursor);
      return [...page.data, ...rest];
    };
    const entries = await readPage();
    const serialized = JSON.stringify(entries);
    for (const marker of ["first item marker", "first item answer", "second item marker", "second item answer"]) {
      expect(serialized).toContain(marker);
    }
    expect(entries.length).toBeGreaterThanOrEqual(4);

    const first = entries[0];
    expect(first?.turnId).toEqual(expect.any(String));
    expect(first?.item.id).toEqual(expect.any(String));
    if (first === undefined || typeof first.item.id !== "string") { return; }
    const ownTurn = await experimentalCodexListThreadItems(available, {
      threadId: id, turnId: first.turnId, sortDirection: "asc", env: sessionEnv,
    });
    expect(ownTurn.kind).toBe("ok");
    if (ownTurn.kind !== "ok") { return; }
    expect(ownTurn.data.length).toBeGreaterThan(0);
    expect(ownTurn.data.every(entry => entry.turnId === first.turnId)).toBe(true);

    const afterAnchor = await experimentalCodexListThreadItems(available, {
      threadId: id, turnId: first.turnId, cursor: { type: "item", itemId: first.item.id },
      sortDirection: "asc", env: sessionEnv,
    });
    expect(afterAnchor.kind).toBe("ok");
    if (afterAnchor.kind !== "ok") { return; }
    expect(afterAnchor.data.length).toBeGreaterThan(0);
    expect(afterAnchor.data.every(entry => entry.turnId === first.turnId && entry.item.id !== first.item.id)).toBe(true);
    expect(provider.raw).toHaveLength(modelRequests);
  } finally {
    await provider.stop();
  }
}, 90_000);
