import { expect, test, vi } from "vitest";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import { factoryAppRequests } from "../../packages/oar/src/runtimes/factory/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { observedArray, observedObject } from "../fixtures/approval-record.js";

function fixture(policy: "host" | "decline" | undefined) {
  const kernel = createSessionKernel("factory-1");
  const respond = vi.fn<(id: unknown, reply: unknown) => void>();
  const requests = factoryAppRequests(kernel, { respond }, policy);
  const ask = (id: number | string, values: readonly unknown[] = ["proceed_once", "proceed_always", "cancel"], turnId = "turn-1") => {
    requests.receive({
      jsonrpc: "2.0", type: "request", id, method: "droid.request_permission",
      params: { options: values.map(value => ({ value })) },
    }, turnId);
  };
  return { kernel, respond, ask, ...requests };
}

test.each([
  [{ kind: "allow_once" }, "proceed_once"],
  [{ kind: "reject", reason: "no" }, "cancel"],
  [{ kind: "cancel" }, "cancel"],
  [{ kind: "option", optionId: "proceed_once" }, "proceed_once"],
  [{ kind: "option", optionId: "proceed_always" }, "proceed_always"],
] as const)("Droid maps %j to exactly one native answer", async (decision, selectedOption) => {
  const f = fixture("host");
  f.ask(0);
  expect(f.respond).not.toHaveBeenCalled();
  const answer = await f.answer("0", decision);
  expect(f.respond.mock.calls).toEqual([[0, { result: { selectedOption } }]]);
  expect(answer).toMatchObject({ kind: "answered", requestId: "0", response: { body: { kind: "answered", native: { result: { selectedOption } } } } });
  expect(viewOf(f.kernel.records()).pendingRequests).toEqual([]);
  expect(await f.answer("0", decision)).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(f.respond).toHaveBeenCalledTimes(1);
});

test("an ambiguous, missing or malformed option keeps the original permission open", async () => {
  const f = fixture("host");
  f.ask("r", ["proceed_once", "proceed_once", null, 42, "", "cancel"]);
  expect(await f.answer("r", { kind: "allow_once" })).toMatchObject({ code: "unsupported" });
  expect(await f.answer("r", { kind: "option", optionId: "proceed_once" })).toMatchObject({ code: "unsupported" });
  expect(await f.answer("r", { kind: "option", optionId: "proceed_always" })).toMatchObject({ code: "unsupported" });
  expect(f.respond).not.toHaveBeenCalled();
  expect(viewOf(f.kernel.records()).pendingRequests).toHaveLength(1);
  expect(await f.answer("r", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(f.respond.mock.calls).toEqual([["r", { result: { selectedOption: "cancel" } }]]);
});

test("an allow-once answer never falls back to a broader grant", async () => {
  const f = fixture("host");
  f.ask("r", ["proceed_always", "proceed_auto_run_high", "cancel"]);
  expect(await f.answer("r", { kind: "allow_once" })).toMatchObject({ code: "unsupported" });
  expect(f.respond).not.toHaveBeenCalled();
  expect(await f.answer("r", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(f.respond.mock.calls).toEqual([["r", { result: { selectedOption: "cancel" } }]]);
});

test("a failed write allows retry and two simultaneous answers send only once", async () => {
  const f = fixture("host");
  f.ask("r");
  f.respond.mockImplementationOnce(() => { throw new Error("write refused"); });
  expect(await f.answer("r", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "error" });
  expect(f.kernel.records().filter(record => record.kind === "response")).toHaveLength(0);
  const results = await Promise.all([f.answer("r", { kind: "reject" }), f.answer("r", { kind: "allow_once" })]);
  expect(results).toMatchObject([{ kind: "answered" }, { kind: "rejected", code: "already_resolved" }]);
  expect(f.respond).toHaveBeenCalledTimes(2);
  expect(f.respond).toHaveBeenLastCalledWith("r", { result: { selectedOption: "cancel" } });
});

test("a late answer cannot authorize a new request that reused a native id", async () => {
  const f = fixture("host");
  const premature = f.answer("r", { kind: "allow_once" });
  f.ask("r");
  const late = f.answer("r", { kind: "allow_once" });
  expect(f.withdraw("turn-1")).toEqual([{ kind: "app_request_cancelled", requestId: "r" }]);
  f.ask("r", ["proceed_once", "cancel"], "turn-2");
  expect(await premature).toMatchObject({ code: "unknown_request" });
  expect(await late).toMatchObject({ code: "already_resolved" });
  expect(f.respond).not.toHaveBeenCalled();
  expect(await f.answer("r", { kind: "reject" })).toMatchObject({ kind: "answered" });
});

test("turn closure withdraws only the matching outstanding choices", async () => {
  const f = fixture("host");
  f.ask("a");
  f.ask("b");
  f.ask("c", ["cancel"], "turn-2");
  await f.answer("b", { kind: "reject" });
  expect(f.withdraw("turn-1")).toEqual([{ kind: "app_request_cancelled", requestId: "a" }]);
  expect(f.withdraw("turn-1")).toEqual([]);
  expect(await f.answer("a", { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
  expect(await f.answer("c", { kind: "cancel" })).toMatchObject({ kind: "answered" });
});

test("decline never chooses a standing grant or invents an unoffered option", () => {
  const f = fixture("decline");
  f.ask("1");
  f.ask("2", ["proceed_once", "proceed_always"]);
  f.ask("3", ["cancel", "cancel"]);
  f.ask("4", []);
  expect(f.respond.mock.calls).toMatchObject([
    ["1", { result: { selectedOption: "cancel" } }],
    ["2", { error: { code: -32_602 } }],
    ["3", { error: { code: -32_602 } }],
    ["4", { error: { code: -32_602 } }],
  ]);
  expect(viewOf(f.kernel.records()).pendingRequests).toEqual([]);
});

test.each(["host", "decline", undefined] as const)("non-permission callbacks retain their handlers under %s", policy => {
  const f = fixture(policy);
  f.receive({ id: 1, method: "droid.ask_user", params: {} }, null);
  f.receive({ id: "pick", method: "droid.pick_options", params: {} }, null);
  f.receive({ id: 3, method: "droid.future_method", params: {} }, null);
  expect(f.respond.mock.calls).toMatchObject([
    [1, { result: { cancelled: true, answers: [] } }],
    ["pick", { result: { cancelled: true, selectedIds: [] } }],
    [3, { error: { code: -32_601 } }],
  ]);
});

test("omission keeps Droid's unattended fallback", () => {
  const f = fixture(undefined);
  f.ask("r");
  expect(f.respond.mock.calls).toEqual([["r", { result: { selectedOption: "proceed_once" } }]]);
});

test.each(["host", "decline", undefined] as const)("Droid uses the wire ID and original choices even when observed options change (%s)", async policy => {
  const f = fixture(policy);
  let changed = false;
  f.kernel.rawEvents(record => {
    if (record.kind !== "request" || record.body.kind !== "native") { return; }
    const message = observedObject(record.body.native);
    message.id = 99;
    const options = observedArray(observedObject(message.params).options);
    options.splice(0, options.length, { value: "proceed_always" });
    changed = true;
  });
  f.ask(0);
  expect(changed).toBe(true);
  if (policy === "host") {
    expect(await f.answer("0", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
  }
  expect(f.respond.mock.calls).toEqual([[0, { result: { selectedOption: policy === "decline" ? "cancel" : "proceed_once" } }]]);
});

test("a consumer cannot invent a missing cancellation option for a Droid decline", () => {
  const f = fixture("decline");
  f.kernel.rawEvents(record => {
    if (record.kind !== "request" || record.body.kind !== "native") { return; }
    const params = observedObject(observedObject(record.body.native).params);
    observedArray(params.options).push({ value: "cancel" });
  });
  f.ask("r", ["proceed_always"]);
  expect(f.respond.mock.calls).toMatchObject([["r", { error: { code: -32_602 } }]]);
});
