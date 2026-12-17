import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

interface Identity { readonly pid: number; readonly start: string }

export default function startupMilestones(failure: string) {
  const directory = path.resolve("oar-trial-run", "codex-startup-cleanup");
  mkdirSync(directory, { recursive: true });
  const label = failure.replaceAll(/[^a-zA-Z0-9.-]/gu, "-");
  const file = path.join(directory, `${label}-${randomUUID()}.jsonl`);
  const started = performance.now();
  let count = 0;
  return {
    file,
    mark(event: string, identity?: Identity): void {
      if (count >= 64) { return; }
      count += 1;
      appendFileSync(file, `${JSON.stringify({ atMs: performance.now() - started, event, failure, ...identity })}\n`, { mode: 0o600 });
    },
    events(): unknown[] {
      return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line): unknown => JSON.parse(line));
    },
  };
}
