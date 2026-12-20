import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { museRuntime, type Session } from "../../packages/oar/src/index.js";
import { museInstallation } from "../../packages/oar/src/runtimes/muse/installation.js";
import { museServeArgs } from "../../packages/oar/src/runtimes/muse/options.js";

/**
 * Real Muse regression for the MSP approval enum and human reviewer profile.
 * It is opt-in because Muse is proprietary and is absent from normal CI.
 */
test.skipIf(process.env.OAR_TEST !== "muse-vendor")("Muse 1.5.1 host approvals use promptUnmatched and :ask-me without sandbox bypass", async () => {
  const installation = await museInstallation();
  if (!("command" in installation) || installation.kind !== "available") { return; }
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-muse-vendor-"));
  let session: Session | undefined = undefined;
  try {
    session = await museRuntime.session(installation, {
      cwd,
      approvals: "host",
      nativePermissions: "inherit",
      launchArgs: ["--provider", "echo"],
    });
    const open = session.records().find(record => record.kind === "frame" && record.body.type === "session/start");
    expect(open?.kind === "frame" ? open.body.native : undefined).toMatchObject({
      session: {
        approvalMode: { mode: "promptUnmatched" },
        permissionState: { profileId: ":ask-me", reviewerAuthority: "human" },
      },
    });
    expect(museServeArgs({ cwd, approvals: "host" })).not.toContain("--disable-sandbox");
  } finally {
    await session?.dispose();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 120_000);
