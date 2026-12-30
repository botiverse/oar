import assert from "node:assert/strict";
import { release } from "node:os";
import { observeShutdown, shutdownCases, type ShutdownScenario } from "./drain.js";
import { withProvider } from "./provider.js";
import { prepareSupervisor } from "./windows-job.js";

const scenarios: ShutdownScenario[] = [
  ...shutdownCases.map(action => ({ placement: "acp", action } as const)),
  { placement: "sdk", action: "cooperative" },
  { placement: "sdk", action: "blocked" },
  { placement: "sdk", action: "linger" },
  { placement: "sdk", action: "background" },
];

const args = process.argv.slice(2);
assert.ok(args.every(arg => arg === "acp" || arg === "sdk"), "usage: shutdown.ts [acp] [sdk]");
const supervisor = await prepareSupervisor();
try {
  console.log(JSON.stringify({ windows: release(), node: process.version }));
  for (const scenario of scenarios.filter(item => args.length === 0 || args.includes(item.placement))) {
    // oxlint-disable-next-line no-await-in-loop -- A single Pi agent directory is active at a time.
    await withProvider(scenario.placement, async dir => {
      const result = await observeShutdown(supervisor.exe, scenario, dir);
      console.log(JSON.stringify({ ...scenario, ...result }));
    });
  }
} finally {
  await supervisor.dispose();
}
