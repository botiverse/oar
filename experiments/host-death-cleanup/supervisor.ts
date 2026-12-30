import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eventually, reportedProcess, type ProcessIdentity, type TreeProbe } from "../../tests/fixtures/process-tree.js";

export const cwd = fileURLToPath(new URL("../../", import.meta.url));

export function has(probe: TreeProbe, name: string): boolean {
  return existsSync(path.join(probe.dir, name));
}

export async function send(probe: TreeProbe, name: string): Promise<void> {
  await writeFile(path.join(probe.dir, name), "", { flag: "wx" });
}

export function identity(probe: TreeProbe, name: string): ProcessIdentity {
  const data = readFileSync(path.join(probe.dir, name), "utf8");
  return reportedProcess(JSON.parse(data));
}

export interface Supervisor {
  readonly stopped: () => boolean;
  lines(): string[];
  command(line: "stop" | "stop-short" | "replace" | `replace ${string}` | null): void;
  wait(check: () => boolean, withinMs?: number): Promise<void>;
  finish(): Promise<number | null>;
  kill(): Promise<void>;
  close(): Promise<void>;
  report(): string;
}

export function supervise(exe: string, mode: "desktop" | "pair" | "enclosed-pair" | "shutdown", env: NodeJS.ProcessEnv): Supervisor {
  const child = spawn(exe, [mode, process.execPath], {
    cwd, env, stdio: [mode === "shutdown" ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, timeout: 110_000,
  });
  const closed = Promise.withResolvers<number | null>();
  let out = "";
  let errors = "";
  assert.ok(child.stdout !== null && child.stderr !== null);
  child.stdout.setEncoding("utf8").on("data", (text: string) => { out += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { errors += text; });
  child.once("error", error => { errors += error.message; });
  child.stdin?.on("error", error => { errors += error.message; });
  child.once("close", code => { closed.resolve(code); });
  const stopped = (): boolean => errors !== "" || child.exitCode !== null || child.signalCode !== null;
  return {
    stopped,
    lines: () => out.trim().split(/\r?\n/u),
    command(line) {
      assert.equal(mode, "shutdown");
      assert.ok(child.stdin !== null);
      if (line === null) { child.stdin.end(); }
      else { child.stdin.write(`${line}\n`); }
    },
    async wait(check: () => boolean, withinMs = 20_000) {
      assert.ok(await eventually(() => check() || stopped(), withinMs) && !stopped(), "barrier not reached");
    },
    async finish() {
      const code = await closed.promise;
      assert.equal(errors, "");
      return code;
    },
    async kill() {
      assert.ok(child.kill("SIGKILL"));
      await closed.promise;
      assert.equal(child.signalCode, "SIGKILL");
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); }
      await closed.promise;
    },
    report: () => [out.trim(), errors.trim()].filter(Boolean).join(" "),
  };
}
