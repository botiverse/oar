/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-argument, typescript/no-unsafe-call -- Standalone untyped Node fixture. */
// A Codex app-server that answers a model listing and grows the agent-tree.mjs process tree.
// With OAR_FIXTURE_IGNORE_SIGTERM=1 it outlives stdin EOF and SIGTERM, so only a kill stops it.
import { createInterface } from "node:readline";

await import("./agent-tree.mjs");
const replies = {
  "model/list": { data: [{ model: "gpt-fixture", displayName: "Fixture" }], nextCursor: null },
  "config/read": { config: {} },
};
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) { return; }
  process.stdout.write(`${JSON.stringify({ id: message.id, result: replies[message.method] ?? {} })}\n`);
});
if (process.env.OAR_FIXTURE_IGNORE_SIGTERM !== "1") { lines.on("close", () => { process.exit(0); }); }
