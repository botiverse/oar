import assert from "node:assert/strict";
import { asRecord } from "../../packages/oar/src/shared/json.js";

/**
 * Keep only the ACP envelope order. JSON-RPC request IDs are scoped by
 * direction, so a prompt can have the same ID as a permission request.
 * The outgoing observer sees a message before the subprocess consumes it.
 */
type WireEvent = "permission" | "session/cancel" | "withdrawal" | "cancelled" | "deny" |
  "allow-once" | "allow-always" | "error";

export class PermissionTrace {
  private pending: string | number | null = null;
  private readonly events: WireEvent[] = [];

  incoming(message: unknown): void {
    const record = asRecord(message);
    if (record?.method === "session/request_permission") {
      assert.equal(this.pending, null, "multiple permission requests for one marker");
      assert.ok(typeof record.id === "number" || typeof record.id === "string");
      this.pending = record.id;
      this.events.push("permission");
    }
    if (this.pending !== null && record?.method === "$/cancel_request" && asRecord(record.params)?.requestId === this.pending) {
      this.events.push("withdrawal");
    }
  }

  outgoing(message: unknown): void {
    const record = asRecord(message);
    if (record === null) { return; }
    if (record.method === "session/cancel") { this.events.push("session/cancel"); }
    if (this.pending === null || record.method !== undefined || record.id !== this.pending) { return; }
    if (record.error !== undefined) {
      this.events.push("error");
      return;
    }
    const outcome = asRecord(asRecord(record.result)?.outcome);
    if (outcome?.outcome === "cancelled") {
      this.events.push("cancelled");
      return;
    }
    const id = outcome?.optionId;
    assert.ok(outcome?.outcome === "selected" && (id === "deny" || id === "allow-once" || id === "allow-always"),
      "unrecognized permission response");
    this.events.push(id);
  }

  snapshot(): readonly WireEvent[] {
    return [...this.events];
  }
}
