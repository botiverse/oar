import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { bubInstall, bubInstallPlan } from "./install.js";
import { bubInstallation } from "./installation.js";
import { bubRefusedSessionOptions } from "./options.js";

const bubBrand: RuntimeBrand = {
  name: "Bub",
  icon: null,
};

/** A bub runtime: its probe, installer and refusals are always there. */
export type BubRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "refusedSessionOptions">>;

/**
 * Bub, driven through its ACP server plugin (`bub acp`, docs/runtimes/bub.md).
 * A community runtime: not in the built-in `runtimes` registry; a host adds
 * it with `createRuntimeRegistry([...defaultRuntimes.list(), createBubRuntime()])`.
 */
export function createBubRuntime(): BubRuntime {
  return defineRedactedRuntime({
    id: "bub",
    sessionCapabilities: () => ({ taskEventTypes: [], steer: false, stopTask: false }),
    manualCompaction: { kind: "unsupported", reason: "Bub compacts with its tape.handoff tool; OAR has no verified command that starts it." },
    brand: bubBrand,
    installation: bubInstallation,
    installPlan: bubInstallPlan,
    install: bubInstall,
    session: onFirstCall(async () => {
      const { bubSession } = await import("./session.js");
      return bubSession;
    }),
    refusedSessionOptions: bubRefusedSessionOptions,
  }, { execution: "process" });
}
