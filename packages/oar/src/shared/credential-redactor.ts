/* oxlint-disable import/prefer-default-export -- Shared named helper. */
import type { SessionOptions } from "../contracts/session.js";
import { environmentValue } from "./environment.js";
import { redactText } from "./redact-text.js";

const CREDENTIAL_WORDS = new Set(["KEY", "APIKEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "PASSPHRASE", "CREDENTIAL", "CREDENTIALS", "COOKIE", "PWD"]);
const AUTH_HEADERS = new Set(["AUTHORIZATION", "PROXY-AUTHORIZATION"]);
const CREDENTIAL_NAMES = new Set(["PGPASSWORD", "AWS_BEARER_TOKEN_BEDROCK"]);
const CREDENTIAL_PREFIXES = ["BOTTEGA_KEY_"] as const;
const CUSTOM_HEADER_NAMES = new Set(["ANTHROPIC_CUSTOM_HEADERS"]);
const CREDENTIAL_MIN_LENGTH = 8;
const PATH_VALUE = /^(?:\/|~\/|[a-z]:\\)/iu;

function credentialValue(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length >= CREDENTIAL_MIN_LENGTH && !PATH_VALUE.test(value);
}

function authSchemeToken(value: string): string | undefined {
  return /^\s*\S+\s+(.+?)\s*$/u.exec(value)?.[1];
}

function isCredentialEnvName(upper: string): boolean {
  return CREDENTIAL_WORDS.has(upper.split("_").at(-1) ?? "")
    || CREDENTIAL_NAMES.has(upper)
    || CREDENTIAL_PREFIXES.some((prefix) => upper.startsWith(prefix) && upper.length > prefix.length);
}

/** Parse newline-separated `Name: Value` header lists (such as `ANTHROPIC_CUSTOM_HEADERS`). */
function addCustomHeaders(raw: string | null | undefined, add: (value: string | null | undefined) => void): void {
  if (typeof raw !== "string") { return; }
  add(raw);
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed !== "") {
      add(trimmed);
      const separator = trimmed.indexOf(":");
      if (separator > 0) {
        const headerName = trimmed.slice(0, separator).trim().toUpperCase();
        const headerValue = trimmed.slice(separator + 1).trim();
        add(headerValue);
        if (AUTH_HEADERS.has(headerName)) { add(authSchemeToken(headerValue)); }
      }
    }
  }
}

/** A connection string proves its password is a credential, regardless of the env name. */
function urlCredentials(value: string | null | undefined): readonly string[] {
  if (typeof value !== "string" || !/^[a-z][a-z\d+.-]*:\/\//iu.test(value) || !URL.canParse(value)) { return []; }
  const parsed = new URL(value);
  if (parsed.password === "") { return []; }
  const passwords = [parsed.password];
  try { passwords.push(decodeURIComponent(parsed.password)); } catch { /* Malformed percent escapes still leave the encoded password protected. */ }
  return [value, ...passwords.filter((password) => password.length >= CREDENTIAL_MIN_LENGTH)];
}

export interface CredentialRedactor {
  /** Private connection redaction input. Never put these values in records or diagnostics. */
  values(this: void): readonly string[];
  add(this: void, value: string | undefined): void;
  redact(this: void, text: string): string;
  redactValue<T>(this: void, value: T): T;
}

/** Explicit session credentials only; runtime-native keys can be added after SDK resolution. */
export function sessionCredentialRedactor(options: Partial<SessionOptions>): CredentialRedactor {
  const known = new Set<string>();
  const add = (value: string | null | undefined): void => { if (credentialValue(value)) { known.add(value); } };
  const env = (entries: SessionOptions["env"]): void => {
    for (const [name, value] of Object.entries(entries ?? {})) {
      const upper = name.toUpperCase();
      if (CUSTOM_HEADER_NAMES.has(upper)) { addCustomHeaders(value, add); }
      else if (isCredentialEnvName(upper)) { add(value); }
      for (const credential of urlCredentials(value)) { known.add(credential); }
    }
  };
  env(options.env);
  for (const server of options.mcpServers ?? []) {
    if (!("type" in server)) { env(server.env); continue; }
    for (const [name, value] of Object.entries(server.headers ?? {})) {
      const upper = name.toUpperCase();
      const authorization = AUTH_HEADERS.has(upper);
      if (authorization || CREDENTIAL_WORDS.has(upper.split("-").at(-1) ?? "")) { add(value); }
      if (authorization) { add(authSchemeToken(value)); }
    }
  }
  let values = [...known].toSorted((left, right) => right.length - left.length);
  const redact = (text: string): string => values.reduce((result, value) => result.replaceAll(value, "[redacted]"), text);
  return {
    values: () => values,
    add(value) {
      if (credentialValue(value) && !known.has(value)) {
        known.add(value);
        values = [...known].toSorted((left, right) => right.length - left.length);
      }
    },
    redact,
    // Most records contain no credentials. Avoid traversing at all without known
    // values, and preserve the original object when the scan finds no match.
    redactValue: (value) => values.length === 0 ? value : redactText(value, redact, (text) => values.some((knownValue) => text.includes(knownValue))),
  };
}

/**
 * Read a named runtime credential from an effective environment (including
 * values inherited from `process.env` when not cleared by `null`) and register
 * it on the redactor with the same length, path, header and URL rules as
 * explicit `SessionOptions.env`.
 */
export function readEnvironmentCredential(
  env: Readonly<NodeJS.ProcessEnv>,
  name: string,
  redactor?: Pick<CredentialRedactor, "add">,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const value = environmentValue(env, name, platform);
  if (redactor !== undefined) {
    if (CUSTOM_HEADER_NAMES.has(name.toUpperCase())) {
      addCustomHeaders(value, (entry) => { if (typeof entry === "string") { redactor.add(entry); } });
    } else {
      redactor.add(value);
    }
    for (const credential of urlCredentials(value)) { redactor.add(credential); }
  }
  return value;
}

export function rememberEnvironmentCredentials(
  redactor: Pick<CredentialRedactor, "add">,
  env: Readonly<NodeJS.ProcessEnv>,
  names: readonly string[],
  platform: NodeJS.Platform = process.platform,
): void {
  for (const name of names) {
    readEnvironmentCredential(env, name, redactor, platform);
  }
}
