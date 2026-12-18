import { expect, test } from "vitest";
import { promptAndWait, codexRuntime } from "../../packages/oar/src/index.js";
import { experimentalCodexReadThread } from "../../packages/oar/src/runtimes/codex/index.js";
import { startCodexAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

test.skipIf(process.env.OAR_TEST !== "codex-aimock")("Codex native thread read returns metadata and history without another model request", async () => {
  const provider = await startCodexAimock((mock) => { mock.onMessage(/[\s\S]*/u, { content: "native history answer" }); });
  try {
    const sessionEnv = provider.env ?? {};
    const installation = await codexRuntime.installation();
    expectAvailable(installation, "codex");
    const session = await codexRuntime.session(installation, {
      cwd: process.cwd(), env: sessionEnv, name: "OAR native history",
    });
    await promptAndWait(session, "native history marker");
    const id = session.id;
    await session.dispose();
    const modelRequests = provider.raw.length;

    const metadata = await experimentalCodexReadThread(installation, { threadId: id, env: sessionEnv });
    expect(metadata.kind).toBe("ok");
    if (metadata.kind !== "ok") { return; }
    expect(metadata.thread).toMatchObject({ id, name: "OAR native history", turns: [] });

    const history = await experimentalCodexReadThread(installation, { threadId: id, includeTurns: true, env: sessionEnv });
    expect(history.kind).toBe("ok");
    if (history.kind !== "ok") { return; }
    expect(history.thread.id).toBe(id);
    expect(history.thread.turns?.length).toBeGreaterThan(0);
    expect(JSON.stringify(history.thread.turns)).toContain("native history marker");
    expect(JSON.stringify(history.thread.turns)).toContain("native history answer");
    expect(provider.raw).toHaveLength(modelRequests);
  } finally {
    await provider.stop();
  }
}, 90_000);
