// Each invocation has a private cwd, OAR session and Windows job from birth.
// The observer uses files for fixture barriers only. No handle to the
// supervisor or its job is inherited, including a stdin keepalive pipe.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { eventually, writeProcessReport } from "../../tests/fixtures/process-tree.js";

const [side] = process.argv.slice(2);
assert.ok(side === "left" || side === "right");
const right = side === "right";
const cwd = right ? process.env.OAR_PEER_DIR : process.env.OAR_HOST_DEATH_DIR;
const report = right ? process.env.OAR_PEER_REPORT : process.env.OAR_FIXTURE_PIDS;
const placement = right ? "acp" : process.env.OAR_HOST_DEATH_PLACEMENT;
assert.ok(cwd !== undefined && report !== undefined && placement !== undefined);
process.chdir(cwd);
process.env.OAR_FIXTURE_PIDS = report;
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) { process.env[key] = cwd; }

async function barrier(file: string): Promise<void> {
  assert.ok(await eventually(() => existsSync(file), 90_000), `Timed out waiting for ${file}`);
}

// Exercise the interval before the first OAR import, outside the session's
// own process registry. The child has no reference keeping this worker up.
const early = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
  detached: true, stdio: "ignore", windowsHide: true,
});
assert.ok(early.pid !== undefined);
early.unref();
writeProcessReport("early.json", early.pid);
writeProcessReport("worker.json", process.pid);
const { open } = await import("./session.js");
const session = await open(placement, cwd, !right && process.env.OAR_BACKGROUND === "1");
await writeFile("ready", "");

if (right) {
  await barrier("prompt");
  assert.ok(session.verifyTurn !== undefined);
  await session.verifyTurn();
  await writeFile("answered", "");
}
await barrier("stop");
if (existsSync("abrupt")) {
  await writeFile("crashing", "");
  process.kill(process.pid, "SIGKILL");
  assert.fail("the abrupt stop returned");
}
await session.dispose();
await writeFile("disposed", "");
