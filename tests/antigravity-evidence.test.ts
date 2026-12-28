/* oxlint-disable eslint/max-statements -- One fixture writes the native log layout and checks each sanitized field. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { readAntigravityNativeLogs, sanitizeAntigravityLog } from "../sea-trial/vendor/support/antigravity-mcp-evidence.js";

let directory = "";
afterEach(async () => {
  if (directory !== "") { await rm(directory, { recursive: true, force: true }); }
  directory = "";
});

test("native log evidence keeps the newest bounded logs and additional crash logs, sanitized", async () => {
  directory = await mkdtemp(path.join(tmpdir(), "oar-agy-evidence-"));
  const geminiHome = path.join(directory, ".gemini");
  const logDirectory = path.join(geminiHome, "antigravity-cli", "log");
  await mkdir(logDirectory, { recursive: true });
  await writeFile(path.join(logDirectory, "acp-front-1.log"), "I1224 00:00:00 old\n");
  await writeFile(path.join(logDirectory, "acp-worker-2.log"), "I1224 00:00:00 worker\n");
  await writeFile(path.join(logDirectory, "native-3.log"), "I1224 00:00:00 native\n");
  await writeFile(path.join(logDirectory, "acp-front-4.log"), [
    "I1224 00:00:00 front",
    `path=${directory}/project`,
    "I1224 00:00:01 token=synthetic-secret",
    "I1224 00:00:02 request https://example.test/path",
    "done",
    "",
  ].join("\n"));
  await writeFile(path.join(logDirectory, "acp-worker-5.log"), "I1224 00:00:00 newest\n");
  const crash = path.join(directory, "crash-dump.log");
  await writeFile(crash, "I1224 00:00:00 crash\n".repeat(40_000));
  const sanitize = (text: string): string => sanitizeAntigravityLog(text, [directory], ["synthetic-secret"]);

  const logs = await readAntigravityNativeLogs(geminiHome, sanitize, [crash, path.join(directory, "missing-crash.log")]);
  expect(logs.readable).toBe(true);
  expect(logs.omitted).toBe(1);
  expect(logs.files.map(entry => [entry.label, entry.kind, entry.error])).toEqual([
    ["native-0.log", "native", undefined],
    ["native-1.log", "worker", undefined],
    ["native-2.log", "worker", undefined],
    ["native-3.log", "front", undefined],
    ["crash-0.log", "crash", undefined],
    ["crash-1.log", "crash", "unavailable"],
  ]);
  expect(logs.files[3]?.text).toContain("[credential-bearing log entry omitted]");
  expect(logs.files[3]?.text).toContain("path=<local-path>");
  expect(logs.files[3]?.text).toContain("request <url>");
  expect(logs.files[3]?.text).not.toContain("synthetic-secret");
  expect(logs.files[4]?.truncated).toBe(true);
  expect(logs.files[4]?.sourceBytes).toBeGreaterThan(512 * 1024);

  expect(await readAntigravityNativeLogs(path.join(directory, "no-gemini"), sanitize)).toEqual({ readable: false, omitted: 0, files: [] });
});
