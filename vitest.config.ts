import { configDefaults, defineConfig } from "vitest/config";
import { selectedPiRpcVendorGroupFiles } from "./sea-trial/pi-rpc-vendor-groups.js";

export function vitestFileSelection(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { include: string[]; exclude: string[] } {
  const vendorGroupFiles = selectedPiRpcVendorGroupFiles(env.OAR_PI_RPC_VENDOR_GROUP);
  return {
    include: vendorGroupFiles ?? [
      "tests/**/*.test.ts",
      "sea-trial/vendor/*.test.ts",
    ],
    // The full check enables the scripted community unit tests on every platform.
    // Vendor files (*.vendor.test.ts) skip unless OAR_TEST names their backend; exclude them when OAR_TEST is unset.
    exclude: [
      ...configDefaults.exclude,
      ...(env.npm_lifecycle_event !== "check" && env.OAR_COMMUNITY_TESTS === undefined ? ["tests/community/**"] : []),
      ...(env.OAR_TEST === undefined && vendorGroupFiles === undefined ? ["sea-trial/vendor/*.vendor.test.ts"] : []),
    ],
  };
}

const selection = vitestFileSelection();

export default defineConfig({
  test: {
    globalSetup: ["./sea-trial/global-setup.ts"],
    include: selection.include,
    exclude: selection.exclude,
    // Cold Windows runners: one powershell resolution is allowed up to 15s,
    // which does not fit vitest's 5s default (flaked in CI run 32615946478).
    testTimeout: 30_000,
    // Vendor runs may name their runtime's own credentials and homes.
    ...(process.env.OAR_TEST === undefined ? { setupFiles: ["./tests/fixtures/own-environment.ts"] } : {}),
    ...(process.env.OAR_TEST === "pi-rpc-aimock" && process.env.OAR_PI_RPC_DIAGNOSTICS !== undefined ? {
      reporters: ["default", "./sea-trial/pi-rpc-progress.ts"],
      setupFiles: ["./sea-trial/pi-rpc-stderr.ts"],
    } : {}),
    update: process.env.CI === undefined ? "all" : "none",
  },
});
