import { expect, test } from "vitest";
import { codexRuntime } from "../../packages/oar/src/index.js";
import { experimentalCodexNative } from "../../packages/oar/src/runtimes/codex/index.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startCodexAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

test.skipIf(process.env.OAR_TEST !== "codex-aimock")("Codex session-native requests query the live connection and retain native replies", async () => {
  const provider = await startCodexAimock();
  let session: Awaited<ReturnType<typeof codexRuntime.session>> | undefined = undefined;
  try {
    const installation = await codexRuntime.installation();
    expectAvailable(installation, "codex");
    session = await codexRuntime.session(installation, { cwd: process.cwd(), env: provider.env ?? {} });
    const native = experimentalCodexNative(session);
    expect(native).not.toBeNull();
    if (native === null) { return; }

    const loaded = await native.request("thread/loaded/list", { limit: 10 });
    expect(loaded.response.body.kind).toBe("accepted");
    const loadedResult = asRecord(loaded.response.body.kind === "accepted" ? loaded.response.body.native : null);
    expect(Array.isArray(loadedResult?.data)).toBe(true);

    const read = await native.request("thread/read", { threadId: session.id });
    expect(read.response.body.kind).toBe("accepted");
    const readResult = asRecord(read.response.body.kind === "accepted" ? read.response.body.native : null);
    expect(asRecord(readResult?.thread)).toMatchObject({ id: session.id, turns: [] });
    expect(provider.raw).toHaveLength(0);

    const methods = session.records().flatMap(record => record.kind === "request" && record.body.kind === "native" ? [record.body.type] : []);
    expect(methods).toEqual(expect.arrayContaining(["thread/loaded/list", "thread/read"]));
  } finally {
    await session?.dispose();
    await provider.stop();
  }
}, 60_000);
