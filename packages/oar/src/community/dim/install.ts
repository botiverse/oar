import { planInstaller } from "../../shared/install.js";
import { npmInstallPlan, type NpmInstallMethod } from "../../shared/install-npm.js";
import { dimInstallation } from "./installation.js";

/** The documented install of the Rust alpha; its `latest` dist-tag is the alpha and its only bin is `dima`. */
export const dimInstallMethod: NpmInstallMethod = {
  packageName: "dimcode-alpha",
  source: "https://github.com/arcships/dim#install",
  nodePolicy: {
    lines: [{ major: 22, min: "22.19.0" }, { min: "23.11.0" }],
    required: "^22.19.0 || >=23.11.0",
  },
};

export const dimInstallPlan = npmInstallPlan(dimInstallMethod);
export const dimInstall = planInstaller(dimInstallation, dimInstallPlan);
