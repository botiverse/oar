import assert from "node:assert/strict";
import { release } from "node:os";
import { withProvider } from "./provider.js";
import { observe, placements, prepareSupervisor, type Placement, type Scenario } from "./windows-job.js";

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
    // oxlint-disable-next-line no-await-in-loop, typescript/promise-function-async -- Run one Pi provider at a time and pass its observation through.
    const outcome = await withProvider(scenario.placement, dir => observe(supervisor.exe, scenario, dir));
    console.log(JSON.stringify({ ...scenario, ...outcome }));
  }
} finally {
  await supervisor.dispose();
}
