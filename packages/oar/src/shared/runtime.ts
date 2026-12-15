import type { AvailableInstallation, InstallationProbe } from "../contracts/installation.js";
import type { RuntimeLogin } from "../contracts/login.js";
import type { RuntimePlacementOptions } from "../contracts/placement.js";
import type { Dictation } from "../contracts/dictation.js";
import type { ProviderLoginInteraction, ProviderLoginPrompt } from "../contracts/provider-auth.js";
import { defineRuntime, type DefinedRuntime, type RuntimeDefinition } from "../contracts/runtime.js";
import type { SessionOptions } from "../contracts/session-options.js";
import { sessionCredentialRedactor } from "./credential-redactor.js";

interface EnvQueryOptions {
  readonly env?: SessionOptions["env"];
}

type OptionalEnvQuery<O extends EnvQueryOptions, R> =
  ((installation: AvailableInstallation, options?: O) => Promise<R>) & { readonly localOnly?: true };

type RequiredEnvQuery<O extends EnvQueryOptions, R> =
  (installation: AvailableInstallation, options: O) => Promise<R>;

/**
 * Wrap a read-only runtime query `(installation, options?) => Promise<R>` so
 * both its resolved result and any thrown error pass through
 * `sessionCredentialRedactor` for `options.env`, preserving static metadata
 * such as `AuthStatusReader.localOnly`.
 */
export function redactEnvQuery<O extends EnvQueryOptions, R>(
  reader: ((installation: AvailableInstallation, options?: O) => Promise<R>) & { readonly localOnly: true },
): ((installation: AvailableInstallation, options?: O) => Promise<R>) & { readonly localOnly: true };
export function redactEnvQuery<O extends EnvQueryOptions, R>(
  reader: OptionalEnvQuery<O, R>,
): OptionalEnvQuery<O, R>;
export function redactEnvQuery<O extends EnvQueryOptions, R>(
  reader: RequiredEnvQuery<O, R>,
): RequiredEnvQuery<O, R>;
export function redactEnvQuery<O extends EnvQueryOptions, R>(
  reader: OptionalEnvQuery<O, R> | (RequiredEnvQuery<O, R> & { readonly localOnly?: true }),
): OptionalEnvQuery<O, R> {
  const wrapped = async (installation: AvailableInstallation, options?: O): Promise<R> => {
    const credentials = sessionCredentialRedactor(options?.env === undefined ? {} : { env: options.env });
    try {
      // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Forward caller options unchanged for both optional- and required-options query signatures.
      const invoke = reader as (target: AvailableInstallation, queryOptions?: O) => Promise<R>;
      return credentials.redactValue(await invoke(installation, options));
    } catch (error) {
      throw credentials.redactValue(error);
    }
  };
  return reader.localOnly === true ? Object.assign(wrapped, { localOnly: true as const }) : wrapped;
}

function redactInstallation(probe: InstallationProbe): InstallationProbe {
  return async (options) => {
    const credentials = sessionCredentialRedactor(options?.env === undefined ? {} : { env: options.env });
    try {
      return credentials.redactValue(await probe(options));
    } catch (error) {
      throw credentials.redactValue(error);
    }
  };
}

function redactLoginPrompt(prompt: ProviderLoginPrompt, redactValue: <T>(value: T) => T): ProviderLoginPrompt {
  const { signal, ...fields } = prompt;
  const redacted = redactValue(fields);
  if (redacted === fields) { return prompt; }
  return signal === undefined ? redacted : { ...redacted, signal };
}

function redactRuntimeLogin(login: RuntimeLogin): RuntimeLogin {
  return async (installation, interaction, options) => {
    const credentials = sessionCredentialRedactor(options?.env === undefined ? {} : { env: options.env });
    const wrappedInteraction: ProviderLoginInteraction = credentials.values().length === 0
      ? interaction
      : {
        ...(interaction.signal === undefined ? {} : { signal: interaction.signal }),
        onEvent: (event) => { interaction.onEvent(credentials.redactValue(event)); },
        prompt: async (prompt) => {
          const answer = await interaction.prompt(redactLoginPrompt(prompt, credentials.redactValue));
          return answer;
        },
      };
    try {
      return credentials.redactValue(await login(installation, wrappedInteraction, options));
    } catch (error) {
      throw credentials.redactValue(error);
    }
  };
}

function redactDictation(service: Dictation): Dictation {
  const transcribe = redactEnvQuery(service.transcribe);
  return {
    sources: redactEnvQuery(service.sources),
    async transcribe(installation, options) {
      // Capture the chosen destination before a lazy adapter import can yield.
      const result = await transcribe(installation, { ...options, source: { ...options.source } });
      return result;
    },
  };
}

/**
 * Wrap every non-session `options.env` method present on a runtime definition
 * before handing it to `defineRuntime`, so `withPlacement()` keeps the same
 * redaction boundary automatically.
 */
export function redactRuntimeReaders<const T extends RuntimeDefinition>(runtime: T): T {
  return {
    ...runtime,
    ...(runtime.installation === undefined ? {} : { installation: redactInstallation(runtime.installation) }),
    ...(runtime.dictation === undefined ? {} : { dictation: redactDictation(runtime.dictation) }),
    ...(runtime.listModels === undefined ? {} : { listModels: redactEnvQuery(runtime.listModels) }),
    ...(runtime.skills === undefined ? {} : { skills: redactEnvQuery(runtime.skills) }),
    ...(runtime.commands === undefined ? {} : { commands: redactEnvQuery(runtime.commands) }),
    ...(runtime.mcpServers === undefined ? {} : { mcpServers: redactEnvQuery(runtime.mcpServers) }),
    ...(runtime.tools === undefined ? {} : { tools: redactEnvQuery(runtime.tools) }),
    ...(runtime.accountUsage === undefined ? {} : { accountUsage: redactEnvQuery(runtime.accountUsage) }),
    ...(runtime.redeemLimitReset === undefined ? {} : { redeemLimitReset: redactEnvQuery(runtime.redeemLimitReset) }),
    ...(runtime.inspectLimitResets === undefined ? {} : { inspectLimitResets: redactEnvQuery(runtime.inspectLimitResets) }),
    ...(runtime.authStatus === undefined ? {} : { authStatus: redactEnvQuery(runtime.authStatus) }),
    ...(runtime.providers === undefined ? {} : { providers: redactEnvQuery(runtime.providers) }),
    ...(runtime.login === undefined ? {} : { login: redactRuntimeLogin(runtime.login) }),
    ...(runtime.logout === undefined ? {} : { logout: redactEnvQuery(runtime.logout) }),
    ...(runtime.sideQuestion === undefined ? {} : { sideQuestion: redactEnvQuery(runtime.sideQuestion) }),
  };
}

/**
 * Build a runtime whose non-session `options.env` methods (`installation`,
 * `dictation`, `listModels`, `skills`, `commands`, `mcpServers`, `tools`, `accountUsage`,
 * `redeemLimitReset`, `inspectLimitResets`, `authStatus`, `providers`,
 * `login`, `logout`, `sideQuestion`) redact explicit env credentials from
 * resolved results, login interaction callbacks, and thrown errors.
 */
export function defineRedactedRuntime<const T extends RuntimeDefinition>(
  runtime: T,
  options: RuntimePlacementOptions = {},
): DefinedRuntime<T> {
  return defineRuntime(redactRuntimeReaders(runtime), options);
}
