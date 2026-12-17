/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/strict-boolean-expressions -- Standalone untyped child-process fixture. */
// oar#1580: a runtime that exits on SIGTERM at once, whose tool left its group and starts a child of its own
// only after the runtime is gone (the tool reparented), the way a detached worker forks later.
// `runtime <file>`: start the tool detached with a pipe it reads, say "tool" on stdout once the tool has
// written <file>.tool (its identity), then idle. `tool <file>`: write <file>.tool, and when the pipe from the
// runtime ends (the runtime died), start the late child at once and write its pid to <file>.late.
import { spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { captureProcess } from "./process-tree.ts";

const [mode = "", file = ""] = process.argv.slice(2);
const publish = (name, value) => { writeFileSync(`${name}.tmp`, value); renameSync(`${name}.tmp`, name); };
if (mode === "runtime") {
  const tool = spawn(process.execPath, [import.meta.filename, "tool", file], { stdio: ["pipe", "ignore", "ignore"], detached: true });
  tool.unref();
  const told = setInterval(() => {
    if (!existsSync(`${file}.tool`)) { return; }
    clearInterval(told);
    process.stdout.write("tool\n");
  }, 10);
  setInterval(() => {}, 1000);
} else {
  publish(`${file}.tool`, JSON.stringify(captureProcess(process.pid)));
  process.stdin.on("end", () => {
    // Synchronous from the runtime's death on: no table read stands between it and the late child.
    const late = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    publish(`${file}.late`, String(late.pid));
  });
  process.stdin.resume();
  setTimeout(() => { process.exit(0); }, 60_000);
}
