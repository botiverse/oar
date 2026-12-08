import { spawn } from "node:child_process";
import { once } from "node:events";
import type { readdir as Readdir, readFile as ReadFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { captureProcess, fixtureIdentityPath, reportedProcess, signalFixture, type ProcessIdentity } from "./fixtures/process-tree.js";
import { processTreeResources } from "../packages/oar/src/shared/executable/process-resources.js";

/*
 * The Linux reader's failure rules (process-resources.ts): a process gone
 * between the listing and its read is skipped; any other failure (EMFILE on a
 * low `ulimit -n`) fails the whole reading rather than giving a short count.
 * At most 64 stat files are open at once, and concurrent callers share one
 * read. `node:fs/promises` is wrapped so a test can fail one path and watch
 * how many reads are open.
 */

const fs = vi.hoisted(() => ({
  fail: new Map<string, string>(),
  pending: new Set<Promise<void>>(),
  open: 0,
  peak: 0,
  listings: 0,
  enter(): () => void {
    this.open += 1;
    this.peak = Math.max(this.peak, this.open);
    const settled = Promise.withResolvers<void>();
    this.pending.add(settled.promise);
    return (): void => {
      this.open -= 1;
      this.pending.delete(settled.promise);
      settled.resolve();
    };
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<{ readonly readdir: typeof Readdir; readonly readFile: typeof ReadFile }>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      fs.listings += 1;
      return actual.readdir(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const file = typeof args[0] === "string" ? args[0] : "";
      const code = fs.fail.get(file);
      const leave = fs.enter();
      try {
        if (code !== undefined) {
          throw Object.assign(new Error(`${code}: ${file}`), { code });
        }
        return await actual.readFile(...args);
      } finally {
        leave();
      }
    },
  };
});

const linux = process.platform === "linux";
let child: ReturnType<typeof spawn> | null = null;

const owned: ProcessIdentity[] = [];

beforeEach(async () => {
  Object.assign(fs, { open: 0, peak: 0, listings: 0 });
  fs.fail.clear();
  // A runtime stand-in leading its own group, with one child in it.
  child = spawn(process.execPath, ["-e", String.raw`
    const kept = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    kept.once("spawn", () => { console.log(JSON.stringify(require(${JSON.stringify(fixtureIdentityPath)}).captureProcess(kept.pid))); });
    setTimeout(() => {}, 60000);
  `], { stdio: ["ignore", "pipe", "ignore"], detached: true });
  if (child.pid !== undefined) { owned.push(captureProcess(child.pid)); }
});

afterEach(async () => {
  await Promise.all(fs.pending);
  for (const identity of owned.splice(0)) { signalFixture(identity); }
});

async function tree(): Promise<{ readonly root: number; readonly kept: number }> {
  const reported: unknown[] = await once(child?.stdout ?? process.stdin, "data");
  const kept = reportedProcess(JSON.parse(String(reported[0])));
  owned.push(kept);
  return { root: child?.pid ?? 0, kept: kept.pid };
}

test.skipIf(!linux)("a process gone between the listing and its read is skipped", async () => {
  const { root, kept } = await tree();
  fs.fail.set(`/proc/${String(kept)}/stat`, "ENOENT");
  expect(await processTreeResources(root, "linux")).toMatchObject({ processes: 1 });
});

test.skipIf(!linux)("any other failure gives no reading, not a short count", async () => {
  const { root, kept } = await tree();
  fs.fail.set(`/proc/${String(kept)}/stat`, "EMFILE");
  expect(await processTreeResources(root, "linux")).toBeNull();
});

test.skipIf(!linux)("at most 64 stat files are open at once, and concurrent callers share one read", async () => {
  const { root } = await tree();
  const readings = await Promise.all(Array.from({ length: 5 }, async () => processTreeResources(root, "linux")));
  expect(readings.map((reading) => reading?.processes)).toEqual([2, 2, 2, 2, 2]);
  expect(fs.listings).toBe(1);
  expect(fs.peak).toBeGreaterThan(0);
  expect(fs.peak).toBeLessThanOrEqual(64);
  // The shared read is forgotten once it settles: a later call reads again.
  await processTreeResources(root, "linux");
  expect(fs.listings).toBe(2);
});
