import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { fxInstall, fxInstallPlan } from "./install.js";
import { fxInstallation } from "./installation.js";
import { fxRefusedSessionOptions } from "./options.js";

const fxBrand: RuntimeBrand = {
  name: "fx",
  icon: null,
};

/** An fx runtime: its probe, installer and refusals are always there. */
export type FxRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "refusedSessionOptions">>;

/**
 * fx (Vercel Labs), driven through its ACP server (`fx acp`, docs/runtimes/fx.md).
 * A community runtime: not in the built-in `runtimes` registry; a host adds
 * it with `createRuntimeRegistry([...defaultRuntimes.list(), createFxRuntime()])`.
 */
export function createFxRuntime(): FxRuntime {
  return defineRedactedRuntime({
    id: "fx",
    sessionCapabilities: () => ({ taskEventTypes: [], steer: true, stopTask: false }),
    manualCompaction: { kind: "unsupported", reason: "fx compacts on a /compact prompt, but answers it like any prompt and sends no compaction marker OAR could settle on; not wired yet." },
    brand: fxBrand,
    installation: fxInstallation,
    installPlan: fxInstallPlan,
    install: fxInstall,
    session: onFirstCall(async () => {
      const { fxSession } = await import("./session.js");
      return fxSession;
    }),
    refusedSessionOptions: fxRefusedSessionOptions,
  }, { execution: "process" });
}
