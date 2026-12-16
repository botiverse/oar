/* oxlint-disable import/max-dependencies, typescript/promise-function-async -- A status read wires the ACP process, its deadline and the local fallback; deadline callbacks return native SDK promises. */
import { client as createClient, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { AuthStatus, AuthStatusOptions, AuthStatusReader } from "../../contracts/login.js";
import { startAcpProcess, withAcpDeadline } from "../../shared/acp/process.js";
import { remainingMs } from "../../shared/deadline.js";
import { environmentHome } from "../../shared/environment-home.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { withQueryDeadline, type OwnQueryProcess } from "../../shared/executable/query.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { vibeAcpArgs } from "./session.js";

/** What Vibe's own status query says (`vibe.acp.agent`, `_handle_ext_method`). */
const LIVE_SOURCE = "vibe-acp _auth/status";
const LOCAL_SOURCE = "Mistral Vibe local credential configuration";
/**
 * The extension name carries ACP's `_` prefix on the wire: `auth/status`
 * answers `-32601 Method not found` and `_auth/status` answers the report
 * (probed 3.2.3, 2026-12-16).
 */
const STATUS_METHOD = "_auth/status";
/** `initialize` is 2.5 to 3.3 s cold and the status call answers from local state, so a status read is one short process. */
const QUERY_TIMEOUT_MS = 30_000;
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

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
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
 * Vibe's own `_auth/status` answer as OAR's status. `authenticated` is Vibe's
 * "the active provider can be used" and `authState` says on what: a stored
 * sign-in is `logged_in`, nothing at all is `logged_out`, and a key Vibe only
 * found (process environment, `$VIBE_HOME/.env`, a provider it does not sign
 * out of) is presence, not a verified login, so it stays `unknown` with a
 * `configured` label naming where — never a value.
 */
export function projectVibeAuthStatus(answer: JsonRecord): AuthStatus {
  const authenticated = answer.authenticated === true;
  const state = nonEmpty(answer.authState);
  const configError = nonEmpty(answer.configError);
  const withError = (detail: string): string => configError === undefined ? detail : `${detail} Vibe also reports a configuration error: ${configError}`;
  if (state === "cli_oidc" || state === "os_keyring") {
    return authenticated
      ? { kind: "logged_in", source: LIVE_SOURCE, account: { credential: "account", method: state } }
      : { kind: "logged_out", source: LIVE_SOURCE, detail: withError(`Vibe reports authState ${state} without a usable credential.`) };
  }
  if (state === "signed_out") {
    return { kind: "logged_out", source: LIVE_SOURCE, detail: withError("Vibe reports no sign-in, key or credential for the active provider.") };
  }
  if (state === "process_env") {
    return {
      kind: "unknown",
      source: LIVE_SOURCE,
      configured: ["process environment"],
      detail: withError("Vibe found the active provider's key in the process environment; a present key says nothing about whether the provider accepts it."),
    };
  }
  if (state === "vibe_home_env_file") {
    return {
      kind: "unknown",
      source: LIVE_SOURCE,
      configured: ["$VIBE_HOME/.env"],
      detail: withError("Vibe found the active provider's key in `$VIBE_HOME/.env`; a present key says nothing about whether the provider accepts it."),
    };
  }
  if (state === "unsupported_provider") {
    return {
      kind: "unknown",
      source: LIVE_SOURCE,
      configured: ["active provider"],
      detail: withError("A credential for the active provider is present, but Vibe reports that provider as unsupported for its own sign-out, so it claims no login."),
    };
  }
  if (state === "auth_not_required") {
    return { kind: "unknown", source: LIVE_SOURCE, detail: withError("The active provider declares no credential, so there is no login state to report.") };
  }
  return { kind: "unknown", source: LIVE_SOURCE, detail: withError(`Vibe reported auth state ${JSON.stringify(state ?? null)}.`) };
}

/** One `vibe-acp` process for one status read, killed by the query deadline's owner. */
async function readLiveStatus(
  command: string,
  options: AuthStatusOptions & { readonly signal?: AbortSignal },
  deadline: number,
  signal: AbortSignal,
  own: OwnQueryProcess,
): Promise<AuthStatus> {
  const runtime = own(startAcpProcess(command, vibeAcpArgs(), createClient({ name: "oar" }), {
    env: sessionEnvironment(options.env),
    inheritStderr: false,
    redact: () => `${LIVE_SOURCE} query failed`,
  }));
  const initialize = methods.agent.initialize;
  await withAcpDeadline(runtime, initialize, remainingMs(deadline, LIVE_SOURCE), (requestOptions) => runtime.connection.agent.request(initialize, {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "oar", version: "0.0.0" },
  }, requestOptions));
  signal.throwIfAborted();
  // No session: the status is one extension call on an initialized connection.
  const answer = await withAcpDeadline(runtime, STATUS_METHOD, remainingMs(deadline, LIVE_SOURCE), (requestOptions) => runtime.connection.agent.request(STATUS_METHOD, {}, requestOptions));
  return projectVibeAuthStatus(asRecord(answer) ?? {});
}

/**
 * Local credential configuration Vibe reads, never a status: a present key
 * says nothing about whether the provider accepts it. A provider key variable
 * found in the session environment or `$VIBE_HOME/.env` is a `configured`
 * label by name; no value is returned, validated or sent. Used when Vibe's own
 * status query cannot be run or does not answer.
 */
export const vibeLocalAuthStatus: AuthStatusReader = async (
  _installation: AvailableInstallation,
  options: AuthStatusOptions = {},
): Promise<AuthStatus> => {
  const env = sessionEnvironment(options.env);
  const configuredHome = environmentValue(env, "VIBE_HOME");
  const home = present(configuredHome) ? configuredHome : path.join(environmentHome(env), ".vibe");
  const homeLabel = present(configuredHome) ? "$VIBE_HOME" : "~/.vibe";
  const status = await withQueryDeadline<AuthStatus>(LOCAL_SOURCE, options.timeoutMs ?? 5000, async () => {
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
      source: LOCAL_SOURCE,
      ...(configured.length === 0 ? {} : { configured }),
      detail: [
        `Vibe's own status query (${STATUS_METHOD}) is not part of this answer, so these labels are configuration only, never a login state.`,
        ...(unset.length === 0 ? [] : [`No value is set for ${unset.join(", ")} in the session environment or ${homeLabel}/.env.`]),
        KEYRING,
      ].join(" "),
    };
  }, { kind: "unknown", source: LOCAL_SOURCE, detail: `Mistral Vibe credential presence could not be read in time. ${KEYRING}` });
  return status;
};

/**
 * Vibe's own status, asked of `vibe-acp` as `_auth/status` on one short
 * process (3.2.3 answers it; 3.2.1 has no such query and answers `-32601`).
 * Not declared `localOnly`: the read starts a runtime process. A build that
 * does not answer, a process that does not start, or a timeout falls back to
 * the local configuration labels.
 */
export const vibeAuthStatus: AuthStatusReader = async (
  installation: AvailableInstallation,
  options: AuthStatusOptions & { readonly signal?: AbortSignal } = {},
): Promise<AuthStatus> => {
  if (installation.via !== "executable") {
    return vibeLocalAuthStatus(installation, options);
  }
  const timeoutMs = options.timeoutMs ?? QUERY_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const live = await withQueryDeadline<AuthStatus | null>(LIVE_SOURCE, timeoutMs, async (signal, own) => {
    try {
      return await readLiveStatus(installation.command, options, deadline, signal, own);
    } catch {
      return null;
    }
  }, null, options.signal).catch(() => null);
  return live ?? vibeLocalAuthStatus(installation, options);
};
