import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createPiCliProviderAuth, createPiRuntime } from "../../packages/oar/src/runtimes/pi/index.js";

const supported = (process.platform === "linux" || process.platform === "darwin") && process.env.OAR_PI_RPC_COMMAND === undefined;

// The same vendor suite runs with the workspace pin and each new Pi candidate.
// Run the CLI from that installation, never a global Pi or a user's profile.
test.runIf(supported && process.env.OAR_TEST === "pi-rpc-aimock")("official Pi exposes the Ultra challenge, disclosure and remote callback prompt", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "oar-pi-ultra-"));
  const env = {
    HOME: home, OAR_PI_AGENT_DIR: path.join(home, "agent"), PI_CODING_AGENT_DIR: null,
    PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_PACKAGE_DIR: null,
  };
  const id = "google-ai-ultra";
  try {
    const pi = createPiRuntime({ execution: "subprocess", command: path.resolve("node_modules/.bin/pi") });
    const installation = await pi.installation({ env });
    if (installation.kind !== "available") { throw new Error("Pi candidate is unavailable"); }
    const auth = createPiCliProviderAuth(installation, { env });
    expect(auth.loginProviders().map((entry) => entry.providerId)).toEqual([id]);

    // Keep only non-secret observations, including when a check fails. Never
    // give a test matcher the challenge URL, terminal transcript or prompt.
    const seen: string[] = [];
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]);
    await expect(auth.login(id, "oauth", {
      signal,
      onEvent(event) {
        seen.push(event.kind);
        if (event.kind === "info" && event.message.includes("Google may log and review prompts and responses.")
          && event.message.includes("https://ai.google.dev/gemini-api/terms#unpaid-services")) {
          seen.push("disclosure");
        }
      },
      async prompt(request) {
        seen.push(request.kind);
        stop.abort();
        return "";
      },
    })).rejects.toThrow("cancelled");
    expect(seen).toEqual(["auth_url", "info", "disclosure", "manual_code"]);
    expect(await auth.status(id)).toEqual({ providerId: id, configured: false });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);
