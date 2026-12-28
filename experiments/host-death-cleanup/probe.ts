import assert from "node:assert/strict";
import { release } from "node:os";
import { startPiAimock } from "../../sea-trial/harness/aimock.js";
import { observe, placements, prepareSupervisor, type Observation, type Placement, type Scenario } from "./windows-job.js";

async function measure(exe: string, scenario: Scenario): Promise<Observation> {
  if (scenario.placement === "acp" || scenario.placement === "cmd") { return observe(exe, scenario); }
  let first = true;
  const mock = await startPiAimock(provider => {
    provider.onMessage(/[\s\S]*/u, () => {
      if (!first) { return { content: "done" }; }
      first = false;
      // Keep the shell in the chain and use the same Node as the observer.
      const command = '"$OAR_PROBE_NODE" ./tool.mjs; :';
      return { toolCalls: [{ name: "bash", arguments: JSON.stringify({ command }) }] };
    });
  });
  try { return await observe(exe, scenario, process.env.OAR_PI_AGENT_DIR); }
  finally { await mock.stop(); }
}

function scenarios(placement: Placement): Scenario[] {
  return [false, true].flatMap(detached => [
    { placement, detached, action: "crash", job: "default" },
    { placement, detached, action: "dispose", job: "default" },
    { placement, detached, action: "crash", job: "outer" },
  ] as const);
}

const args = process.argv.slice(2);
for (const arg of args) {
  assert.ok(placements.some(value => value === arg), "usage: probe.ts [acp] [cmd] [sdk] [rpc]");
}
const selected = placements.filter(placement => args.length === 0 || args.includes(placement));
const supervisor = await prepareSupervisor();
try {
  console.log(JSON.stringify({ windows: release(), node: process.version, sampleMs: 3000 }));
  for (const scenario of selected.flatMap(placement => scenarios(placement))) {
    // oxlint-disable-next-line no-await-in-loop -- Pi's isolated agent directory is process-wide.
    const outcome = await measure(supervisor.exe, scenario);
    console.log(JSON.stringify({ ...scenario, ...outcome }));
  }
} finally {
  await supervisor.dispose();
}
