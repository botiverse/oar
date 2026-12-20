import type { InstallationProbe } from "../../contracts/installation.js";
import type { Installer } from "../../contracts/install.js";
import { planInstaller } from "../../shared/install.js";
import { npmInstallPlan, type NpmInstallMethod } from "../../shared/install-npm.js";
import { bottegaInstallation, BOTTEGA_PACKAGE } from "./installation.js";

/** The package bottega publishes, installed globally for `bottega` on PATH; `installation` judges the result against the floor. */
export const bottegaInstallMethod: NpmInstallMethod = {
  packageName: BOTTEGA_PACKAGE,
  source: "https://www.npmjs.com/package/@botiverse/bottega",
  nodePolicy: {
    lines: [{ min: "24.0.0" }],
    required: ">=24.0.0",
  },
};

export const bottegaInstallPlan = npmInstallPlan(bottegaInstallMethod);

/** The installer for where a runtime looks for bottega: with a bottega the host carries, already installed. */
export function bottegaInstallFor(installation: InstallationProbe): Installer {
  return planInstaller(installation, bottegaInstallPlan);
}

export const bottegaInstall = bottegaInstallFor(bottegaInstallation);
