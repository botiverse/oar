import { piRpcTestOptions } from "../../harness/pi-rpc.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { AvailableInstallation } from "../../../packages/oar/src/contracts/installation.js";
import { createPiRuntime } from "../../../packages/oar/src/runtimes/pi/index.js";
import type { PiRuntimeOptions } from "../../../packages/oar/src/runtimes/pi/options.js";
import { versionAtLeast } from "../../../packages/oar/src/shared/update.js";

/** The same public-contract checks exercise both bundled Pi execution locations. */
export const piRpc = process.env.OAR_TEST === "pi-rpc-aimock";
export const isPiBackend = piRpc || process.env.OAR_TEST === "pi-aimock";
const piOptions: PiRuntimeOptions = piRpc ? piRpcTestOptions() : { execution: "in-process" };
export const piTestRuntime = createPiRuntime(piOptions);
export const piInstallation = piTestRuntime.installation;
export const piTestInstallation: AvailableInstallation = piOptions.command === undefined
  ? { kind: "available", via: "bundled" }
  : { kind: "available", via: "executable", command: piOptions.command };
export const piSession = piTestRuntime.session;

/** Whether the Pi under test, bundled or external, is `floor` or later: vendor cases gate on the release that changed a behavior. */
export async function piAtLeast(floor: string): Promise<boolean> {
  if (piOptions.command === undefined) { return versionAtLeast(VERSION, floor); }
  const installation = await piInstallation();
  assert.ok(installation.kind === "available" && installation.via === "executable" && installation.version !== undefined);
  return versionAtLeast(installation.version, floor);
}

/** POSIX resolves symlinks in process.cwd(); Windows can retain junctions and short paths. */
export function piChildCwd(cwd: string): string {
  return execFileSync(process.execPath, ["-e", "process.stdout.write(process.cwd())"], { cwd, encoding: "utf8" });
}
