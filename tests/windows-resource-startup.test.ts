import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("watchdog startup evidence brackets termination import before CIM and child launch", () => {
  const script = readFileSync(new URL("../sea-trial/windows-resources.ps1", import.meta.url), "utf8");
  const checkpoints = [
    "termination_import_start",
    "windows-termination.ps1",
    "termination_import_end",
    "Write-Record @{ kind = 'stage_start'",
    "Write-Sample -Startup",
    "Write-Record @{ kind = 'command_starting'", 
  ].map(marker => ({ marker, at: script.indexOf(marker) }));

  expect(checkpoints.every(point => point.at >= 0)).toBe(true);
  expect(checkpoints.map(point => point.at)).toEqual(checkpoints.map(point => point.at).toSorted((left, right) => left - right));
});
