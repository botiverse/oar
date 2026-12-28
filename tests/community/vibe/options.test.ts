/* oxlint-disable typescript/no-unsafe-call -- The shared refusal matrix is intentionally exercised through dynamic entries. */
import { expect, test } from "vitest";
import { UnsupportedOptionError } from "../../../packages/oar/src/contracts/errors.js";
import { refuseSessionOptions } from "../../../packages/oar/src/shared/session-options.js";
import { vibeRefusedSessionOptions } from "../../../packages/oar/src/community/vibe/options.js";
import { vibeAcpProfile } from "../../../packages/oar/src/community/vibe/session.js";

test("every declared refusal rejects an open that gives the option", () => {
  const given: Readonly<Record<string, Parameters<typeof refuseSessionOptions>[1]>> = {
    launchArgs: { cwd: "/work", launchArgs: ["--auto-approve"] },
    modelRequests: { cwd: "/work", modelRequests: "latest" },
    mcpServerCredentials: { cwd: "/work", mcpServers: [{ name: "echo", command: "node", args: [], env: { TOKEN: "secret" } }] },
    fork: { cwd: "/work", fork: { through: "anchor" }, resume: "source" },
    additionalDirectories: { cwd: "/work", additionalDirectories: ["/other"] },
    appendSystemPrompt: { cwd: "/work", appendSystemPrompt: "be brief" },
    systemPrompt: { cwd: "/work", systemPrompt: "you are a reviewer" },
    disallowedTools: { cwd: "/work", disallowedTools: ["bash"] },
    goals: { cwd: "/work", goals: true },
    name: { cwd: "/work", name: "release audit" },
    openReadbackTimeoutMs: { cwd: "/work", openReadbackTimeoutMs: 60_000 },
    outputSchema: { cwd: "/work", outputSchema: { type: "object" } },
    serviceTier: { cwd: "/work", serviceTier: "priority" },
    effortFallback: { cwd: "/work", effort: "high", effortFallback: "lower" },
    userConfiguration: { cwd: "/work", userConfiguration: "exclude" },
    nativeMemoryDefault: { cwd: "/work", nativeMemoryDefault: "off" },
    sessionLogUpload: { cwd: "/work", sessionLogUpload: "off" },
    maxTokens: { cwd: "/work", maxTokens: 4096 },
    nativePermissions: { cwd: "/work", nativePermissions: "inherit" },
    userQuestions: { cwd: "/work", userQuestions: "host" },
    endTurnProcessesOnAbort: { cwd: "/work", endTurnProcessesOnAbort: true },
    ephemeral: { cwd: "/work", ephemeral: true },
  };
  expect(Object.keys(vibeRefusedSessionOptions).toSorted()).toEqual(Object.keys(given).toSorted());
  for (const [option, options] of Object.entries(given)) {
    // oxlint-disable-next-line typescript/no-unsafe-call -- Object.entries is intentionally checked against the shared option matrix.
    expect(() => { refuseSessionOptions(vibeRefusedSessionOptions, options); }, option).toThrow(UnsupportedOptionError);
  }
});

test("env and credential-free MCP servers are accepted", () => {
  expect(() => {
    refuseSessionOptions(vibeRefusedSessionOptions, {
      cwd: "/work",
      env: { MISTRAL_API_KEY: "aimock", VIBE_HOME: "/tmp/vibe" },
      mcpServers: [
        { name: "echo", command: "node", args: ["echo.mjs"], env: {} },
        { type: "http", name: "echo-http", url: "http://127.0.0.1:1/mcp" },
      ],
    });
  }).not.toThrow();
});

test("the profile carries the probed handshake facts", () => {
  expect(vibeAcpProfile.args).toBeTypeOf("function");
  expect(vibeAcpProfile.modelViaConfigOption).toBe(true);
  // A session keeps its own directory: session/list lists cwd and a load
  // naming another one does not say which its tools use.
  expect(vibeAcpProfile.resumeKeepsSessionCwd).toBe(true);
  // No queue and no steer: -32603 "A turn is already running".
  expect(vibeAcpProfile.steerParams).toBeUndefined();
  expect(vibeAcpProfile.capabilities).toEqual({ queue: { durable: false }, attribution: "opaque" });
  expect(vibeAcpProfile.requestTimeoutMs).toBe(30_000);
  expect(vibeAcpProfile.detachOnDispose).toBeUndefined();
  expect(vibeAcpProfile.terminalShellCommand).toBeUndefined();
  expect(vibeAcpProfile.compaction).toBeUndefined();
});
