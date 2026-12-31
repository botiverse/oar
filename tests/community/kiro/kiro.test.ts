import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createKiroRuntime, kiroCreditsOf } from "../../../packages/oar/src/community/index.js";
import { kiroQuery } from "../../../packages/oar/src/community/kiro/acp-query.js";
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

test.each([undefined, "test-kiro"])("omitted approvals preserve unattended operation on open or resume (%s)", async resume => {
  const session = await open(installation, { cwd, ...(resume === undefined ? {} : { resume }) });
  try {
    expect(session.answerApproval).toBeUndefined();
    expect(await promptAndWait(session, "write", { timeoutMs: 5000 })).toMatchObject({ text: "unattended" });
  } finally { await session.dispose(); }
});

test("open selects the requested model before its effort and then enables supervision", async () => {
  const session = await open(installation, { cwd, model: "desired", effort: "high", approvals: "decline" });
  try {
    expect(session.model().value).toBe("desired");
    expect(session.effort().value).toBe("high");
    expect(await promptAndWait(session, "write", { timeoutMs: 5000 })).toMatchObject({ text: "reject" });
  } finally { await session.dispose(); }
});

test("a Kiro terminal command without argv runs as a complete shell line", async () => {
  const session = await open(installation, { cwd });
  try {
    expect(await promptAndWait(session, "shell", { timeoutMs: 5000 })).toMatchObject({ text: "KIRO_SHELL" });
  } finally { await session.dispose(); }
});

test("model selection requires native confirmation", async () => {
  await expect(open(installation, { cwd, model: "desired", env: { KIRO_TEST_STALE: "model" } }))
    .rejects.toMatchObject({ name: "ModelConfirmationError", requested: "desired", reported: "default" });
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
  expect(usage(4.01)).toEqual({
    kind: "available", plan: "Plan", rateLimited: false,
    windows: [{
      id: "CREDIT", scope: { kind: "account" }, usedRatio: 0.0401,
      label: "Credits (4.01/100, 95.99 remaining, resets 2027-01-01)",
    }],
  });
  expect(usage(100)).toMatchObject({ rateLimited: true, windows: [{ usedRatio: 1 }] });
  expect(usage(100, [{}])).toMatchObject({ rateLimited: false });
  expect(() => usage(null)).toThrow("Invalid Kiro credit counts");
  expect(() => kiroUsage({ success: false, message: "private" })).toThrow(/^Kiro usage query failed$/u);
  expect(kiroUsage({ success: true, data: { usageBreakdowns: [] } })).toEqual({ kind: "unsupported", reason: "quota_unavailable" });
});

test.each(["models", "usage"] as const)("Kiro %s keeps startup diagnostics but redacts credentials", async kind => {
  const dir = await mkdtemp(join(tmpdir(), "oar-kiro-diagnostics-"));
  const secret = "kiro-test-credential-value";
  try {
    // The first argument to kiro-cli is "acp". Node runs that file with the same remaining args.
    await writeFile(join(dir, "acp"), 'console.error("invalid flag", process.env.TEST_API_KEY); process.exitCode = 1;');
    const result = kiroQuery(process.execPath, kind, { cwd: dir, env: { TEST_API_KEY: secret } });
    await expect(result).rejects.toThrow("invalid flag [redacted]");
    const error = await result.catch((reason: unknown) => reason);
    expect(inspect(error, { depth: null })).not.toContain(secret);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
