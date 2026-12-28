import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { agentTreeModule } from "../../tests/fixtures/process-tree.js";

interface Owner { dispose(): Promise<void> }

async function open(placement: string, cwd: string): Promise<Owner> {
  if (placement === "acp") {
    const { acpSession } = await import("../../packages/oar/src/shared/acp/session.js");
    const agent = fileURLToPath(new URL("../../tests/fixtures/fake-acp-agent.mjs", import.meta.url));
    return acpSession({
      args: ["--import", agentTreeModule, agent, "session"],
      capabilities: { queue: { durable: false }, attribution: "nested" },
    })({ kind: "available", via: "executable", command: process.execPath }, { cwd });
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

// The supervisor releases the first barrier only after job assignment.
// On the crash path the host dies waiting at the second barrier.
const cwd = process.env.OAR_HOST_DEATH_DIR;
const placement = process.env.OAR_HOST_DEATH_PLACEMENT;
assert.ok(cwd !== undefined && placement !== undefined);
process.chdir(cwd);
const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const start = await lines.next();
assert.ok(start.done !== true, "supervisor closed the startup pipe");
// .NET Framework's redirected StandardInput can start with a UTF-8
// preamble on a UTF-8 console. Strip it once, only on the first line.
assert.equal(start.value.replace(/^\uFEFF/u, ""), "open");
const session = await open(placement, cwd);
await writeFile("ready", "");
const stop = await lines.next();
assert.equal(stop.value, "dispose");
input.close();
await session.dispose();
await writeFile("disposed", "");
