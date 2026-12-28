import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { morphInstallation } from "./installation.js";
import { morphListModels } from "./list-models.js";
import { morphRefusedSessionOptions, morphSession } from "./session.js";

const morphBrand: RuntimeBrand = {
  name: "Mister Morph",
  icon: null,
};

/** A morph runtime: its probe, model listing and refusals are always there. */
export type MorphRuntime = Runtime & Required<Pick<Runtime, "installation" | "listModels" | "refusedSessionOptions">>;

/**
 * Mister Morph, driven through its Console Runtime API
 * (docs/runtimes/morph.md). A community runtime: not in the built-in
 * `runtimes` registry; a host adds it with
 * `createRuntimeRegistry([...defaultRuntimes.list(), createMorphRuntime()])`.
 */
export function createMorphRuntime(): MorphRuntime {
  return defineRedactedRuntime({
    id: "morph",
    sessionCapabilities: () => ({ taskEventTypes: [], steer: true, images: false }),
    brand: morphBrand,
    installation: morphInstallation,
    listModels: morphListModels,
    session: morphSession,
    refusedSessionOptions: morphRefusedSessionOptions,
  });
}
