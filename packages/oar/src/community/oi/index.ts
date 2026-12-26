import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { oiInstall, oiInstallPlan } from "./install.js";
import { oiInstallation } from "./installation.js";
import { oiApprovalRefusal, oiRefusedSessionOptions } from "./options.js";

const oiBrand: RuntimeBrand = {
  name: "oi",
  icon: null,
};

/** An oi runtime: its probe, installer and refusals are always there. */
export type OiRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "refusedSessionOptions">>;

/**
 * oi, driven through its ACP agent (`oi rpc`, docs/runtimes/oi.md). A
 * community runtime: not in the built-in `runtimes` registry; a host adds it
 * with `createRuntimeRegistry([...defaultRuntimes.list(), createOiRuntime()])`.
 */
export function createOiRuntime(): OiRuntime {
  return defineRedactedRuntime({
    id: "oi",
    sessionCapabilities: installation => ({
      taskEventTypes: [], steer: false, stopTask: false,
      refusedSessionOptions: oiApprovalRefusal(installation),
    }),
    manualCompaction: { kind: "unsupported", reason: "oi compacts on a /compact prompt, but answers it like any prompt and sends no compaction marker OAR could settle on; not wired yet." },
    brand: oiBrand,
    installation: oiInstallation,
    installPlan: oiInstallPlan,
    install: oiInstall,
    session: onFirstCall(async () => {
      const { oiSession } = await import("./session.js");
      return oiSession;
    }),
    refusedSessionOptions: oiRefusedSessionOptions,
  }, { execution: "process" });
}
