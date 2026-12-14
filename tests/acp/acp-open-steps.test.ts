import { createGrokSharedSession } from "../../packages/oar/src/runtimes/grok/shared-session.js";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { OpenStep } from "../../packages/oar/src/index.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { antigravityAcpProfile } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { fixture } from "../fixtures/acp-shared-support.js";

const installation = { kind: "available", via: "executable", command: process.execPath } as const;
const start = acpSession({ ...antigravityAcpProfile, args: [fileURLToPath(new URL("../fixtures/fake-acp-open-error.mjs", import.meta.url))] });

test.each(["initialize", "session/list", "session/resume", "session/new"])("process exit while waiting on %s is reported before rejection", async method => {
  const steps: OpenStep[] = [];
  const opening = start(installation, {
    cwd: process.cwd(), env: { FAKE_LISTED_CWD: process.cwd(), FAKE_EXIT_METHOD: method, FAKE_STDERR: "private-diagnostic" },
    ...(method === "session/new" ? {} : { resume: "saved-session" }),
    telemetry: { onOpenStep: async step => { steps.push(step); await Promise.reject(new Error("async observer")); } },
  });
  await expect(opening).rejects.toMatchObject({ kind: "process_exited" });
  expect(steps.at(-1)).toMatchObject({ method, errorClass: "process_exit", outcome: "error" });
  expect(JSON.stringify(steps)).not.toMatch(/saved-session|private-diagnostic/u);
});

test("concurrent shared opens count only the real initialize and start their own sequences", async () => {
  const f = await fixture();
  const a: OpenStep[] = [], b: OpenStep[] = [];
  await Promise.all([f.open("a", { telemetry: { onOpenStep: step => a.push(step) } }), f.open("b", { telemetry: { onOpenStep: step => b.push(step) } })]);
  for (const steps of [a, b]) {
    expect(steps.map(step => step.seq)).toEqual(steps.map((_step, i) => i + 1));
    expect(steps[0]?.method).toBe("prepare");
    expect(steps.at(-1)?.method).toBe("session/new");
  }
  expect([...a, ...b].filter(step => step.method === "initialize")).toHaveLength(1);
});

test("observing an open preserves inherited option values and accessors", async () => {
  class Options {
    readonly cwd = process.cwd();
    get nativePermissions() { return "inherit" as const; }
    readonly telemetry = { onOpenStep() {} };
  }
  await expect(start(installation, new Options())).rejects.toMatchObject({ option: "nativePermissions" });
});

test("automatic isolation retains the original clock before dispatch", async () => {
  const steps: OpenStep[] = [];
  const open = createGrokSharedSession();
  const options = { cwd: process.cwd(), launchArgs: ["--custom"], telemetry: { onOpenStep: (step: OpenStep) => steps.push(step) } };
  const context = { placement: "shared", requested: "auto", openStartedAt: performance.now() - 10_000 } as const;
  await expect(open({ ...installation, command: "./nonexistent-telemetry-fixture" }, options, context)).rejects.toThrow();
  expect(steps[0]?.method).toBe("prepare");
  expect(steps[0]?.durationMs).toBeGreaterThanOrEqual(10_000);
});

test("Kimi installations that probe KAP advertise and apply the same refusal before spawning", async () => {
  const { kimiRuntime } = await import("../../packages/oar/src/index.js");
  for (const version of ["2.7.2-botiverse.1", "2.7.3"]) {
    const target = { ...installation, command: "./nonexistent-telemetry-fixture", version };
    const reason = kimiRuntime.sessionCapabilities(target).refusedSessionOptions?.resumeCwdPageTimeoutMs;
    expect(reason).toBeTypeOf("string");
    // oxlint-disable-next-line no-await-in-loop -- Verify each installation independently.
    await expect(kimiRuntime.session(target, { cwd: process.cwd(), resumeCwdPageTimeoutMs: 40_000 })).rejects.toMatchObject({
      option: "resumeCwdPageTimeoutMs", message: reason,
    });
  }
});
