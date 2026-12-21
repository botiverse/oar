/* oxlint-disable eslint/max-statements -- Keep the native control/readback script and ordering assertions together. */
import { expect, test, vi } from "vitest";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import { claudeOpenSettings } from "../../packages/oar/src/runtimes/claude/open-settings.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.352" } as const;
const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));

function response(requestId: string, applied: { readonly model: string; readonly effort: string | null }): string {
  return `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { model: applied.model, effective: { secret: "redact" }, sources: [{ secret: "redact" }], applied } } })}\n`;
}

function openScript(options?: { readonly deferModel?: boolean; readonly ignoreEffort?: boolean; readonly initialEffort?: string | null }): { readonly fake: FakeLineProcess; readonly releaseModel: () => void } {
  let applied: { model: string; effort: string | null } = { model: "claude-sonnet-5-5", effort: options?.initialEffort === undefined ? "low" : options.initialEffort };
  let releaseModel: (() => void) | undefined = undefined;
  const fake = fakeLineProcess((text, process) => {
    const message = asRecord(JSON.parse(text));
    const request = asRecord(message?.request);
    if (message?.type !== "control_request" || typeof message.request_id !== "string" || typeof request?.subtype !== "string") { return; }
    const requestId = message.request_id;
    const { subtype } = request;
    const answer = (): void => {
      if (subtype === "set_model") {
        const requestedModel = typeof request.model === "string" ? request.model : applied.model;
        applied = { ...applied, model: requestedModel === "opus" ? "claude-opus-5-5" : requestedModel };
      }
      if (subtype === "apply_flag_settings") {
        const effort = asRecord(request.settings)?.effortLevel;
        if (typeof effort === "string" && options?.ignoreEffort !== true) { applied = { ...applied, effort }; }
      }
      process.emit(response(requestId, applied));
    };
    if (subtype === "set_model" && options?.deferModel === true) {
      releaseModel = answer;
      return;
    }
    answer();
  });
  spawnLineProcess.mockReturnValue(fake);
  return { fake, releaseModel: () => { releaseModel?.(); releaseModel = undefined; } };
}

test("Claude exposes live configure and confirms model and effort through get_settings", async () => {
  const { fake } = openScript();
  const session = await claudeSession(installation, { cwd: "/work", effort: "low" });
  expect("configure" in session).toBe(true);
  const result = await session.configure?.({ model: "opus", effort: "high" });
  expect(result).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("claude-opus-5-5");
  expect(session.effort().value).toBe("high");
  const configure = session.records().find(record => record.kind === "request" && record.body.kind === "configure");
  const report = session.records().find(record => record.kind === "frame" && record.body.events.some(event => event.kind === "model" && event.model === "claude-opus-5-5"));
  const responseRecord = session.records().find(record => record.kind === "response" && configure?.kind === "request" && record.requestId === configure.id);
  expect(configure?.kind === "request" && report !== undefined && responseRecord !== undefined ? configure.seq < report.seq && report.seq < responseRecord.seq : false).toBe(true);
  expect(JSON.stringify(session.records())).not.toContain('"secret":"redact"');
  await session.dispose();
  expect(fake.killed()).toBe(false);
});

test("Claude holds adapter queue input while configure is waiting and drains after confirmation", async () => {
  const { fake, releaseModel } = openScript({ deferModel: true });
  const session = await claudeSession(installation, { cwd: "/work", effort: "low" });
  const pending = session.configure?.({ model: "opus" });
  await expect.poll(() => fake.written.some(text => text.includes('"subtype":"set_model"'))).toBe(true);
  expect(await session.configure?.({ model: "sonnet" })).toMatchObject({ kind: "rejected", code: "busy" });
  expect(await session.prompt("blocked while configure runs")).toMatchObject({ kind: "rejected", code: "busy" });
  expect(await session.queue("after configure")).toMatchObject({ kind: "accepted", response: { body: { queued: "adapter" } } });
  expect(await session.steer?.("blocked")).toMatchObject({ kind: "rejected", code: "no_active_turn" });
  expect(await session.compact?.()).toMatchObject({ kind: "rejected", code: "busy" });
  expect(fake.written.filter(text => text.includes("after configure"))).toHaveLength(0);
  releaseModel();
  const settled = await pending;
  expect(settled).toMatchObject({ kind: "accepted" });
  await expect.poll(() => fake.written.some(text => text.includes("after configure"))).toBe(true);
  const drained = session.records().find(record => record.kind === "request" && record.body.kind === "prompt" && record.body.input === "after configure");
  expect(settled?.response.seq).toBeLessThan(drained?.seq ?? -1);
  await session.dispose();
});

test("Claude validates configure before the busy gate and refuses effort null", async () => {
  const { fake } = openScript();
  const session = await claudeSession(installation, { cwd: "/work", effort: "low" });
  await session.prompt("hold");
  expect(await session.configure?.({})).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await session.configure?.({ effort: null })).toMatchObject({ kind: "rejected", code: "unsupported" });
  await session.dispose();
  expect(fake.killed()).toBe(true);
});

test("Claude maps disposal while configure awaits native confirmation", async () => {
  const { fake } = openScript({ deferModel: true });
  const session = await claudeSession(installation, { cwd: "/work", effort: "low" });
  const pending = session.configure?.({ model: "opus" });
  await expect.poll(() => fake.written.some(text => text.includes('"subtype":"set_model"'))).toBe(true);
  await session.dispose();
  const result = await pending;
  expect(result?.response.body.kind).toBe("rejected");
  expect(result?.response.body.kind === "rejected" ? ["disposed", "runtime_exited"].includes(result.response.body.code) : false).toBe(true);
});

test("Claude refuses a successful control whose read-back keeps the old effort and rolls back a combined change", async () => {
  const { fake } = openScript({ ignoreEffort: true });
  const session = await claudeSession(installation, { cwd: "/work", effort: "low" });
  const result = await session.configure?.({ model: "opus", effort: "bogus" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(session.model().value).toBe("claude-sonnet-5-5");
  expect(session.effort().value).toBe("low");
  expect(session.records().some(record => record.kind === "frame" && record.body.events.some(event => event.kind === "model" && event.model === "claude-opus-5-5"))).toBe(false);
  expect(fake.written.filter(text => text.includes('"subtype":"set_model"'))).toHaveLength(2);
  expect(fake.written.some(text => text.includes('"subtype":"apply_flag_settings"') && text.includes('"effortLevel":"low"'))).toBe(true);
  await session.dispose();
});

test("Claude rolls back an effort-only clamp before recording the final state", async () => {
  const { fake } = openScript({ ignoreEffort: true });
  const session = await claudeSession(installation, { cwd: "/work", effort: "low" });
  const result = await session.configure?.({ effort: "high" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(session.model().value).toBe("claude-sonnet-5-5");
  expect(session.effort().value).toBe("low");
  expect(fake.written.filter(text => text.includes('"subtype":"set_model"'))).toHaveLength(0);
  await session.dispose();
});

test("Claude omits configure below the verified native control version", async () => {
  const { fake } = openScript();
  const session = await claudeSession({ ...installation, version: "2.1.283" }, { cwd: "/work", effort: "low" });
  expect("configure" in session).toBe(false);
  await session.dispose();
  expect(fake.killed()).toBe(false);
});

test("Claude omits configure for unreported installations", async () => {
  openScript();
  const unknown = await claudeSession({ kind: "available", via: "executable", command: "claude" }, { cwd: "/work", effort: "low" });
  expect("configure" in unknown).toBe(false);
  await unknown.dispose();
});

test("Claude maps a live control timeout to error without starting rollback requests", async () => {
  const fake = fakeLineProcess(undefined, { ignoreEof: true });
  const readback = claudeOpenSettings(fake, { readbackMs: 5, hookMs: 5 });
  const result = await readback.configure({ model: "opus" }, () => {});
  expect(result).toMatchObject({ kind: "rejected", code: "error" });
  expect(fake.written).toHaveLength(1);
  readback.disposing();
  fake.end(0);
});

test("Claude maps a live control write failure to error without starting rollback requests", async () => {
  const { fake } = openScript();
  const session = await claudeSession(installation, { cwd: "/work", effort: "low" });
  const originalWrite = fake.write.bind(fake);
  fake.write = (text: string) => {
    if (text.includes('"subtype":"set_model"')) { throw new Error("EPIPE configure"); }
    originalWrite(text);
  };
  const result = await session.configure?.({ model: "opus" });
  expect(result).toMatchObject({ kind: "rejected", code: "error", reason: "EPIPE configure" });
  expect(fake.written.filter(text => text.includes('"subtype":"set_model"'))).toHaveLength(0);
  await session.dispose();
});

test("Claude refuses an effort-only change before touching an effort-less model", async () => {
  const { fake } = openScript({ initialEffort: null });
  const session = await claudeSession(installation, { cwd: "/work" });
  expect(await session.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(fake.written.some(text => text.includes('"subtype":"apply_flag_settings"'))).toBe(false);
  await session.dispose();
});

test("Claude clears flag effort when a combined change rolls back to an effort-less model", async () => {
  const { fake } = openScript({ initialEffort: null, ignoreEffort: true });
  const session = await claudeSession(installation, { cwd: "/work" });
  expect(await session.configure?.({ model: "opus", effort: "high" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(fake.written.some(text => text.includes('"subtype":"apply_flag_settings"') && text.includes('"effortLevel":null'))).toBe(true);
  expect(await session.configure?.({ model: "opus" })).toMatchObject({ kind: "accepted" });
  expect(session.effort().value).toBeNull();
  await session.dispose();
});
