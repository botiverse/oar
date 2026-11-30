import type { AvailableInstallation } from "../contracts/installation.js";
import type { RuntimePlacementOptions } from "../contracts/placement.js";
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

/**
 * Wrap every read-only `options.env` query present on a runtime definition
 * before handing it to `defineRuntime`, so `withPlacement()` keeps the same
 * redaction boundary automatically.
 */
export function redactRuntimeReaders<const T extends RuntimeDefinition>(runtime: T): T {
  return {
    ...runtime,
    ...(runtime.listModels === undefined ? {} : { listModels: redactEnvQuery(runtime.listModels) }),
    ...(runtime.skills === undefined ? {} : { skills: redactEnvQuery(runtime.skills) }),
    ...(runtime.commands === undefined ? {} : { commands: redactEnvQuery(runtime.commands) }),
    ...(runtime.mcpServers === undefined ? {} : { mcpServers: redactEnvQuery(runtime.mcpServers) }),
    ...(runtime.tools === undefined ? {} : { tools: redactEnvQuery(runtime.tools) }),
    ...(runtime.accountUsage === undefined ? {} : { accountUsage: redactEnvQuery(runtime.accountUsage) }),
    ...(runtime.authStatus === undefined ? {} : { authStatus: redactEnvQuery(runtime.authStatus) }),
    ...(runtime.providers === undefined ? {} : { providers: redactEnvQuery(runtime.providers) }),
  };
}

/**
 * Build a runtime whose read-only `options.env` queries (`listModels`,
 * `skills`, `commands`, `mcpServers`, `tools`, `accountUsage`, `authStatus`,
 * `providers`) redact explicit env credentials from both resolved results and
 * thrown errors.
 */
export function defineRedactedRuntime<const T extends RuntimeDefinition>(
  runtime: T,
  options: RuntimePlacementOptions = {},
): DefinedRuntime<T> {
  return defineRuntime(redactRuntimeReaders(runtime), options);
}
