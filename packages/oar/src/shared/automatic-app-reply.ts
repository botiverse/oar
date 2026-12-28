import type { JsonRecord } from "./json.js";
import type { RecordAt, SessionKernel } from "./session-kernel.js";

/**
 * For protocols that synchronously dispatch an automatic reply. Publishing the
 * request can run a dispose observer, and writing can itself report an exit.
 * Keep both checks adjacent to their effects. A thrown write still propagates.
 */
export function automaticAppReply(kernel: SessionKernel, id: string, send: () => JsonRecord, at?: RecordAt): void {
  if (kernel.unreachable() !== null) { return; }
  const native = send();
  if (kernel.unreachable() === null) { kernel.respond(id, { kind: "answered", native }, at); }
}
