import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { agentTreeModule } from "../../tests/fixtures/process-tree.js";

interface Owner { dispose(): Promise<void>; verifyTurn?(): Promise<void> }

export async function open(placement: string, cwd: string): Promise<Owner> {
  if (placement === "acp") {
    const { acpSession } = await import("../../packages/oar/src/shared/acp/session.js");
    const agent = fileURLToPath(new URL("../../tests/fixtures/fake-acp-agent.mjs", import.meta.url));
    const session = await acpSession({
      args: ["--import", agentTreeModule, agent, "session"],
      capabilities: { queue: { durable: false }, attribution: "nested" },
    })({ kind: "available", via: "executable", command: process.execPath }, { cwd });
    return {
      async dispose() { await session.dispose(); },
      async verifyTurn() {
        const { promptAndWait } = await import("../../packages/oar/src/observe/turns.js");
        const result = await promptAndWait(session, "hello", { timeoutMs: 10_000 });
        assert.equal(result.kind, "ended");
        assert.equal(result.outcome.kind, "completed");
      },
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
  assert.ok(process.env.OAR_PI_AGENT_DIR !== undefined);
  const { createPiRuntime } = await import("../../packages/oar/src/runtimes/pi/index.js");
  const runtime = createPiRuntime(placement === "rpc" ? { execution: "subprocess" } : {});
  const installation = await runtime.installation();
  assert.equal(installation.kind, "available");
  const session = await runtime.session(installation, { cwd, model: "aimock/aimock-model" });
  await session.prompt("Run the fixture and wait.");
  return session;
}
