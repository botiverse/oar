import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { dshRuntime, UnsupportedOptionError, type SessionOptions } from "../../packages/oar/src/index.js";
import { refuseSessionOptions } from "../../packages/oar/src/shared/session-options.js";
import { parseJson } from "../../packages/oar/src/shared/json.js";
import { fakeAgentBinary } from "../fixtures/process-tree.js";

const dir = mkdtempSync(path.join(tmpdir(), "oar-dsh-max-tokens-"));
const command = fakeAgentBinary(dir, [path.resolve(import.meta.dirname, "../fixtures/fake-dsh.mjs")]);
const installation = { kind: "available", via: "executable", command, version: "0.2.1-rc.5" } as const;
afterAll(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });

async function openAndDispose(options: Omit<SessionOptions, "cwd">): Promise<string> {
  const session = await dshRuntime.session(installation, { cwd: dir, ...options });
  const { id } = session;
  await session.dispose();
  return id;
}

test("DSH forwards maxTokens on create and resume and omits it when unspecified", async () => {
  const receipt = path.join(dir, "agent-options.jsonl");
  const env = { FAKE_DSH_AGENT_OPTIONS_RECEIPT: receipt };
  const id = await openAndDispose({ maxTokens: 512, env });
  await openAndDispose({ resume: id, maxTokens: 256, env });
  await openAndDispose({ resume: id, env });
  const entries = readFileSync(receipt, "utf8").trim().split("\n").map((line) => parseJson(line));
  expect(entries).toEqual([
    { action: "create", agentOptions: { provider: "local", model: "thinks", maxTokens: 512 } },
    { action: "resume", agentOptions: { provider: "local", model: "thinks", maxTokens: 256 } },
    { action: "resume", agentOptions: { provider: "local", model: "thinks" } },
  ]);
});

test("DSH refuses maxTokens fail-closed when the runtime does not retain agent.options.maxTokens", async () => {
  const refused = await dshRuntime.session(installation, {
    cwd: dir,
    maxTokens: 128,
    env: { FAKE_DSH_DROP_MAX_TOKENS: "1" },
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(UnsupportedOptionError);
  expect(refused).toMatchObject({ option: "maxTokens" });
});

test("DSH refuses maxTokens before spawning on unverified versions below 0.2.1-rc.5", async () => {
  const old = { kind: "available", via: "executable", command: "/nonexistent/dsh", version: "0.2.1-rc.4" } as const;
  await expect(dshRuntime.session(old, { cwd: dir, maxTokens: 256 }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "maxTokens" });
});

test.each([0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("invalid maxTokens %s is refused before spawning", async (maxTokens) => {
  expect(() => { refuseSessionOptions({}, { cwd: dir, maxTokens }); }).toThrow(UnsupportedOptionError);
  await expect(dshRuntime.session({ kind: "available", via: "executable", command: "/nonexistent/dsh", version: "0.2.1-rc.5" }, { cwd: dir, maxTokens }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "maxTokens" });
});

test("non-number maxTokens is refused and positive safe integers pass shared validation", () => {
  expect(() => {
    // @ts-expect-error -- Verify runtime validation rejects non-number values.
    refuseSessionOptions({}, { cwd: dir, maxTokens: "256" });
  }).toThrow(UnsupportedOptionError);
  expect(() => { refuseSessionOptions({}, { cwd: dir, maxTokens: 1 }); }).not.toThrow();
  expect(() => { refuseSessionOptions({}, { cwd: dir, maxTokens: 4096 }); }).not.toThrow();
});
