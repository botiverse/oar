import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { CURSOR_SDK_VERSION } from "../../packages/oar/src/runtimes/cursor/sdk-version.js";

function readManifest(relativePath: string) {
  const parsed: unknown = JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
  return asRecord(parsed);
}

test("Cursor's required SDK version matches OAR's published peer dependency", () => {
  const oar = readManifest("../../packages/oar/package.json");
  expect(asRecord(oar?.dependencies)?.["@cursor/sdk"]).toBeUndefined();
  expect(asRecord(oar?.peerDependencies)?.["@cursor/sdk"]).toBe(CURSOR_SDK_VERSION);
  expect(asRecord(asRecord(oar?.peerDependenciesMeta)?.["@cursor/sdk"])?.optional).toBe(true);
  expect(asRecord(oar?.devDependencies)?.["@cursor/sdk"]).toBeUndefined();
});

test("CLI declares @cursor/sdk as an optional peer dependency matching CURSOR_SDK_VERSION", () => {
  const cli = readManifest("../../packages/cli/package.json");
  expect(asRecord(cli?.dependencies)?.["@cursor/sdk"]).toBeUndefined();
  expect(asRecord(cli?.peerDependencies)?.["@cursor/sdk"]).toBe(CURSOR_SDK_VERSION);
  expect(asRecord(asRecord(cli?.peerDependenciesMeta)?.["@cursor/sdk"])?.optional).toBe(true);
  expect(asRecord(cli?.devDependencies)?.["@cursor/sdk"]).toBeUndefined();
});
