import type { AvailableInstallation } from "../../contracts/installation.js";
import { bundledBottegaCli, type BottegaChildProcess } from "./installation.js";

/**
 * How to start bottega for an installation: the probed executable, the command
 * the host gave for the bottega it carries, or the bundled command line under
 * this Node.
 */
export function bottegaCommand(installation: AvailableInstallation, args: readonly string[], carried?: () => BottegaChildProcess): { readonly command: string; readonly args: readonly string[] } {
  if (installation.via === "executable") { return { command: installation.command, args }; }
  if (carried !== undefined) {
    const child = carried();
    return { command: child.command, args: [...(child.args ?? []), ...args] };
  }
  const cli = bundledBottegaCli();
  if (cli === null) { throw new Error("The bundled bottega (@botiverse/bottega) is no longer installed in this host"); }
  return { command: process.execPath, args: [cli, ...args] };
}
