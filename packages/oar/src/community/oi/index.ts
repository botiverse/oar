import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { oiInstall, oiInstallPlan } from "./install.js";
import { oiInstallation } from "./installation.js";
import { oiApprovalRefusal, oiRefusedSessionOptions } from "./options.js";

/**
 * oi's icon, `assets/brands/oi.svg` (see `assets/brands/NOTICE.md`), inline so
 * a host shows it without a file read. It carries its own dark tile, so one
 * asset serves both themes.
 */
const oiBrand: RuntimeBrand = {
  name: "oi",
  icon: `data:image/svg+xml,${encodeURIComponent("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\">\n  <rect width=\"64\" height=\"64\" rx=\"14\" fill=\"#0e0e0c\"/>\n  <g transform=\"translate(10 -8) scale(0.31)\">\n    <circle cx=\"50\" cy=\"150\" r=\"36\" fill=\"none\" stroke=\"#e9e6de\" stroke-width=\"28\"/>\n    <rect x=\"114\" y=\"100\" width=\"28\" height=\"100\" fill=\"#e9e6de\"/>\n    <circle cx=\"128\" cy=\"72\" r=\"14\" fill=\"#e8361e\"/>\n  </g>\n</svg>\n")}`,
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
