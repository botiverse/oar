/* oxlint-disable import/max-dependencies -- Guard C verifies all 10 built-in approval entry guards and all 6 protocol handlers in one inventory. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { UnsupportedOptionError, defaultRuntimes } from "../packages/oar/src/index.js";
import { claudePermissionArgs } from "../packages/oar/src/runtimes/claude/launch-args.js";
import { checkCodebuddyLaunchArgs } from "../packages/oar/src/runtimes/codebuddy/options.js";
import { codexOpenReadback } from "../packages/oar/src/runtimes/codex/open.js";
import { cursorRefusedSessionOptions } from "../packages/oar/src/runtimes/cursor/model.js";
import { checkFactoryLaunchArgs } from "../packages/oar/src/runtimes/factory/options.js";
import { grokAcpProfile } from "../packages/oar/src/runtimes/grok/session.js";
import { verifyAgentOptions } from "../packages/oar/src/runtimes/kimi/kap-errors.js";
import { kimiAcpProfile } from "../packages/oar/src/runtimes/kimi/session.js";
import { museOpenReadback } from "../packages/oar/src/runtimes/muse/options.js";
import { checkQoderLaunchArgs } from "../packages/oar/src/runtimes/qoder/options.js";
import { checkQwenLaunchArgs } from "../packages/oar/src/runtimes/qwen/options.js";

function listNonCommunityTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "community") { out.push(...listNonCommunityTsFiles(full)); }
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Layer 1: every non-community built-in runtime whose static `refusedSessionOptions` does not refuse `approvals`. */
const COVERED_APPROVAL_RUNTIMES: Readonly<Record<string, {
  readonly testPath: string;
  readonly verifyGuard: (policy: "host" | "decline") => Promise<void> | void;
}>> = {
  claude: {
    testPath: "tests/claude/claude-permission-launch.test.ts",
    verifyGuard: (policy) => {
      for (const flag of [["--allowed-tools", "Bash"], ["--allowedTools", "Bash"], ["--allow-dangerously-skip-permissions"], ["--settings", "{}"]]) {
        expect(() => claudePermissionArgs(flag, undefined, policy)).toThrow(UnsupportedOptionError);
      }
    },
  },
  codebuddy: {
    testPath: "tests/acp/acp-approvals.test.ts",
    verifyGuard: (policy) => {
      for (const flag of [["--allowed-tools", "Bash"], ["--allowedTools", "Bash"], ["--dangerously-skip-permissions"], ["--settings", "{}"]]) {
        expect(() => { checkCodebuddyLaunchArgs(flag, policy); }).toThrow(UnsupportedOptionError);
      }
    },
  },
  codex: {
    testPath: "tests/codex/codex-approvals.test.ts",
    verifyGuard: (policy) => {
      const readback = codexOpenReadback("thread/start", { cwd: "/work", approvals: policy }, { approvalPolicy: "never", approvalsReviewer: "user" }, "workspace-write");
      expect(readback.refusal).toContain("did not confirm approvalPolicy on-request");
    },
  },
  factory: {
    testPath: "tests/factory/factory-approvals.test.ts",
    verifyGuard: (policy) => {
      for (const flag of [["--auto", "high"], ["--skip-permissions-unsafe"], ["--settings", "{}"]]) {
        expect(() => { checkFactoryLaunchArgs(flag, policy); }).toThrow(UnsupportedOptionError);
      }
    },
  },
  grok: {
    testPath: "tests/grok/grok-approvals.test.ts",
    verifyGuard: (policy) => {
      for (const flag of [["--always-approve"], ["--yolo"], ["--permission-mode", "yolo"]]) {
        expect(() => { grokAcpProfile.validateOptions?.({ cwd: "/work", approvals: policy, launchArgs: flag }); }).toThrow(UnsupportedOptionError);
      }
    },
  },
  kimi: {
    testPath: "tests/kimi/kimi-kap-session.test.ts",
    verifyGuard: async (policy) => {
      expect(() => { verifyAgentOptions({ permission_mode: "yolo" }, { cwd: "/work", approvals: policy }); }).toThrow(UnsupportedOptionError);
      const configure = kimiAcpProfile.configureSession;
      expect(configure).toBeDefined();
      await expect(configure?.({
        request: async () => { await Promise.resolve(); return {}; },
        sessionId: "s-1",
        response: { modes: { availableModes: [{ id: "yolo" }] } },
        options: { cwd: "/work", approvals: policy },
      })).rejects.toThrow(UnsupportedOptionError);
    },
  },
  muse: {
    testPath: "tests/muse/host-approval-lifecycle.test.ts",
    verifyGuard: (policy) => {
      const modeRefusal = museOpenReadback("session/start", { cwd: "/work", approvals: policy }, { session: { approvalMode: { mode: "allowAll" } } });
      expect(modeRefusal.refusal).toContain("reported approvalMode allowAll");
      const profileRefusal = museOpenReadback("session/start", { cwd: "/work", approvals: policy }, { session: { permissionState: { profileId: ":yolo" } } });
      expect(profileRefusal.refusal).toContain("reported permissionProfile :yolo");
    },
  },
  opencode: {
    testPath: "tests/opencode/approvals.test.ts",
    verifyGuard: async policy => {
      const runtime = defaultRuntimes.require("opencode");
      for (const flag of ["--auto=true", "--yolo", "--dangerously-skip-permissions"] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each auto-approval alias must be rejected before spawning.
        await expect(runtime.session({ kind: "available", via: "executable", command: "not-spawned", version: "opencode v2.2.7" },
          { cwd: "/work", approvals: policy, launchArgs: [flag] })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
      }
    },
  },
  qoder: {
    testPath: "tests/qoder/approvals.test.ts",
    verifyGuard: (policy) => {
      for (const flag of [["--allowed-tools", "Bash"], ["--allowedTools", "Bash"], ["--dangerously-skip-permissions"], ["--yolo"]]) {
        expect(() => { checkQoderLaunchArgs(flag, policy); }).toThrow(UnsupportedOptionError);
      }
    },
  },
  qwen: {
    testPath: "tests/qwen/approvals.test.ts",
    verifyGuard: (policy) => {
      for (const flag of [["--allowed-tools", "Bash"], ["--allowedTools", "Bash"], ["--yolo"], ["--approval-mode", "yolo"]]) {
        expect(() => { checkQwenLaunchArgs(flag, policy); }).toThrow(UnsupportedOptionError);
      }
    },
  },
};

/** Layer 2: every non-community session module wiring `answerApproval` mapped to its protocol handler and observer test symbol. */
const COVERED_APPROVAL_HANDLERS: Readonly<Record<string, {
  readonly handler: string;
  readonly observerSymbol: string;
}>> = {
  "runtimes/codex/session.ts": { handler: "runtimes/codex/approvals.ts", observerSymbol: "createCodexApprovals" },
  "runtimes/factory/session.ts": { handler: "runtimes/factory/approvals.ts", observerSymbol: "factoryAppRequests" },
  "runtimes/kimi/kap-session.ts": { handler: "runtimes/kimi/kap-approvals.ts", observerSymbol: "createKapApprovalHandler" },
  "runtimes/muse/session.ts": { handler: "runtimes/muse/approvals.ts", observerSymbol: "createMuseApprovals" },
  "shared/acp/session.ts": { handler: "shared/acp/approvals.ts", observerSymbol: "createAcpApprovals" },
  "shared/stream-json/session.ts": { handler: "shared/stream-json/approvals.ts", observerSymbol: "createStreamJsonApprovals" },
};

test("Layer 1: dynamically derived non-community runtimes supporting approvals enforce launchArgs or readback guards", async () => {
  const discovered = defaultRuntimes.list()
    .filter((runtime) => runtime.refusedSessionOptions?.approvals === undefined)
    .map((runtime) => runtime.id)
    .toSorted();

  expect(discovered).toEqual(Object.keys(COVERED_APPROVAL_RUNTIMES).toSorted());
  expect(cursorRefusedSessionOptions.approvals).toBeTypeOf("string");

  for (const [id, entry] of Object.entries(COVERED_APPROVAL_RUNTIMES)) {
    expect(existsSync(path.resolve(entry.testPath)), `${id} references missing test ${entry.testPath}`).toBe(true);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run each runtime's guard check deterministically.
    await entry.verifyGuard("host");
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run each runtime's guard check deterministically.
    await entry.verifyGuard("decline");
  }
});

test("Layer 2: every non-community answerApproval session binding uses captureApproval and is covered by sync-observer tests", () => {
  const srcRoot = path.resolve("packages/oar/src");
  const discovered = listNonCommunityTsFiles(srcRoot)
    .map((file) => path.relative(srcRoot, file).replaceAll("\\", "/"))
    .filter((rel) => !rel.startsWith("contracts/") && rel !== "shared/approval-answer.ts" && rel !== "shared/session-credentials.ts")
    .filter((rel) => /\banswerApproval\s*[:(,]|\banswerApproval\s*\}/u.test(readFileSync(path.join(srcRoot, rel), "utf8")))
    .toSorted();

  expect(discovered).toEqual(Object.keys(COVERED_APPROVAL_HANDLERS).toSorted());

  const observerSuite = readFileSync(path.resolve("tests/sync-observer-app-answers.test.ts"), "utf8");
  for (const [sessionFile, meta] of Object.entries(COVERED_APPROVAL_HANDLERS)) {
    const handlerSource = readFileSync(path.join(srcRoot, meta.handler), "utf8");
    expect(handlerSource, `${sessionFile} -> ${meta.handler} must bind pending entries via captureApproval()`).toContain("captureApproval(");
    expect(observerSuite, `${meta.observerSymbol} must be covered by tests/sync-observer-app-answers.test.ts`).toContain(meta.observerSymbol);
  }
});
