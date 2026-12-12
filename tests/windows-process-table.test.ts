import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { observeProcessTableOnce } from "../packages/oar/src/shared/executable/process-table-async.js";
import { observeProcessTable, parseProcessWindows, type ProcessTableRead } from "../packages/oar/src/shared/executable/process-tree.js";
import { WINDOWS_PROCESS_TABLE_SCRIPT } from "../packages/oar/src/shared/executable/windows-process-table.js";

// The reader before #1396: Get-CimInstance, Select-Object and ConvertTo-Json.
// Identities are PID plus this Started string, so the faster reader must give
// every process the same one.
const CIM_SCRIPT = "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{Name='Started';Expression={if ($null -ne $_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') }}} | ConvertTo-Json -Compress";

test("the Windows reader script carries no double quote for argument quoting to escape", () => {
  expect(WINDOWS_PROCESS_TABLE_SCRIPT).not.toContain("\"");
});

/** Processes may start or exit between reads; every one both reads saw must match. */
function expectSameIdentities(read: ProcessTableRead, cim: ProcessTableRead): void {
  expect(read.table.get(process.pid)).toEqual(cim.table.get(process.pid));
  const shared = [...cim.table.keys()].filter(pid => read.table.has(pid));
  expect(shared.length).toBeGreaterThan(10);
  for (const pid of shared) { expect(read.table.get(pid)).toEqual(cim.table.get(pid)); }
}

test.runIf(process.platform === "win32")("both Windows readers give every process the identity Get-CimInstance gives it", async () => {
  const cim = parseProcessWindows(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", CIM_SCRIPT], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  }));
  const sync = observeProcessTable("windows");
  const async = await observeProcessTableOnce("windows");
  if (!sync.ok || !async.ok) { throw new Error(JSON.stringify({ sync, async })); }
  expectSameIdentities(sync, cim);
  expectSameIdentities(async, cim);
}, 60_000);
