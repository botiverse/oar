/* oxlint-disable eslint/max-statements -- One ordered protocol interleaving pins queue and abort ownership. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { launchQwen } from "../../packages/oar/src/runtimes/qwen/launch.js";
import { qwenSession } from "../../packages/oar/src/runtimes/qwen/session.js";
import { fakeLineProcess } from "../fixtures/fake-line-process.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";

vi.mock("../../packages/oar/src/runtimes/qwen/launch.js", () => ({ launchQwen: vi.fn() }));

const installation = { kind: "available" as const, via: "executable" as const, command: "qwen", version: "0.26.0" };
const id = "11111111-1111-4111-8111-111111111111";

function checkPermissionReply(child: ReturnType<typeof fakeLineProcess>, session: Awaited<ReturnType<typeof qwenSession>>): void {
  const permissionId = "native-permission";
  child.emit(`${JSON.stringify({ type: "control_request", request_id: permissionId, request: {
    subtype: "can_use_tool", tool_name: "mcp__echo__echo", tool_use_id: "native-echo",
    input: { text: "native-probe" }, blocked_path: null,
  } })}\n`);
  expect(child.written.map((line) => asRecord(parseJson(line)))).toContainEqual({
    type: "control_response", response: { subtype: "success", request_id: permissionId,
      response: { behavior: "allow", updatedInput: { text: "native-probe" } } },
  });
  const request = session.records().find((record) => record.kind === "request" && record.direction === "toApp");
  expect(request?.body).toMatchObject({ type: "can_use_tool" });
  const answer = session.records().find((record) => record.kind === "response" && record.requestId === permissionId);
  expect(answer?.body).toMatchObject({ kind: "answered" });
}

test("a dialect without command_lifecycle drains once, withdraws held input, aborts and becomes usable again", async () => {
  const child = fakeLineProcess((line, process) => {
    const frame = asRecord(parseJson(line)); const request = asRecord(frame?.request);
    if (request?.subtype === "initialize" || request?.subtype === "interrupt") {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame?.request_id, response: request.subtype === "initialize" ? { session_id: id } : {} } })}\n`);
    }
  });
  vi.mocked(launchQwen).mockResolvedValue(child);
  child.stdin.on("finish", () => { child.end(0); });
  const [one, two, gone, three] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const session = await qwenSession(installation, { cwd: "/fixture", resume: id });
  if (session.withdraw === undefined) { throw new Error("Qwen queue must be withdrawable"); }
  const emit = (frame: unknown) => { child.emit(`${JSON.stringify(frame)}\n`); };
  const init = () => { emit({ type: "system", subtype: "init", session_id: id, model: "native-model" }); };
  const end = () => { emit({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 400, output_tokens: 8 } }); };
  try {
    await expect(session.prompt("one", { inputId: one })).resolves.toMatchObject({ response: { body: { kind: "accepted" } } });
    init();
    checkPermissionReply(child, session);
    await session.queue("two", { inputId: two });
    await session.queue("withdrawn", { inputId: gone });
    await expect(session.withdraw(gone)).resolves.toMatchObject({ response: { body: { kind: "accepted" } } });
    end(); // Drains two immediately, before its system/init.
    await expect(session.prompt("must reject")).resolves.toMatchObject({ response: { body: { kind: "rejected", code: "busy" } } });
    expect(child.written.filter((line) => asRecord(parseJson(line))?.type === "user")).toHaveLength(2);
    init();
    await expect(session.abort()).resolves.toMatchObject({ response: { body: { kind: "accepted" } } });
    end();
    await expect(session.prompt("three", { inputId: three })).resolves.toMatchObject({ response: { body: { kind: "accepted" } } });
    init(); end();
    await expect(session.abort()).resolves.toMatchObject({ response: { body: { kind: "rejected", code: "no_active_turn" } } });
    await expect(session.prompt("four")).resolves.toMatchObject({ response: { body: { kind: "accepted" } } });
    init(); end();
    expect(session.model().value).toBe("native-model");
    expect(session.usage().value.total).toBeNull();
    const ends = session.records().flatMap((record) => record.kind === "frame" ? record.body.events.filter((event) => event.kind === "turn_ended") : []);
    expect(ends).toHaveLength(4);
    expect(ends[1]).toMatchObject({ outcome: { kind: "aborted" } });
    expect(child.written.join("")).not.toContain("withdrawn");
    expect(Object.hasOwn(session, "steer")).toBe(false);
  } finally { await session.dispose(); vi.restoreAllMocks(); }
  expect(await child.exited).toBe(0);
  await expect(session.prompt("after dispose")).resolves.toMatchObject({ response: { body: { kind: "rejected" } } });
});

test("private initialization failure preserves the runtime error and releases the process", async () => {
  const child = fakeLineProcess((line, process) => {
    const frame = asRecord(parseJson(line));
    process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: frame?.request_id, error: "native startup failure" } })}\n`);
  }, { ignoreEof: true });
  vi.mocked(launchQwen).mockResolvedValue(child);
  try { await expect(qwenSession(installation, { cwd: "/fixture" })).rejects.toThrow("native startup failure"); }
  finally { vi.restoreAllMocks(); }
  expect(child.killed()).toBe(true);
});

test.each([["prompt", true], ["queue", true], ["prompt", false], ["queue", false]] as const)("Qwen terminal observer %s respects held queue: %s", async (method, held) => {
  const child = fakeLineProcess((line, process) => {
    const frame = asRecord(parseJson(line));
    if (asRecord(frame?.request)?.subtype === "initialize") {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame?.request_id, response: { session_id: id } } })}\n`);
    }
  });
  vi.mocked(launchQwen).mockResolvedValue(child);
  child.stdin.on("finish", () => { child.end(0); });
  const session = await qwenSession(installation, { cwd: "/fixture", resume: id });
  const emit = (frame: unknown) => { child.emit(`${JSON.stringify(frame)}\n`); };
  const observed: { kind: string; control: ReturnType<typeof session.prompt> }[] = [];
  try {
    const first = await session.prompt("A");
    emit({ type: "system", subtype: "init", session_id: id, model: "native-model" });
    const queued = held ? await session.queue("B") : undefined;
    session.rawEvents(record => {
      if (observed.length > 0 || record.kind !== "frame" || !record.body.events.some(event => event.kind === "turn_ended")) { return; }
      observed.push({ kind: session.status().value.kind, control: session[method]("C") });
    });
    emit({ type: "result", subtype: "success", is_error: false });
    const next = await observed[0]?.control;
    expect(next).toMatchObject(held && method === "prompt" ? { kind: "rejected", code: "busy" } : { kind: "accepted" });
    const second = queued?.request.body ?? next?.request.body;
    expect(observed[0]?.kind).toBe(held ? "running" : "idle");
    assert.ok(first.request.body.kind === "prompt");
    assert.ok(second?.kind === "queue" || second?.kind === "prompt");
    const writtenIds = () => child.written.map(text => asRecord(parseJson(text))).filter(message => message?.type === "user").map(message => message?.uuid);
    const initialIds = [first.request.body.inputId, second.inputId];
    expect(writtenIds()).toEqual(initialIds);
    emit({ type: "system", subtype: "init", session_id: id, model: "native-model" });
    emit({ type: "result", subtype: "success", is_error: false });
    if (held && method === "queue") {
      assert.ok(next?.request.body.kind === "queue");
      const allIds = [...initialIds, next.request.body.inputId];
      expect(writtenIds()).toEqual(allIds);
      emit({ type: "system", subtype: "init", session_id: id, model: "native-model" });
      emit({ type: "result", subtype: "success", is_error: false });
      expect(writtenIds()).toEqual(allIds);
    } else { expect(writtenIds()).toEqual(initialIds); }
    expect(session.status().value.kind).toBe("idle");
  } finally { await session.dispose(); vi.restoreAllMocks(); }
});

test("Qwen below 0.26.0 refuses HTTP MCP servers with UnsupportedOptionError before launching", async () => {
  const legacy = { kind: "available" as const, via: "executable" as const, command: "qwen", version: "0.25.9" };
  vi.mocked(launchQwen).mockClear();
  await expect(qwenSession(legacy, {
    cwd: "/fixture",
    mcpServers: [{ name: "remote", type: "http", url: "http://127.0.0.1:9/mcp" }],
  })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "mcpServers" });
  expect(launchQwen).not.toHaveBeenCalled();
});

test.each(["on", "off", undefined] as const)("surfaces nativeMemory capability (%s) when launchQwen reports it", async (nativeMemory) => {
  const child = fakeLineProcess((line, process) => {
    const frame = asRecord(parseJson(line));
    if (asRecord(frame?.request)?.subtype === "initialize") {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame?.request_id, response: { session_id: id } } })}\n`);
    }
  });
  vi.mocked(launchQwen).mockResolvedValue(nativeMemory === undefined ? child : Object.assign(child, { nativeMemory }));
  child.stdin.on("finish", () => { child.end(0); });
  const session = await qwenSession(installation, { cwd: "/fixture", resume: id });
  try {
    expect(session.capabilities.nativeMemory).toBe(nativeMemory);
  } finally { await session.dispose(); vi.restoreAllMocks(); }
});

test.each([[undefined, 30_000], [90_000, 90_000]])("initialize is bounded by openReadbackTimeoutMs %s", async (openReadbackTimeoutMs, limit) => {
  vi.useFakeTimers();
  try {
    const child = fakeLineProcess();
    vi.mocked(launchQwen).mockResolvedValue(child);
    child.stdin.on("finish", () => { child.end(0); });
    const failure = expect(qwenSession(installation, { cwd: "/fixture", ...(openReadbackTimeoutMs === undefined ? {} : { openReadbackTimeoutMs }) }))
      .rejects.toThrow(`Qwen did not answer initialize within ${String(limit)} ms`);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(child.stdin.writableEnded).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(child.stdin.writableEnded).toBe(true);
  } finally { vi.useRealTimers(); }
});
