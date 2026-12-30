import assert from "node:assert/strict";
import { release } from "node:os";
import { checkParent, observeDesktop, type DesktopScenario } from "./embedded.js";
import { observePair } from "./pair.js";
import { withProvider } from "./provider.js";
import { prepareSupervisor } from "./windows-job.js";

const cases: readonly DesktopScenario[] = [
  { placement: "acp", action: "dispose" },
  { placement: "acp", action: "crash" },
  { placement: "sdk", action: "dispose" },
  { placement: "sdk", action: "background" },
  { placement: "sdk", action: "crash" },
];

const args = process.argv.slice(2);
assert.ok(args.every(arg => arg === "acp" || arg === "sdk"), "usage: enclosing.ts [acp] [sdk]");
const supervisor = await prepareSupervisor();
try {
  console.log(JSON.stringify({ windows: release(), node: process.version, sampleMs: 3000 }));
  const limited = await checkParent(supervisor.exe, 2);
  const control = await checkParent(supervisor.exe, 3);
  console.log(JSON.stringify({ parentLimit: 2, applicationRefused: 1816, toolAfterAdmission: limited }));
  console.log(JSON.stringify({ parentLimit: 3, toolAfterAdmission: control }));
  for (const scenario of cases.filter(item => args.length === 0 || args.includes(item.placement))) {
    // oxlint-disable-next-line no-await-in-loop -- One isolated provider directory at a time.
    await withProvider(scenario.placement, async dir => {
      const result = await observeDesktop(supervisor.exe, scenario, dir);
      console.log(JSON.stringify({ ...scenario, ...result, cleanedOnExit: true, bystanderAlive: true }));
    });
  }
  if (args.length === 0 || args.includes("sdk")) {
    await withProvider("sdk", async dir => {
      await observePair(supervisor.exe, { placement: "sdk", action: "dispose", background: true }, dir);
    });
    console.log(JSON.stringify({ placement: "sdk", action: "background", dedicatedWorker: true, cleanedOnExit: true, peerTurn: true, bystanderAlive: true }));
  }
} finally {
  await supervisor.dispose();
}
