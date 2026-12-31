import type { RuntimeBrand } from "../../contracts/brand.js";
import type { Runtime } from "../../contracts/runtime.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { ompInstall, ompInstallPlan } from "./install.js";
import { ompInstallation } from "./installation.js";
import { ompRefusedSessionOptions } from "./options.js";

/**
 * omp's icon, `assets/brands/omp.svg` (see `assets/brands/NOTICE.md`), inline so
 * a host shows it without a file read. Its own dark tile serves both themes.
 */
const ompBrand: RuntimeBrand = {
  name: "Oh My Pi",
  icon: `data:image/svg+xml,${encodeURIComponent("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 120 90\" width=\"120\" height=\"90\">\n  <rect width=\"120\" height=\"90\" rx=\"14\" fill=\"#0d0d0d\"/>\n  <!-- Pi symbol with plugin connector -->\n  <!-- Horizontal bar -->\n  <rect x=\"10\" y=\"8\" width=\"100\" height=\"12\" rx=\"2\" fill=\"#fafafa\"/>\n  <!-- Left leg -->\n  <rect x=\"25\" y=\"20\" width=\"12\" height=\"62\" rx=\"2\" fill=\"#fafafa\"/>\n  <!-- Right leg -->\n  <rect x=\"75\" y=\"20\" width=\"12\" height=\"45\" rx=\"2\" fill=\"#fafafa\"/>\n  <!-- Plugin connector -->\n  <rect x=\"71\" y=\"55\" width=\"20\" height=\"16\" rx=\"3\" fill=\"#f97316\"/>\n  <rect x=\"76\" y=\"59\" width=\"3\" height=\"8\" rx=\"1\" fill=\"#0d0d0d\"/>\n  <rect x=\"82\" y=\"59\" width=\"3\" height=\"8\" rx=\"1\" fill=\"#0d0d0d\"/>\n  <!-- Decorative dots -->\n  <circle cx=\"18\" cy=\"14\" r=\"2\" fill=\"#f97316\" opacity=\"0.8\"/>\n  <circle cx=\"102\" cy=\"14\" r=\"2\" fill=\"#f97316\" opacity=\"0.8\"/>\n</svg>\n")}`,
};

/** An omp runtime: its probe, installer, model listing and refusals are always there. */
export type OmpRuntime = Runtime & Required<Pick<Runtime, "installation" | "install" | "installPlan" | "listModels" | "refusedSessionOptions">>;

/**
 * Oh My Pi (omp), driven through its native RPC mode (`omp --mode rpc`,
 * docs/runtimes/omp.md). A community runtime: not in the built-in `runtimes`
 * registry; a host adds it with
 * `createRuntimeRegistry([...defaultRuntimes.list(), createOmpRuntime()])`.
 */
export function createOmpRuntime(): OmpRuntime {
  return defineRedactedRuntime({
    id: "omp",
    // steer is omp's own RPC command; stopTask has no RPC target for OAR yet.
    sessionCapabilities: () => ({ taskEventTypes: [], steer: true, stopTask: false, images: true, mcpTransports: ["stdio", "http"] }),
    manualCompaction: { kind: "supported", activeTurn: "reject" },
    resumedSessionOptions: { systemPrompt: { provided: "immediate", omitted: "default" } },
    brand: ompBrand,
    installation: ompInstallation,
    installPlan: ompInstallPlan,
    install: ompInstall,
    session: onFirstCall(async () => {
      const { ompSession } = await import("./session.js");
      return ompSession;
    }),
    listModels: onFirstCall(async () => {
      const { ompListModels } = await import("./list-models.js");
      return ompListModels;
    }),
    refusedSessionOptions: ompRefusedSessionOptions,
  }, { execution: "process" });
}
