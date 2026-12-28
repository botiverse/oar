import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { claudeInstallation, claudeRuntime, promptAndWait, type Session } from "../../packages/oar/src/index.js";
import { experimentalClaudeNative } from "../../packages/oar/src/runtimes/claude/index.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startClaudeAimock } from "../harness/aimock.js";
import { expectAvailable } from "./support/asserts.js";

test.skipIf(process.env.OAR_TEST !== "claude-aimock")("Claude native requests scrub get_settings and surface unsupported subtypes", async () => {
  const provider = await startClaudeAimock();
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-claude-native-"));
  const config = await mkdtemp(path.join(tmpdir(), "oar-claude-native-config-"));
  const secret = "native-settings-env-secret-424";
  await writeFile(path.join(config, "settings.json"), JSON.stringify({ env: { OAR_NATIVE_CONTROL_SECRET: secret } }));
  const sessionEnv = { ...provider.env, CLAUDE_CONFIG_DIR: config };
  let session: Session | undefined = undefined;
  try {
    const installation = await claudeInstallation();
    expectAvailable(installation, "claude");
    session = await claudeRuntime.session(installation, { cwd, env: sessionEnv });
    const native = experimentalClaudeNative(session);
    expect(native).not.toBeNull();
    if (native === null) { return; }

    const settings = await native.request("get_settings");
    expect(settings.response.body.kind).toBe("accepted");
    const nativeMessage = settings.response.body.kind === "accepted" ? asRecord(settings.response.body.native) : null;
    const response = asRecord(nativeMessage?.response);
    const payload = asRecord(response?.response);
    expect(payload).not.toBeNull();
    expect(asRecord(payload?.effective)?.env).toBe("[redacted]");
    const sources = Array.isArray(payload?.sources) ? payload.sources : [];
    for (const source of sources) {
      const sourceSettings = asRecord(asRecord(source)?.settings);
      if (sourceSettings !== null && "env" in sourceSettings) {
        expect(sourceSettings.env).toBe("[redacted]");
      }
    }
    expect(JSON.stringify(settings)).not.toContain(secret);
    expect(JSON.stringify(session.records())).not.toContain(secret);
    expect(session.records().some((record) => record.kind === "request" && record.id === settings.request.id)).toBe(true);
    expect(session.records().some((record) => record.kind === "response" && record.requestId === settings.request.id)).toBe(true);

    const unsupported = await native.request("oar_native_probe");
    expect(unsupported.response.body).toMatchObject({ kind: "rejected", code: "runtime_refused" });
    const failureNative = asRecord(unsupported.response.body.kind === "rejected" ? unsupported.response.body.native : null);
    expect(asRecord(failureNative?.response)).toMatchObject({ subtype: "error", error_code: "unsupported_request" });

    expect(await promptAndWait(session, "native control follow-up")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    expect(JSON.stringify(session.records())).not.toContain(secret);
  } finally {
    await session?.dispose();
    await provider.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
    await rm(config, { recursive: true, force: true, maxRetries: 5 });
  }
}, 120_000);
