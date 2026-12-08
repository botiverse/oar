import { readFileSync } from "node:fs";
import path from "node:path";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type {
  AuthStatus,
  AuthStatusOptions,
  AuthStatusReader,
  LoginAccount,
} from "../../contracts/login.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { environmentHome } from "../../shared/environment-home.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { asRecord, parseJson } from "../../shared/json.js";
import { errorMessage, LoginSecrets } from "../../shared/login.js";
import { initializeMspClient, startMspClient } from "./msp-client.js";

const STATUS_SOURCE = "muse serve account/read";
const STATUS_TIMEOUT_MS = 20_000;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Resolve Muse Code's local `settings.json` path without mutating anything. */
export function museSettingsPath(env: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform = process.platform): string {
  const xdgConfig = environmentValue(env, "XDG_CONFIG_HOME", platform);
  if (xdgConfig !== undefined && xdgConfig.length > 0) {
    return path.join(xdgConfig, "muse", "settings.json");
  }
  if (platform === "win32") {
    const appData = environmentValue(env, "APPDATA", platform);
    if (appData !== undefined && appData.length > 0) {
      return path.win32.join(appData, "muse", "settings.json");
    }
  }
  return path.join(environmentHome(env), ".config", "muse", "settings.json");
}

function parseContributorEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) { return undefined; }
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "on") { return true; }
  if (normalized === "0" || normalized === "false" || normalized === "off") { return false; }
  return undefined;
}

/**
 * Observe whether Muse Code's local Contributor mode setting is explicitly on
 * or off (`MUSE_CONTRIBUTOR_MODE`, then `settings.json`'s
 * `contributor_mode_enabled`). Returns `undefined` when unset so OAR never
 * guesses account-side defaults, ZDR, or managed policy.
 */
export function readMuseContributorMode(
  env: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = process.platform,
): boolean | undefined {
  const fromEnv = parseContributorEnv(environmentValue(env, "MUSE_CONTRIBUTOR_MODE", platform));
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  try {
    const raw = readFileSync(museSettingsPath(env, platform), "utf8");
    const parsed = asRecord(parseJson(raw));
    return typeof parsed?.contributor_mode_enabled === "boolean" ? parsed.contributor_mode_enabled : undefined;
  } catch {
    return undefined;
  }
}

/** Project MSP `account/read` (`AccountState`) into OAR `AuthStatus`. */
export function projectMuseAccountState(result: unknown, env: Readonly<NodeJS.ProcessEnv>): AuthStatus {
  const record = asRecord(result);
  const state = text(record?.state);
  if (state === undefined) {
    return { kind: "unknown", source: STATUS_SOURCE, detail: "muse serve account/read returned no account state" };
  }
  if (state === "loggedOut") {
    return { kind: "logged_out", source: STATUS_SOURCE };
  }
  const label = text(record?.label);
  if (state === "envKey" || state === "apiKey") {
    return {
      kind: "logged_in",
      source: STATUS_SOURCE,
      account: {
        credential: "api_key",
        method: state,
        ...(label !== undefined && label.includes("@") ? { email: label } : {}),
      },
    };
  }
  if (state === "accountLogin") {
    const trainingOptIn = readMuseContributorMode(env);
    const account: LoginAccount = {
      credential: "account",
      method: state,
      ...(label !== undefined && label.includes("@") ? { email: label } : {}),
      ...(trainingOptIn === undefined ? {} : { trainingOptIn }),
    };
    return { kind: "logged_in", source: STATUS_SOURCE, account };
  }
  return {
    kind: "logged_in",
    source: STATUS_SOURCE,
    account: { method: state },
  };
}

export async function readMuseAuthStatus(
  installation: AvailableInstallation,
  options: AuthStatusOptions = {},
): Promise<AuthStatus> {
  if (installation.via !== "executable") {
    return { kind: "unknown", detail: "not a machine-installed executable" };
  }
  const env = sessionEnvironment(options.env);
  const timeoutMs = options.timeoutMs ?? STATUS_TIMEOUT_MS;
  const secrets = new LoginSecrets();
  try {
    return await withQueryDeadline<AuthStatus>("Muse auth status", timeoutMs, async (_signal, own) => {
      const client = own(startMspClient(installation.command, options.env, undefined, {
        inheritStderr: false,
        killTree: true,
        shutdown: "stdin",
        serveArgs: ["--provider", "meta", "--disable-sandbox"],
        redact: (line) => secrets.redact(line),
      }));
      await client.spawned;
      client.handle({ onNotification: () => {}, onServerRequest: () => {} });
      await initializeMspClient(client, "oar_auth", true);
      const state = await client.request("account/read");
      return projectMuseAccountState(state, env);
    }, { kind: "unknown", source: STATUS_SOURCE, detail: "Muse auth status timed out" });
  } catch (error) {
    return { kind: "unknown", source: STATUS_SOURCE, detail: secrets.line(errorMessage(error)) };
  }
}

export const museAuthStatus: AuthStatusReader = async (installation, options = {}) => {
  const status = await readMuseAuthStatus(installation, options);
  return status;
};
