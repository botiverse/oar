import type { SessionOptions } from "../../contracts/session.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";

/** Native env flag that suppresses agy's detached `--bg-updater` child (literal `"true"` only). */
export const ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";

const SSH_ENV_KEYS = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"] as const;

function hasEnvironmentKey(
  env: Readonly<Record<string, string | null | undefined>> | undefined,
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env === undefined) { return false; }
  if (platform === "win32") {
    const target = name.toUpperCase();
    return Object.entries(env).some(([key, value]) => key.toUpperCase() === target && value !== undefined);
  }
  return Object.hasOwn(env, name) && env[name] !== undefined;
}

/**
 * Default `AGY_CLI_DISABLE_AUTO_UPDATE="true"` on non-update Antigravity spawns
 * unless the caller's overlay (including `null` removal) or inherited env
 * already specifies it, matching case-insensitively on Windows.
 */
export function antigravityEnvOverlay(
  overlay: SessionOptions["env"],
  inherited: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): SessionOptions["env"] {
  if (
    hasEnvironmentKey(overlay, ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV, platform)
    || hasEnvironmentKey(inherited, ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV, platform)
  ) {
    return overlay;
  }
  return { ...overlay, [ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV]: "true" };
}

/** Resolve an Antigravity child environment with the native auto-updater disabled by default. */
export function antigravityEnvironment(
  overlay: SessionOptions["env"],
  inherited: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return sessionEnvironment(antigravityEnvOverlay(overlay, inherited, platform), inherited, platform);
}

/** Whether the caller's environment already names an SSH session (`agy` skips OS keyring when set). */
export function hasAntigravitySshEnv(env: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform = process.platform): boolean {
  return SSH_ENV_KEYS.some((key) => {
    const value = environmentValue(env, key, platform);
    return value !== undefined && value !== "";
  });
}

/**
 * Defense-in-depth child environment for agy's silent ACP tier read:
 * `[sym]` + `[env]` agy 1.5.20 `codeassistclient.sshDetector` switches away
 * from the OS keyring to the plain file store whenever `SSH_CONNECTION`,
 * `SSH_CLIENT`, or `SSH_TTY` is non-empty, so OAR keeps the caller's SSH
 * environment aligned with `agy models` and sessions instead of injecting an
 * SSH marker. Clearing `DISPLAY` and `WAYLAND_DISPLAY` blocks browser launches
 * in `auth.browserUnavailableReason` on Linux without affecting `dbusDetector`.
 */
export function antigravitySilentAuthEnv(
  env: Readonly<NodeJS.ProcessEnv>,
  preserveAutoUpdateEnv = false,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const overlay = { DISPLAY: null, WAYLAND_DISPLAY: null };
  return preserveAutoUpdateEnv ? sessionEnvironment(overlay, env, platform) : antigravityEnvironment(overlay, env, platform);
}
