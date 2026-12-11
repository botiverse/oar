import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { AvailableInstallation } from "../../../packages/oar/src/contracts/installation.js";
import {
  parseVibeDotenv,
  parseVibeProviderKeyVariables,
  vibeAuthStatus,
  vibeUsesCredentialCommand,
} from "../../../packages/oar/src/community/vibe/auth.js";

const tempDirs: string[] = [];
// The session environment inherits the host's, so every case deletes the host key first.
const NO_HOST_KEY = { MISTRAL_API_KEY: null, CUSTOM_KEY: null } as const;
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

test("a key variable reads the same in a literal string, before a comment and on a CRLF line", () => {
  const config = [
    'api_key_env_var = \'LITERAL_KEY\'',
    'api_key_env_var = "COMMENTED_KEY" # written by hand',
    'api_key_env_var = "CRLF_KEY"',
    "credential_command = []",
    "credential_command = [",
    '  "op", "read", "KEY"',
    "]",
  ].join("\r\n");
  expect(parseVibeProviderKeyVariables(config)).toEqual(["LITERAL_KEY", "COMMENTED_KEY", "CRLF_KEY"]);
  expect(vibeUsesCredentialCommand(config)).toBe(true);
  expect(vibeUsesCredentialCommand('api_key_env_var = "A"\ncredential_command = []\n')).toBe(false);
  expect(vibeUsesCredentialCommand('api_key_env_var = "A"\n')).toBe(false);
});

test("MISTRAL_API_KEY in the environment is configuration, never a login", async () => {
  const status = await vibeAuthStatus(installation, { env: { MISTRAL_API_KEY: "aimock", VIBE_HOME: vibeHomeWith({}) } });
  expect(status).toEqual({
    kind: "unknown",
    source: "Mistral Vibe local credential configuration",
    configured: ["environment: MISTRAL_API_KEY"],
    detail: expect.stringContaining("Vibe 3.2.1 answers no status query over ACP, so these are not checked."),
  });
  expect(JSON.stringify(status)).not.toContain("aimock");
});

test("a key in $VIBE_HOME/.env is a file label, and VIBE_HOME is the state directory itself", async () => {
  const vibeHome = vibeHomeWith({ ".env": "MISTRAL_API_KEY=aimock\n" });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome } });
  expect(status).toMatchObject({ kind: "unknown", configured: ["$VIBE_HOME/.env MISTRAL_API_KEY"] });
  expect(JSON.stringify(status)).not.toContain("aimock");
  expect(JSON.stringify(status)).not.toContain(vibeHome);
});

test("without VIBE_HOME the files come from ~/.vibe", async () => {
  const home = scratch();
  mkdirSync(path.join(home, ".vibe"));
  writeFileSync(path.join(home, ".vibe", ".env"), "export MISTRAL_API_KEY='aimock'\n");
  // The home is read from USERPROFILE on Windows, so both name the scratch one.
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: null, HOME: home, USERPROFILE: home } });
  expect(status).toMatchObject({ kind: "unknown", configured: ["~/.vibe/.env MISTRAL_API_KEY"] });
});

test("a non-empty process value wins over the .env entry, as in Vibe", async () => {
  const vibeHome = vibeHomeWith({ ".env": "MISTRAL_API_KEY=from-file\n" });
  const status = await vibeAuthStatus(installation, { env: { MISTRAL_API_KEY: "from-environment", VIBE_HOME: vibeHome } });
  expect(status).toMatchObject({ kind: "unknown", configured: ["environment: MISTRAL_API_KEY"] });
});

test("a provider's own key variable is labelled by name, never by value", async () => {
  const vibeHome = vibeHomeWith({ "config.toml": '[[providers]]\nname = "custom"\napi_key_env_var = "CUSTOM_KEY"\n' });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome, CUSTOM_KEY: "aimock" } });
  expect(status).toMatchObject({ kind: "unknown", configured: ["environment: CUSTOM_KEY"] });
  expect(JSON.stringify(status)).not.toContain("aimock");
});

test("a key variable config.toml names but nobody sets is named in the detail, not as configured", async () => {
  const vibeHome = vibeHomeWith({
    ".env": "MISTRAL_API_KEY=aimock\n",
    "config.toml": '[[providers]]\nname = "custom"\napi_key_env_var = "UNSET_KEY"\n',
  });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome } });
  expect(status).toMatchObject({
    kind: "unknown",
    configured: ["$VIBE_HOME/.env MISTRAL_API_KEY"],
    detail: expect.stringContaining("No value is set for UNSET_KEY in the session environment or $VIBE_HOME/.env."),
  });
});

test("nothing readable stays unknown without configured, because a sign-in lives in the OS keyring", async () => {
  const vibeHome = vibeHomeWith({ "config.toml": '[[providers]]\nname = "mistral"\napi_key_env_var = "MISTRAL_API_KEY"\n' });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome } });
  expect(status).toEqual({
    kind: "unknown",
    source: "Mistral Vibe local credential configuration",
    detail: "Vibe 3.2.1 answers no status query over ACP. No value is set for MISTRAL_API_KEY in the session environment or $VIBE_HOME/.env. "
      + "A browser sign-in, an OIDC session and a key saved by `vibe --setup` live in the OS keyring, which OAR does not read.",
  });
});

test("an empty value is no key", async () => {
  const vibeHome = vibeHomeWith({ ".env": "MISTRAL_API_KEY=\nCUSTOM_KEY=\"\"\n" });
  const status = await vibeAuthStatus(installation, { env: { MISTRAL_API_KEY: "", VIBE_HOME: vibeHome, CUSTOM_KEY: "  " } });
  expect(status).toMatchObject({ kind: "unknown" });
  expect(status).not.toHaveProperty("account");
  expect(status).not.toHaveProperty("configured");
});

test("a provider that fetches its key with credential_command is a label without the command", async () => {
  const vibeHome = vibeHomeWith({ "config.toml": '[[providers]]\nname = "custom"\ncredential_command = ["sh", "-c", "print-key"]\n' });
  const status = await vibeAuthStatus(installation, { env: { ...NO_HOST_KEY, VIBE_HOME: vibeHome } });
  expect(status).toMatchObject({ kind: "unknown", configured: ["$VIBE_HOME/config.toml credential_command"] });
  expect(JSON.stringify(status)).not.toContain("print-key");
});
