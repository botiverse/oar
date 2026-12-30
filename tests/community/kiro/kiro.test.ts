import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { runOpenedSession } from "../../../packages/cli/src/run.js";
import { createKiroRuntime, kiroCreditsOf } from "../../../packages/oar/src/community/index.js";
import { kiroProfile } from "../../../packages/oar/src/community/kiro/session.js";
import { kiroUsage } from "../../../packages/oar/src/community/kiro/credits.js";
import { kiroModels } from "../../../packages/oar/src/community/kiro/queries.js";
import { acpSession } from "../../../packages/oar/src/shared/acp/session.js";
import { promptAndWait } from "../../../packages/oar/src/observe/turns.js";
import { viewOf } from "../../../packages/oar/src/observe/session-view.js";

const cwd = process.cwd();
const installation = { kind: "available", via: "executable", command: process.execPath } as const;
const open = acpSession({ ...kiroProfile, args: [fileURLToPath(new URL("./agent.mjs", import.meta.url))] });

test("launch overrides cannot bypass Kiro supervision", async () => {
  const runtime = createKiroRuntime();
  expect(runtime.id).toBe("kiro");
  await expect(runtime.session(installation, { cwd, launchArgs: ["--trust-all-tools"] }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
});

test.each([undefined, "test-kiro"])("reject an unconfirmed supervision setting on open or resume (%s)", async resume => {
  await expect(open(installation, { cwd, ...(resume === undefined ? {} : { resume }), approvals: "host", env: { KIRO_TEST_STALE: "autopilot" } }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "approvals" });
});

test("model selection requires native confirmation", async () => {
  await expect(open(installation, { cwd, model: "desired", env: { KIRO_TEST_STALE: "model" } }))
    .rejects.toMatchObject({ name: "ModelConfirmationError", requested: "desired", reported: "on" });
});

test.each(["reject", "allow_once", "decline"] as const)("Kiro review %s uses the native option id and keeps credit scopes separate", async decision => {
  const session = await open(installation, { cwd, approvals: decision === "decline" ? "decline" : "host" });
  try {
    const run = promptAndWait(session, "write", { timeoutMs: 5000 });
    if (decision !== "decline") {
      const pending = () => viewOf(session.records()).pendingRequests;
      await expect.poll(pending).toHaveLength(1);
      const id = pending()[0]?.requestId;
      if (id === undefined) { throw new Error("Missing approval id"); }
      expect(await session.answerApproval?.(id, { kind: decision })).toMatchObject({ kind: "answered" });
    }
    expect(await run).toMatchObject({ kind: "ended", text: decision === "allow_once" ? "accept" : "reject" });
    expect(session.records().map(kiroCreditsOf).filter(Boolean)).toEqual([
      { scope: "turn", credits: 0.025 }, { scope: "session", credits: 0.145 },
    ]);
  } finally { await session.dispose(); }
});

test("catalog effort levels are per model", () => {
  const options = [
    { value: "a", _meta: { kiro: { effortLevels: ["low", "high"], defaultEffortLevel: "high" } } },
    { value: "b" },
  ];
  expect(kiroModels({ configOptions: [{ id: "model", currentValue: "a", options }, { category: "thought_level", currentValue: "low" }] }))
    .toEqual([{ id: "a", default: true, effortLevels: ["low", "high"], defaultEffort: "low" }, { id: "b" }]);
});

test("plan credit counts retain decimals and never treat a failed read as zero", () => {
  const usage = (used: unknown, bonusCredits: unknown[] = []) => kiroUsage({ success: true, data: {
    planName: "Plan", billingCycleReset: "2027-01-01", overagesEnabled: false, bonusCredits, addOnCredits: [],
    usageBreakdowns: [{ resourceType: "CREDIT", hasLimit: true, limit: 100, used }],
  } });
  expect(usage(4.01)).toMatchObject({
    kind: "available", plan: "Plan", rateLimited: false, windows: [{ usedRatio: 0.0401 }],
    planCredits: { used: 4.01, limit: 100, remaining: 95.99, resetDate: "2027-01-01" },
  });
  expect(usage(100)).toMatchObject({ rateLimited: true, planCredits: { remaining: 0 } });
  expect(usage(100, [{}])).toMatchObject({ rateLimited: false });
  expect(() => usage(null)).toThrow("Invalid Kiro credit counts");
  expect(() => kiroUsage({ success: false, message: "private" })).toThrow(/^Kiro usage query failed$/u);
  expect(kiroUsage({ success: true, data: { usageBreakdowns: [] } })).toEqual({ kind: "unsupported", reason: "quota_unavailable" });
});

test.each([true, false])("CLI prints a credit summary only in human output (json=%s)", async json => {
  const session = await open(installation, { cwd, approvals: "decline" });
  const code = process.exitCode;
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runOpenedSession(session, "kiro", "write", { json }, "test", () => {});
    const lines = output.mock.calls.map(([line]) => String(line));
    expect(lines.filter(line => line.startsWith("[credits:"))).toEqual(
      json ? [] : ["[credits: turn 0.025000, session 0.145000]\n"],
    );
    if (json) { expect(lines.map(line => JSON.parse(line))).toContainEqual({ outcome: { kind: "completed" } }); }
  } finally {
    output.mockRestore();
    process.exitCode = code;
  }
});
