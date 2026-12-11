import type { Runtime, RuntimeRegistry } from "@botiverse/oar";

/**
 * The runtime a command line names. An unknown id (a typo such as
 * `oar run cladue`) goes to `fail` as a usage error that lists the known ids,
 * the way commander reports an unknown command, never as an uncaught stack trace.
 */
export function runtimeNamed(registry: RuntimeRegistry, id: string, fail: (message: string) => never): Runtime {
  return registry.get(id) ?? fail(`error: unknown runtime '${id}' (known: ${registry.list().map((entry) => entry.id).join(", ")})`);
}
