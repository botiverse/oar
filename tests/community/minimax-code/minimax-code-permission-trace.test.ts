import { expect, test } from "vitest";
import { PermissionTrace } from "../../../experiments/minimax-code-permissions/trace.js";

function permission(id: number | string) {
  return { jsonrpc: "2.0", method: "session/request_permission", id, params: { secret: "not part of the trace" } };
}

function selected(id: number | string, optionId: string) {
  return { jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId } } };
}

test.each(["deny", "allow-once", "allow-always"])("records the precise native %s selection without retaining tool inputs", optionId => {
  const trace = new PermissionTrace();
  trace.incoming(permission(0));
  trace.outgoing(selected(0, optionId));
  expect(trace.snapshot()).toEqual(["permission", optionId]);
});

test("prompt IDs, other request IDs and string forms of numeric IDs cannot stand in for the permission reply", () => {
  const trace = new PermissionTrace();
  trace.outgoing({ method: "session/prompt", id: 7 });
  trace.incoming(permission(7));
  trace.incoming({ id: 7, result: { stopReason: "end_turn" } });
  trace.outgoing({ method: "session/list", id: 7 });
  trace.outgoing(selected("7", "allow-always"));
  trace.outgoing(selected(8, "deny"));
  trace.incoming({ method: "$/cancel_request", params: { requestId: "7" } });
  expect(trace.snapshot()).toEqual(["permission"]);
  trace.outgoing(selected(7, "allow-once"));
  expect(trace.snapshot()).toEqual(["permission", "allow-once"]);
});

test("a turn abort, a native withdrawal and a cancelled permission reply are different observations", () => {
  const trace = new PermissionTrace();
  trace.incoming(permission("pending"));
  trace.outgoing({ method: "session/cancel", params: { sessionId: "example" } });
  const beforeWithdrawal = trace.snapshot();
  trace.incoming({ method: "$/cancel_request", params: { requestId: "pending" } });
  expect(trace.snapshot()).toEqual(["permission", "session/cancel", "withdrawal"]);
  trace.outgoing({ id: "pending", result: { outcome: { outcome: "cancelled" } } });
  expect(trace.snapshot()).toEqual(["permission", "session/cancel", "withdrawal", "cancelled"]);
  expect(beforeWithdrawal).toEqual(["permission", "session/cancel"]);
});

test("a cancellation error does not count as a native choice", () => {
  const trace = new PermissionTrace();
  trace.incoming(permission("request"));
  trace.outgoing({ id: "request", error: { code: -32800, message: "private details" } });
  expect(trace.snapshot()).toEqual(["permission", "error"]);
});

test("unrecognized choices and unexpected extra requests fail the experiment", () => {
  const trace = new PermissionTrace();
  trace.incoming(permission(0));
  expect(() => trace.outgoing(selected(0, "unknown"))).toThrow(/unrecognized permission response/u);
  expect(() => trace.incoming(permission(1))).toThrow(/multiple permission requests/u);
});
