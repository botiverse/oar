import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { defaultRuntimes, usageOf } from "../../packages/oar/src/index.js";

const [directory, resume] = process.argv.slice(2);
if (directory === undefined || directory === "" || resume === undefined || resume === "") { throw new Error("Pass the original working directory and a disposable native Devin session ID."); }
const devin = defaultRuntimes.require("devin");
const installation = await devin.installation?.();
if (installation?.kind !== "available") { throw new Error("Devin CLI is not available."); }
const session = await devin.session(installation, { cwd: await realpath(directory), resume });
try {
  // Some versions send the opening usage_update after session/load returns.
  if (session.usage().value.acu === undefined) { await delay(10_000); }
  const live = session.usage().value.acu?.total ?? null;
  const replay = usageOf(session.records(), session.id).value.acu?.total ?? null;
  process.stdout.write(`${JSON.stringify({ live, replay })}\n`);
  if (live === null || live !== replay) { process.exitCode = 1; }
} finally {
  await session.dispose();
}
