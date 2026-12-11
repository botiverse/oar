import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { AuthStatus, AuthStatusOptions, AuthStatusReader } from "../../contracts/login.js";
import { environmentHome } from "../../shared/environment-home.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { withQueryDeadline } from "../../shared/executable/query.js";

const SOURCE = "Mistral Vibe local credential configuration";
/** The key variable of Vibe's built-in `mistral` provider (`DEFAULT_MISTRAL_API_ENV_KEY` in 3.2.1). */
const DEFAULT_KEY_VARIABLE = "MISTRAL_API_KEY";
const KEYRING = "A browser sign-in, an OIDC session and a key saved by `vibe --setup` live in the OS keyring, which OAR does not read.";

/** `api_key_env_var` of a `[[providers]]` entry: a basic or a literal string, on a line of its own, with an optional comment. */
const API_KEY_ENV = /^[ \t]*api_key_env_var[ \t]*=[ \t]*["']([A-Za-z_][A-Za-z0-9_]*)["'](?:[ \t]*#.*)?[ \t]*\r?$/gmu;
const CREDENTIAL_COMMAND = /^[ \t]*credential_command[ \t]*=[ \t]*\[(?![ \t\r\n]*\])/mu;
const DOTENV_LINE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(.*)$/u;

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

/** The key variables a `config.toml` names, in file order. */
export function parseVibeProviderKeyVariables(text: string): readonly string[] {
  const names = new Set<string>();
  for (const matched of text.matchAll(API_KEY_ENV)) {
    if (matched[1] !== undefined) { names.add(matched[1]); }
  }
  return [...names];
}

/** Whether a `[[providers]]` entry fetches its credential with a non-empty `credential_command`. */
export function vibeUsesCredentialCommand(text: string): boolean {
  return CREDENTIAL_COMMAND.test(text);
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Local credential configuration Vibe 3.2.1 reads, never a status: Vibe
 * answers no status query over ACP, and a present key says nothing about
 * whether the provider accepts it. A provider key variable found in the
 * session environment or `$VIBE_HOME/.env` is a `configured` label by name;
 * no value is returned, validated or sent.
 */
export const vibeAuthStatus: AuthStatusReader = Object.assign(async (
  _installation: AvailableInstallation,
  options: AuthStatusOptions = {},
): Promise<AuthStatus> => {
  const env = sessionEnvironment(options.env);
  const configuredHome = environmentValue(env, "VIBE_HOME");
  const home = present(configuredHome) ? configuredHome : path.join(environmentHome(env), ".vibe");
  const homeLabel = present(configuredHome) ? "$VIBE_HOME" : "~/.vibe";
  const status = await withQueryDeadline<AuthStatus>("Mistral Vibe credential presence", options.timeoutMs ?? 5000, async () => {
    const dotenv = parseVibeDotenv((await readOptional(path.join(home, ".env"))) ?? "");
    const config = (await readOptional(path.join(home, "config.toml"))) ?? "";
    // A label does not select the active provider: Vibe resolves the provider of
    // `active_model` and then its variable, so every variable named is read.
    const variables = [...new Set([DEFAULT_KEY_VARIABLE, ...parseVibeProviderKeyVariables(config)])];
    // A non-empty process value wins over the .env entry, as in Vibe's `load_dotenv_values`.
    const inEnvironment = (name: string): boolean => present(environmentValue(env, name));
    const found = variables.filter((name) => inEnvironment(name) || present(dotenv[name]));
    const command = vibeUsesCredentialCommand(config);
    const configured = [
      ...found.map((name) => inEnvironment(name) ? `environment: ${name}` : `${homeLabel}/.env ${name}`),
      ...(command ? [`${homeLabel}/config.toml credential_command`] : []),
    ];
    const unset = variables.filter((name) => !found.includes(name));
    return {
      kind: "unknown",
      source: SOURCE,
      ...(configured.length === 0 ? {} : { configured }),
      detail: [
        `Vibe 3.2.1 answers no status query over ACP${configured.length === 0 ? "" : ", so these are not checked"}.`,
        ...(unset.length === 0 ? [] : [`No value is set for ${unset.join(", ")} in the session environment or ${homeLabel}/.env.`]),
        KEYRING,
      ].join(" "),
    };
  }, { kind: "unknown", source: SOURCE, detail: `Mistral Vibe credential presence could not be read in time. ${KEYRING}` });
  return status;
}, { localOnly: true as const });
