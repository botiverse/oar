import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";

const FAKE_ACP = `
import { createInterface } from "node:readline";
const mode = process.env.FAKE_ACP_MODE ?? "ok";
const secret = process.env.OPENAI_API_KEY ?? "";
const rl = createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req?.id === undefined) return;
  if (req.method === "initialize") {
    const response = { id: req.id, result: { protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      mcpCapabilities: { http: true, sse: false },
      promptCapabilities: { embeddedContext: true, image: true },
      sessionCapabilities: mode === "no_list_capability" ? {} : { additionalDirectories: {}, close: {}, delete: {}, fork: {}, list: {}, resume: {} },
    },
    authMethods: [],
    agentInfo: { name: "Fake ACP", version: "1" } } };
    if (mode === "slow_initialize") setTimeout(() => send(response), 1200);
    else send(response);
    return;
  }
  if (req.method !== "session/list") {
    send({ id: req.id, result: {} });
    return;
  }
  if (mode === "hang") return;
  if (mode === "endpoint_unavailable") {
    send({ id: req.id, error: { code: -32_601, message: "method not found" } });
    return;
  }
  if (mode === "bad_sessions") {
    send({ id: req.id, result: { sessions: "bad", nextCursor: null } });
    return;
  }
  if (mode === "missing_cwd") {
    send({ id: req.id, result: { sessions: [{ sessionId: "session-native" }], nextCursor: null } });
    return;
  }
  if (mode === "bad_cursor") {
    send({ id: req.id, result: { sessions: [], nextCursor: 4 } });
    return;
  }
  if (mode === "no_cursor") {
    send({ id: req.id, result: { sessions: [], _meta: { requestParams: req.params ?? null } } });
    return;
  }
  send({ id: req.id, result: {
    sessions: [{ sessionId: "session-native", cwd: "/workspace", title: secret || "Native title", updatedAt: "2026-12-18T00:00:00Z", futureNativeField: { kept: true } }],
    nextCursor: "next-native",
    _meta: { requestParams: req.params ?? null },
  } });
});
rl.on("close", () => process.exit(0));
`;

export default async function createFakeAcpSessionList(): Promise<AvailableInstallation> {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-acp-sessions-"));
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const script = path.join(dir, "fake-acp.mjs");
  await writeFile(script, process.platform === "win32" ? FAKE_ACP : `#!${process.execPath}\n${FAKE_ACP}`);
  const command = process.platform === "win32" ? path.join(dir, "fake-acp.cmd") : script;
  await (process.platform === "win32" ? writeFile(command, `@"${process.execPath}" "${script}" %*\r\n`) : chmod(script, 0o755));
  return { kind: "available", via: "executable", command, version: "2.4.6" };
}
