import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { AuthStatus, AuthStatusOptions, AuthStatusReader } from "../../contracts/login.js";
import { environmentHome } from "../../shared/environment-home.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { withQueryDeadline } from "../../shared/executable/query.js";

const SOURCE = "Mistral Vibe local credential configuration";
const SCOPE = "A browser sign-in is kept in the OS keyring, which OAR does not read; provider keys in the environment, $VIBE_HOME/.env or config.toml providers are what this reads.";

/** The provider-key variables `[[providers]]` entries name (config.toml `api_key_env_var`). */
const API_KEY_ENV = /^[ \t]*api_key_env_var[ \t]*=[ \t]*"([A-Za-z_][\w]*)"[ \t]*$/mu;
const CREDENTIAL_COMMAND = /^[ \t]*credential_command[ \t]*=[ \t]*\[/mu;
const DOTENV_LINE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][\w]*)[ \t]*=[ \t]*(.*)$/u;

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function unquote(value: string): string {
  return value.replace(/^(['"])(.*)\1$/u, "$2");
}

/** `KEY=value` lines of a Vibe `.env`, values unquoted, nothing evaluated. */
export function parseVibeDotenv(text: string): Readonly<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const matched = DOTENV_LINE.exec(line);
    if (matched?.[1] !== undefined && matched[2] !== undefined) {
      values[matched[1]] = unquote(matched[2].trim());
    }
  }
  return values;
}

/** The provider-key variables a `config.toml` names. */
export function parseVibeProviderKeyVariables(text: string): readonly string[] {
  const names = new Set<string>();
  for (const matched of text.matchAll(new RegExp(API_KEY_ENV.source, "gmu"))) {
    if (matched[1] !== undefined) { names.add(matched[1]); }
  }
  return [...names];
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Whether a credential is configured where Vibe reads one: `MISTRAL_API_KEY`
 * in the environment, `$VIBE_HOME/.env`, or a key variable a `config.toml`
 * provider names. Presence only: no value is returned, validated or sent.
 */
export const vibeAuthStatus: AuthStatusReader = Object.assign(async (
  _installation: AvailableInstallation,
  options: AuthStatusOptions = {},
): Promise<AuthStatus> => {
  const env = sessionEnvironment(options.env);
  const vibeHome = present(environmentValue(env, "VIBE_HOME"))
    ? environmentValue(env, "VIBE_HOME") ?? ""
    : path.join(environmentHome(env), ".vibe");
  const status = await withQueryDeadline<AuthStatus>("Mistral Vibe credential presence", options.timeoutMs ?? 5000, async () => {
    const dotenv = parseVibeDotenv((await readOptional(path.join(vibeHome, ".env"))) ?? "");
    const config = (await readOptional(path.join(vibeHome, "config.toml"))) ?? "";
    const keyVariables = parseVibeProviderKeyVariables(config);
    const fromEnvironment = env.MISTRAL_API_KEY;
    const fromDotenv = dotenv.MISTRAL_API_KEY;
    if (present(fromEnvironment) || present(fromDotenv)) {
      return {
        kind: "logged_in",
        source: SOURCE,
        account: { credential: "api_key", method: present(fromEnvironment) ? "MISTRAL_API_KEY" : "$VIBE_HOME/.env MISTRAL_API_KEY" },
      };
    }
    const providerVariable = keyVariables.find((name) => present(environmentValue(env, name)) || present(dotenv[name]));
    if (providerVariable !== undefined) {
      return { kind: "logged_in", source: SOURCE, account: { credential: "api_key", method: providerVariable } };
    }
    const configured = [
      ...(keyVariables.length === 0 ? [] : [`config.toml providers name ${keyVariables.join(", ")}; none is set`]),
      ...(CREDENTIAL_COMMAND.test(config) ? ["config.toml provider fetches its key with credential_command"] : []),
      "the OS keyring is not read",
    ];
    return {
      kind: "unknown",
      source: SOURCE,
      configured,
      detail: `No Mistral Vibe API key was found. Vibe 3.2.1 answers no status query over ACP. ${SCOPE}`,
    };
  }, { kind: "unknown", source: SOURCE, detail: "Mistral Vibe credential presence could not be read in time" });
  return status;
}, { localOnly: true as const });
