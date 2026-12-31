import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  PI_RPC_VENDOR_GROUPS,
  parsePiRpcVendorGroup,
  piRpcVendorGroup,
  piRpcVendorGroupFiles,
  selectedPiRpcVendorGroupFiles,
} from "../sea-trial/pi-rpc-vendor-groups.js";
import { vitestFileSelection } from "../vitest.config.js";

const pwsh = process.platform === "win32" ? "pwsh.exe" : process.env.OAR_TEST_PWSH_PATH;

test("Pi RPC vendor groups exhaustively and disjointly partition sea-trial/vendor/*.test.ts", () => {
  const expectedAll = readdirSync("sea-trial/vendor", { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `sea-trial/vendor/${entry.name}`)
    .toSorted();
  const groups = PI_RPC_VENDOR_GROUPS.map((group) => piRpcVendorGroupFiles(group));
  expect(groups.every((files) => files.length > 0 && JSON.stringify(files) === JSON.stringify(files.toSorted()))).toBe(true);
  const combined = groups.flat();
  expect(new Set(combined).size).toBe(combined.length);
  expect(combined.toSorted()).toEqual(expectedAll);
});

test.each([
  ["pi-rpc.vendor.test.ts", "rpc"],
  ["pi-rpc-mcp-overlap.vendor.test.ts", "rpc"],
  ["pi.vendor.test.ts", "pi"],
  ["pi-mcp-tools.vendor.test.ts", "pi"],
  ["PI-Theme.vendor.test.ts", "pi"],
  ["claude-mcp-config.vendor.test.ts", "mcp"],
  ["serve-mcp-tools.vendor.test.ts", "mcp"],
  ["omp-denied-tools.vendor.test.ts", "shared"],
  ["abort-fallback.vendor.test.ts", "shared"],
])("piRpcVendorGroup(%s) -> %s", (fileName, expected) => {
  expect(piRpcVendorGroup(fileName)).toBe(expected);
});

test("group parsing and empty-directory guards fail closed", () => {
  expect(selectedPiRpcVendorGroupFiles(undefined)).toBeUndefined();
  expect(selectedPiRpcVendorGroupFiles("")).toBeUndefined();
  expect(() => parsePiRpcVendorGroup("other")).toThrow(/Unknown Pi RPC vendor group/u);
  expect(() => selectedPiRpcVendorGroupFiles("other")).toThrow(/Unknown Pi RPC vendor group/u);

  const emptyDir = mkdtempSync(path.join(tmpdir(), "oar-empty-vendor-"));
  try {
    expect(() => piRpcVendorGroupFiles("shared", emptyDir)).toThrow("No vendor files in group shared");
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("vitestFileSelection narrows test.include to the requested vendor group without excluding *.vendor.test.ts", () => {
  const defaultSelection = vitestFileSelection({});
  expect(defaultSelection.include).toEqual(["tests/**/*.test.ts", "sea-trial/vendor/*.test.ts"]);
  expect(defaultSelection.exclude).toContain("sea-trial/vendor/*.vendor.test.ts");

  for (const group of PI_RPC_VENDOR_GROUPS) {
    const selected = vitestFileSelection({ OAR_PI_RPC_VENDOR_GROUP: group });
    expect(selected.include).toEqual(piRpcVendorGroupFiles(group));
    expect(selected.exclude).not.toContain("sea-trial/vendor/*.vendor.test.ts");
  }
});

test("CLI entry point prints the exact group file list", () => {
  for (const group of PI_RPC_VENDOR_GROUPS) {
    const result = spawnSync(process.execPath, ["sea-trial/pi-rpc-vendor-groups.ts", group], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/u)).toEqual(piRpcVendorGroupFiles(group));
  }
  const invalid = spawnSync(process.execPath, ["sea-trial/pi-rpc-vendor-groups.ts", "nope"], { encoding: "utf8" });
  expect(invalid.status).not.toBe(0);
});

test("windows-pi-vendor.ps1 delegates group selection via OAR_PI_RPC_VENDOR_GROUP with an O(1) command line", () => {
  const script = readFileSync("sea-trial/windows-pi-vendor.ps1", "utf8");
  expect(script).toContain("pi-rpc-vendor-groups.ts");
  expect(script).toContain("$env:OAR_PI_RPC_VENDOR_GROUP = $Group");
  expect(script).toContain('$command = \'pnpm vitest run 2>&1 | Tee-Object -FilePath "$env:OAR_PI_RPC_DIAGNOSTICS/vitest.log"\'');
  expect(script).not.toMatch(/\$command\s*=.*(?:\$files|\$arguments)/u);
});

test.skipIf(pwsh === undefined)("windows-pi-vendor.ps1 -ListOnly matches piRpcVendorGroupFiles across all groups", () => {
  for (const group of PI_RPC_VENDOR_GROUPS) {
    const result = spawnSync(
      pwsh ?? "pwsh",
      ["-NoProfile", "-NonInteractive", "-File", "sea-trial/windows-pi-vendor.ps1", "-Group", group, "-ListOnly"],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/u)).toEqual(piRpcVendorGroupFiles(group));
  }
});
