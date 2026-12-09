import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import {
  parseVibeDotenv,
  parseVibeProviderKeyVariables,
  vibeAuthStatus,
} from "../../packages/oar/src/runtimes/vibe/auth.js";

const tempDirs: string[] = [];
// Vibe reads the real environment, so every case deletes the host key first.
const NO_HOST_KEY = { MISTRAL_API_KEY: null } as const;
const installation: AvailableInstallation = { kind: "available", via: "executable", command: "/bin/vibe-acp", version: "3.2.1" };

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-vibe-auth-"));
  tempDirs.push(dir);
  return dir;
}

function vibeHomeWith(files: Readonly<Record<string, string>>): string {
  const vibeHome = path.join(scratch(), "vibe");
  mkdirSync(vibeHome, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(path.join(vibeHome, name), text);
  }
  return vibeHome;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parses a Vibe .env without evaluating it", () => {
  expect(parseVibeDotenv("MISTRAL_API_KEY=\"abc\"\n# comment\nVIBE_CUSTOM_CONSOLE_URL=https://console.example\nEMPTY=\n")).toEqual({
    MISTRAL_API_KEY: "abc",
    VIBE_CUSTOM_CONSOLE_URL: "https://console.example",
    EMPTY: "",
  });
});

test("reads the key variables a config.toml provider names", () => {
  const config = [
    'active_model = "aimock-model"',
    "[[providers]]",
    'name = "aimock"',
    'api_key_env_var = "AIMOCK_API_KEY"',
    "[[providers]]",
    'name = "mistral"',
    'api_key_env_var = "MISTRAL_API_KEY"',
  ].join("\n");
  expect(parseVibeProviderKeyVariables(config)).toEqual(["AIMOCK_API_KEY", "MISTRAL_API_KEY"]);
  expect(parseVibeProviderKeyVariables("active_model = \"x\"")).toEqual([]);
});

test("MISTRAL_API_KEY in the environment is a signed-in API key", async () => {
  const status = await vibeAuthStatus(installation, { env: { MISTRAL_API_KEY: "aimock", VIBE_HOME: vibeHomeWith({}) } });
  expect(status).toMatchObject({ kind: "logged_in", account: { credential: "api_key", method: "MISTRAL_API_KEY" } });
});

test("a key in $VIBE_HOME/.env counts too, and VIBE_HOME is the state directory itself", async () => {
  const vibeHome = vibeHomeWith({ ".env": "MISTRAL_API_KEY=aimock\n" });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome } });
  expect(status).toMatchObject({ kind: "logged_in", account: { method: "$VIBE_HOME/.env MISTRAL_API_KEY" } });
});

test("a provider's own key variable is reported by name, never by value", async () => {
  const vibeHome = vibeHomeWith({ "config.toml": '[[providers]]\nname = "custom"\napi_key_env_var = "CUSTOM_KEY"\n' });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome, CUSTOM_KEY: "aimock" } });
  expect(status).toMatchObject({ kind: "logged_in", account: { credential: "api_key", method: "CUSTOM_KEY" } });
  expect(JSON.stringify(status)).not.toContain("aimock");
});

test("nothing readable stays unknown, because a browser sign-in lives in the OS keyring", async () => {
  const vibeHome = vibeHomeWith({ "config.toml": '[[providers]]\nname = "mistral"\napi_key_env_var = "MISTRAL_API_KEY"\n' });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome } });
  expect(status.kind).toBe("unknown");
  expect(status).toMatchObject({ source: "Mistral Vibe local credential configuration" });
  expect(JSON.stringify(status)).toContain("OS keyring");
});

test("a provider that fetches its key with credential_command is reported as configured", async () => {
  const vibeHome = vibeHomeWith({ "config.toml": '[[providers]]\nname = "custom"\ncredential_command = ["sh", "-c", "print-key"]\n' });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome } });
  expect(status.kind).toBe("unknown");
  expect(JSON.stringify(status)).toContain("credential_command");
  expect(JSON.stringify(status)).not.toContain("print-key");
});
