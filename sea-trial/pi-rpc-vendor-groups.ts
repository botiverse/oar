import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";

export type PiRpcVendorGroup = "rpc" | "pi" | "mcp" | "shared";

export const PI_RPC_VENDOR_GROUPS: readonly PiRpcVendorGroup[] = ["rpc", "pi", "mcp", "shared"];

/**
 * Partition every sea-trial/vendor/*.test.ts file into four disjoint groups
 * without maintaining a static allowlist that could silently omit new shared
 * Pi RPC contract tests.
 */
export function piRpcVendorGroup(fileName: string): PiRpcVendorGroup {
  const lower = fileName.toLowerCase();
  if (lower.startsWith("pi-rpc")) { return "rpc"; }
  if (lower.startsWith("pi-") || lower === "pi.vendor.test.ts") { return "pi"; }
  if (lower.includes("mcp")) { return "mcp"; }
  return "shared";
}

export function parsePiRpcVendorGroup(value: string): PiRpcVendorGroup {
  if (value === "rpc" || value === "pi" || value === "mcp" || value === "shared") {
    return value;
  }
  throw new Error(`Unknown Pi RPC vendor group ${JSON.stringify(value)}; expected one of: ${PI_RPC_VENDOR_GROUPS.join(", ")}`);
}

export function piRpcVendorGroupFiles(
  group: PiRpcVendorGroup,
  vendorDir = path.resolve(import.meta.dirname, "vendor"),
): string[] {
  const files = readdirSync(vendorDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts") && piRpcVendorGroup(entry.name) === group)
    .map((entry) => entry.name)
    .toSorted()
    .map((name) => `sea-trial/vendor/${name}`);
  if (files.length === 0) {
    throw new Error(`No vendor files in group ${group}`);
  }
  return files;
}

export function selectedPiRpcVendorGroupFiles(
  rawGroup: string | undefined,
  vendorDir?: string,
): string[] | undefined {
  if (rawGroup === undefined || rawGroup === "") {
    return undefined;
  }
  return piRpcVendorGroupFiles(parsePiRpcVendorGroup(rawGroup), vendorDir);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) { return false; }
  try {
    return realpathSync(import.meta.filename) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const group = parsePiRpcVendorGroup(process.argv[2] ?? "");
  for (const file of piRpcVendorGroupFiles(group)) {
    process.stdout.write(`${file}\n`);
  }
}
