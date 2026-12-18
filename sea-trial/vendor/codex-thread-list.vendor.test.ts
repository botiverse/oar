import { expect, test } from "vitest";
import { promptAndWait, codexRuntime } from "../../packages/oar/src/index.js";
import { experimentalCodexListThreads } from "../../packages/oar/src/runtimes/codex/index.js";
import { startCodexAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

test.skipIf(process.env.OAR_TEST !== "codex-aimock")("Codex native thread listing finds a completed OAR session by id and cwd", async () => {
  const provider = await startCodexAimock((mock) => { mock.onMessage(/[\s\S]*/u, { content: "pong" }); });
  try {
    const sessionEnv = provider.env ?? {};
    const installation = await codexRuntime.installation();
    expectAvailable(installation, "codex");
    const session = await codexRuntime.session(installation, {
      cwd: process.cwd(), env: sessionEnv, name: "OAR native picker",
    });
    await promptAndWait(session, "native picker marker");
    const id = session.id;
    await session.dispose();

    const listed = await experimentalCodexListThreads(installation, {
      env: sessionEnv,
      includedThreadIds: [id],
      cwd: process.cwd(),
      sourceKinds: [],
      modelProviders: [],
      useStateDbOnly: true,
      limit: 1,
    });
    expect(listed.kind).toBe("ok");
    if (listed.kind !== "ok") { return; }
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({
      id, cwd: process.cwd(), name: "OAR native picker", modelProvider: "aimock",
    });
    expect(listed.data[0]?.preview).toContain("native picker marker");
    expect(listed.data[0]?.createdAt).toEqual(expect.any(Number));
    expect(listed.data[0]?.updatedAt).toEqual(expect.any(Number));

    const otherCwd = await experimentalCodexListThreads(installation, {
      env: sessionEnv, includedThreadIds: [id], cwd: "/", useStateDbOnly: true,
    });
    expect(otherCwd).toMatchObject({ kind: "ok", data: [] });
  } finally {
    await provider.stop();
  }
}, 90_000);
