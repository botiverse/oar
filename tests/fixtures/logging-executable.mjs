import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const command = process.env.OAR_WRAPPED_COMMAND;
const log = process.env.OAR_WRAPPED_LOG;
if (command === undefined || log === undefined) { process.exit(2); }
const result = spawnSync(command, process.argv.slice(2), {
  encoding: "utf8",
  env: process.env,
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
});
const stdout = result.stdout ?? "";
const stderr = result.stderr ?? "";
appendFileSync(log, `${JSON.stringify({
  args: process.argv.slice(2),
  status: result.status,
  signal: result.signal,
  stdout: stdout.slice(0, 65_536),
  stderr: stderr.slice(0, 65_536),
  stdoutTruncated: stdout.length > 65_536,
  stderrTruncated: stderr.length > 65_536,
})}\n`);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exit(result.status ?? 1);
