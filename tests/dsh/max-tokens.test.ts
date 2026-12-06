import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { dshRuntime, UnsupportedOptionError, type Session } from "../../packages/oar/src/index.js";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { fakeAgentBinary } from "../fixtures/process-tree.js";

const dir = mkdtempSync(path.join(tmpdir(), "oar-dsh-max-tokens-"));
const command = fakeAgentBinary(dir, [path.resolve(import.meta.dirname, "../fixtures/fake-dsh.mjs")]);
const installation = { kind: "available", via: "executable", command, version: "0.2.2-rc.5" } as const;
afterAll(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });

function observedMaxTokens(session: Session): unknown {
  for (const record of session.records()) {
    if (record.kind === "frame" && record.body.type === "session/event:request/header") {
      const header = asRecord(asRecord(asRecord(record.body.native)?.data)?.header);
      const config = asRecord(header?.config);
      if (config !== null && "maxTokens" in config) { return config.maxTokens; }
    }
  }
  return undefined;
}

test.each([
  ["open", {}],
  ["resume", { resume: "11111111-1111-4111-8111-111111111111" }],
] as const)("DSH applies SessionOptions.maxTokens through its agent/request hook on %s", async (_label, extra) => {
  const session = await dshRuntime.session(installation, {
    cwd: dir, ...extra, maxTokens: 2048, env: { FAKE_DSH_EMIT_REQUEST_HEADER: "1" },
  });
  try {
    const sent = await session.prompt("hello");
    await awaitTurnEnd(session, sent.request.seq);
    expect(observedMaxTokens(session)).toBe(2048);
  } finally {
    await session.dispose();
  }
});

test("omitting maxTokens preserves DSH's default request maxTokens", async () => {
  const session = await dshRuntime.session(installation, {
    cwd: dir, env: { FAKE_DSH_EMIT_REQUEST_HEADER: "1" },
  });
  try {
    const sent = await session.prompt("hello");
    await awaitTurnEnd(session, sent.request.seq);
    expect(observedMaxTokens(session)).toBe(256_000);
  } finally {
    await session.dispose();
  }
});

test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("invalid maxTokens %s is refused before spawning", async (maxTokens) => {
  const missing = { kind: "available", via: "executable", command: "/nonexistent/dsh", version: "0.2.2-rc.5" } as const;
  const refused = await dshRuntime.session(missing, { cwd: dir, maxTokens }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(UnsupportedOptionError);
  expect(refused).toMatchObject({ option: "maxTokens" });
});

test("DSH refuses maxTokens below 0.2.1-rc.5 before spawning", async () => {
  const old = { kind: "available", via: "executable", command: "/nonexistent/dsh", version: "0.2.1-rc.4" } as const;
  await expect(dshRuntime.session(old, { cwd: dir, maxTokens: 1024 }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "maxTokens" });
});

test("DSH fails closed on maxTokens when Cordis ctx.on is unavailable", async () => {
  const refused = await dshRuntime.session(installation, {
    cwd: dir, maxTokens: 1024, env: { FAKE_DSH_MISSING: "ctx.on" },
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(UnsupportedOptionError);
  expect(refused).toMatchObject({ option: "maxTokens" });
});
