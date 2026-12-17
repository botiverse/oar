import type { miniMaxCodeLogin } from "./login.js";
import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { minimaxCodeInstall, minimaxCodeInstallPlan } from "./install.js";
import { minimaxCodeInstallation } from "./installation.js";
import { minimaxCodeRefusedSessionOptions } from "./options.js";

const minimaxCodeBrand: RuntimeBrand = {
  name: "MiniMax Code",
  icon: null,
};

/** A MiniMax Code runtime: its probe, installer and refusals are always there. */
export type MiniMaxCodeRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "listModels" | "accountUsage" | "refusedSessionOptions">> & { readonly login: typeof miniMaxCodeLogin };

/**
 * MiniMax Code, driven through its ACP server (`mcode acp`, docs/runtimes/minimax-code.md).
 * A community runtime: not in the built-in `runtimes` registry; a host adds
 * it with `createRuntimeRegistry([...defaultRuntimes.list(), createMiniMaxCodeRuntime()])`.
 */
export function createMiniMaxCodeRuntime(): MiniMaxCodeRuntime {
  return defineRedactedRuntime({
    id: "minimax-code",
    sessionCapabilities: () => ({ taskEventTypes: [], steer: false, stopTask: false }),
    resumedSessionOptions: { appendSystemPrompt: { provided: "immediate", omitted: "default" } },
    manualCompaction: { kind: "unsupported", reason: "MiniMax Code has no OAR-verified compaction command." },
    brand: minimaxCodeBrand,
    installation: minimaxCodeInstallation,
    installPlan: minimaxCodeInstallPlan,
    install: minimaxCodeInstall,
    login: onFirstCall(async () => { const { miniMaxCodeLogin } = await import("./login.js"); return miniMaxCodeLogin; }),
    accountUsage: onFirstCall(async () => { const { miniMaxCodeAccountUsage } = await import("./account-usage.js"); return miniMaxCodeAccountUsage; }),
    listModels: onFirstCall(async () => {
      const { miniMaxCodeListModels } = await import("./list-models.js");
      return miniMaxCodeListModels;
    }),
    session: onFirstCall(async () => {
      const { minimaxCodeSession } = await import("./session.js");
      return minimaxCodeSession;
    }),
    refusedSessionOptions: minimaxCodeRefusedSessionOptions,
  }, { execution: "process" });
}
