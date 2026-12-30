import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { agentTreeModule } from "../../tests/fixtures/process-tree.js";

interface Owner { dispose(): Promise<void>; verifyTurn?(): Promise<void> }

export async function openAcp(cwd: string, tree: boolean): Promise<Session> {
  const { acpSession } = await import("../../packages/oar/src/shared/acp/session.js");
  const agent = fileURLToPath(new URL("../../tests/fixtures/fake-acp-agent.mjs", import.meta.url));
  const preload = tree ? ["--import", agentTreeModule] : [];
  return acpSession({
    args: [...preload, agent, "session"],
    capabilities: { queue: { durable: false }, attribution: "nested" },
  })({ kind: "available", via: "executable", command: process.execPath }, { cwd });
}

export async function openPi(cwd: string, placement: "sdk" | "rpc"): Promise<Session> {
  assert.ok(process.env.OAR_PI_AGENT_DIR !== undefined);
  const { createPiRuntime } = await import("../../packages/oar/src/runtimes/pi/index.js");
  const runtime = createPiRuntime(placement === "rpc" ? { execution: "subprocess" } : {});
  const installation = await runtime.installation();
  assert.equal(installation.kind, "available");
  return runtime.session(installation, { cwd, model: "aimock/aimock-model" });
}

export async function completed(session: Session, message: string): Promise<void> {
  const { promptAndWait } = await import("../../packages/oar/src/observe/turns.js");
  const result = await promptAndWait(session, message, { timeoutMs: 15_000 });
  assert.equal(result.kind, "ended");
  assert.equal(result.outcome.kind, "completed");
}

export async function open(placement: string, cwd: string, background = false): Promise<Owner> {
  if (background) {
    assert.equal(placement, "sdk");
    const session = await openPi(cwd, "sdk");
    await completed(session, "Run the fixture and return.");
    return session;
  }
  if (placement === "acp") {
    const session = await openAcp(cwd, true);
    return {
      async dispose() { await session.dispose(); },
      async verifyTurn() { await completed(session, "hello"); },
    };
  }
  if (placement === "cmd") {
    const { spawnLineProcess } = await import("../../packages/oar/src/shared/executable/process.js");
    const shell = process.env.ComSpec;
    assert.ok(shell !== undefined);
    const command = spawnLineProcess(shell, ["/d", "/c", "node", "tool.mjs"], { cwd, killTree: true });
    return { async dispose() { command.kill(); await command.exited; } };
  }
  assert.ok(placement === "sdk" || placement === "rpc");
  const session = await openPi(cwd, placement);
  await session.prompt("Run the fixture and wait.");
  return session;
}
