import { planInstaller } from "../../shared/install.js";
import { npmInstallPlan, type NpmInstallMethod } from "../../shared/install-npm.js";
import { minimaxCodeInstallation } from "./installation.js";

/** The documented npm route for the CLI; the installer script is the other documented route (see docs/runtimes/minimax-code.md). */
export const minimaxCodeInstallMethod: NpmInstallMethod = {
  packageName: "@minimax-ai/code",
  source: "https://agent.minimax.io/docs/cli/quick-start",
};

export const minimaxCodeInstallPlan = npmInstallPlan(minimaxCodeInstallMethod);
export const minimaxCodeInstall = planInstaller(minimaxCodeInstallation, minimaxCodeInstallPlan);
