import assert from "node:assert/strict";
import { release } from "node:os";
import { actions, checkCapacity, observePair } from "./pair.js";
import { withProvider } from "./provider.js";
import { placements, prepareSupervisor } from "./windows-job.js";

const args = process.argv.slice(2);
for (const arg of args) {
  assert.ok(placements.some(value => value === arg), "usage: isolation.ts [acp] [cmd] [sdk] [rpc]");
}
const selected = placements.filter(placement => args.length === 0 || args.includes(placement));
const supervisor = await prepareSupervisor();
try {
  console.log(JSON.stringify({ windows: release(), node: process.version, peer: "acp", detached: true }));
  const refused = await checkCapacity(supervisor.exe);
  console.log(JSON.stringify({ action: "capacity", refused }));
  for (const placement of selected) {
    for (const action of actions) {
      // oxlint-disable-next-line no-await-in-loop -- Pi uses a process-wide agent directory.
      await withProvider(placement, async dir => { await observePair(supervisor.exe, { placement, action }, dir); });
      console.log(JSON.stringify({ placement, action, cleaned: true, peerTurn: action !== "owner-crash", bystanderAlive: true }));
    }
  }
} finally {
  await supervisor.dispose();
}
