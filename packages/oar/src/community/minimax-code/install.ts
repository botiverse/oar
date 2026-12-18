import { planInstaller } from "../../shared/install.js";
import { npmInstallPlan, type NpmInstallMethod } from "../../shared/install-npm.js";
import { minimaxCodeInstallation } from "./installation.js";

/** The documented npm route for the CLI; the installer script is the other documented route (see docs/runtimes/minimax-code.md). */
export const minimaxCodeInstallMethod: NpmInstallMethod = {
  packageName: "@minimax-ai/code",
  source: "https://agent.minimax.io/docs/cli/quick-start",
  nodePolicy: {
    lines: [{ major: 22, min: "22.19.0" }, { min: "24.0.0", maxExclusive: "27.0.0" }],
    required: ">=22.19.0 <23.0.0 || >=24.0.0 <27.0.0",
  },
};

export const minimaxCodeInstallPlan = npmInstallPlan(minimaxCodeInstallMethod);
export const minimaxCodeInstall = planInstaller(minimaxCodeInstallation, minimaxCodeInstallPlan);
