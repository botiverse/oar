import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { minimaxCodeInstall, minimaxCodeInstallPlan } from "./install.js";
import { minimaxCodeInstallation } from "./installation.js";
import { minimaxCodeRefusedSessionOptions } from "./options.js";

/**
 * MiniMax Code's mark, `assets/brands/minimax-code.svg` (see
 * `assets/brands/NOTICE.md`), inline so a host shows it without a file read. It
 * carries its own white tile, so one asset serves both themes.
 */
const minimaxCodeBrand: RuntimeBrand = {
  name: "MiniMax Code",
  icon: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#FFFFFF" />
  <path fill="#000000" d="M14 22 L32 12 L50 22 V42 L32 52 L14 42 Z M22 30 L32 24 L42 30 V38 L32 44 L22 38 Z"/>
</svg>
`)}`,
};

/** A MiniMax Code runtime: its probe, installer and refusals are always there. */
export type MiniMaxCodeRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "refusedSessionOptions">>;

/**
 * MiniMax Code, driven through its ACP server (`mcode acp`, docs/runtimes/minimax-code.md).
 * A community runtime: not in the built-in `runtimes` registry; a host adds
 * it with `createRuntimeRegistry([...defaultRuntimes.list(), createMiniMaxCodeRuntime()])`.
 */
export function createMiniMaxCodeRuntime(): MiniMaxCodeRuntime {
  return defineRedactedRuntime({
    id: "minimax-code",
    sessionCapabilities: () => ({ taskEventTypes: [], steer: false, stopTask: false }),
    manualCompaction: { kind: "unsupported", reason: "MiniMax Code has no OAR-verified compaction command." },
    brand: minimaxCodeBrand,
    installation: minimaxCodeInstallation,
    installPlan: minimaxCodeInstallPlan,
    install: minimaxCodeInstall,
    session: onFirstCall(async () => {
      const { minimaxCodeSession } = await import("./session.js");
      return minimaxCodeSession;
    }),
    refusedSessionOptions: minimaxCodeRefusedSessionOptions,
  }, { execution: "process" });
}
