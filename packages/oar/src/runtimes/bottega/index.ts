/* oxlint-disable import/max-dependencies -- The runtime declaration imports one module per capability. */
import { runtimeBrands } from "../../brands.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { verifiedPlatforms } from "../../platforms.js";
import { onFirstCall } from "../../shared/lazy.js";
import type { Runtime } from "../../contracts/runtime.js";
import { bottegaCredentials } from "./credentials.js";
import { bottegaInstallation, bottegaInstallationFor, type BottegaChildProcess } from "./installation.js";
import { bottegaInstall, bottegaInstallFor, bottegaInstallPlan } from "./install.js";
import { bottegaRefusedSessionOptions } from "./options.js";
import { bottegaCheckUpdate } from "./update.js";
import { BOTTEGA_MINIMUM_VERSION } from "./version.js";

export type { BottegaChildProcess } from "./installation.js";

export interface BottegaRuntimeOptions {
  /**
   * How to run the bottega the host carries inside its own executable, asked
   * at each start (an upgrade may have moved the executable). With it, OAR
   * runs that bottega: no install, no other copy looked for. `OAR_BOTTEGA_BIN`
   * still comes first.
   */
  readonly carried?: () => BottegaChildProcess;
}

/**
 * bottega, an agent whose state lives in apps and whose context is a screen of
 * their windows, driven through `bottega serve` (docs/runtimes/bottega.md). It
 * runs from the optional dependency `@botiverse/bottega` under this Node, or
 * from `bottega` on PATH or `OAR_BOTTEGA_BIN`. A host that has no Node to run
 * the package with, a single-file or Electron one, carries bottega's one-file
 * command line (`@botiverse/bottega/bottega.cjs`) and says how to run it.
 */
export type BottegaRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "checkUpdate" | "listModels" | "credentials" | "refusedSessionOptions">>;

export function createBottegaRuntime(options: BottegaRuntimeOptions = {}): BottegaRuntime {
  const { carried } = options;
  const installation = carried === undefined ? bottegaInstallation : bottegaInstallationFor(undefined, carried);
  return defineRedactedRuntime({
    id: "bottega",
    sessionCapabilities: () => ({ taskEventTypes: [], steer: true, images: false, contextUsage: { tokens: true, contextWindow: true }, mcpTransports: [], stopTask: false }),
    brand: runtimeBrands.bottega,
    verifiedPlatforms: verifiedPlatforms.bottega,
    minVersion: BOTTEGA_MINIMUM_VERSION,
    credentials: bottegaCredentials,
    refusedSessionOptions: bottegaRefusedSessionOptions,
    manualCompaction: { kind: "unsupported", reason: "bottega repaints its screen itself when a step's cost calls for it; serve has no command to ask for one." },
    // `resume` replaces the appended text and the reasoning level it is given and keeps the saved ones otherwise.
    resumedSessionOptions: {
      appendSystemPrompt: { provided: "immediate", omitted: "saved" },
      effort: { provided: "immediate", omitted: "saved" },
    },
    installation,
    install: carried === undefined ? bottegaInstall : bottegaInstallFor(installation),
    installPlan: bottegaInstallPlan,
    checkUpdate: bottegaCheckUpdate,
    listModels: onFirstCall(async () => { const { bottegaListModelsFor } = await import("./list-models.js"); return bottegaListModelsFor(carried); }),
    session: onFirstCall(async () => { const { bottegaSessionFor } = await import("./session.js"); return bottegaSessionFor(carried); }),
  }, { execution: "process" });
}

export const bottegaRuntime = createBottegaRuntime();
