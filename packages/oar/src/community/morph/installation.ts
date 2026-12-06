import type { InstallationProbe } from "../../contracts/installation.js";
import { assertRan } from "../../shared/executable/diagnostics.js";
import { runExecutable } from "../../shared/executable/index.js";
import { createProbeTimeoutBudget, stepProbeTimeoutMs } from "../../shared/installation-timeout.js";
import { executableInstallation } from "../../shared/installation.js";
import { refuseReaderEnvironment } from "../../shared/refuse-environment.js";

const executable = executableInstallation("OAR_MORPH_BIN", "morph", ["mistermorph"]);

/** `morph` rejects `--version`; its version is the `version` subcommand's "morph <version>" line. */
export const morphInstallation: InstallationProbe = async (options = {}) => {
  refuseReaderEnvironment(options.env, "morph discovery uses the host environment of its shared Console, without a per-reader overlay");
  const budget = createProbeTimeoutBudget(options.timeoutMs);
  const snapshot = await executable(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs });
  if (snapshot.kind !== "available" || snapshot.via !== "executable" || snapshot.version !== undefined) {
    return snapshot;
  }
  const versionContext = `Failed to run ${snapshot.command} version`;
  const timeoutMs = stepProbeTimeoutMs(10_000, budget, versionContext);
  const result = await runExecutable(snapshot.command, ["version"], timeoutMs === undefined ? undefined : { timeoutMs });
  assertRan(result, versionContext);
  const version = result.ok ? /^(?:morph|mistermorph)\s+(\S+)/mu.exec(result.stdout)?.[1] : undefined;
  return version === undefined ? snapshot : { ...snapshot, version };
};
