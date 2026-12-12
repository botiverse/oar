import type {
  LoginProvider,
  LoginProviderMethod,
  ProviderAuthFacade,
  ProviderAuthStatus,
  ProviderLoginEvent,
  ProviderLoginInteraction,
  ProviderLoginMethod,
  ProviderLoginOptions,
  ProviderLoginPrompt,
} from "../../contracts/provider-auth.js";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PiModelRuntimePaths } from "./options.js";
import { ULTRA_PROVIDER } from "./ultra.js";
import { piLiteralConfigValue } from "./config-value.js";

/*
 * Structural slices of Pi's `AuthInteraction` event and prompt unions keep the
 * emitted `.d.ts` free of `@earendil-works/pi-coding-agent` imports so slim
 * hosts without Pi still type-check cleanly. The unexported bidirectional check
 * below fails `typecheck` if Pi adds, removes, or changes a variant (catching
 * drift that bivariant method parameters on `PiInteraction` would hide).
 */
type PiLoginParameters = Parameters<ModelRuntime["login"]>;
type PiAuthType = PiLoginParameters[1];
type PiInteraction = PiLoginParameters[2];
type NativePiAuthEvent = Parameters<PiInteraction["notify"]>[0];
type NativePiAuthPrompt = Parameters<PiInteraction["prompt"]>[0];
type MutualAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export type PiAuthEvent =
  | { readonly type: "auth_url"; readonly url: string; readonly instructions?: string }
  | { readonly type: "device_code"; readonly userCode: string; readonly verificationUri: string; readonly intervalSeconds?: number; readonly expiresInSeconds?: number }
  | { readonly type: "info" | "progress"; readonly message: string };

export type PiAuthPrompt =
  | { readonly type: "select"; readonly message: string; readonly signal?: AbortSignal; readonly options: readonly { readonly id: string; readonly label: string; readonly description?: string }[] }
  | { readonly type: "text" | "secret" | "manual_code"; readonly message: string; readonly placeholder?: string; readonly signal?: AbortSignal };

const verifyPiAuthTypes: readonly [
  MutualAssignable<NativePiAuthEvent, PiAuthEvent>,
  MutualAssignable<NativePiAuthPrompt, PiAuthPrompt>,
] = [true, true];
void verifyPiAuthTypes;

export function toLoginEvent(event: PiAuthEvent): ProviderLoginEvent {
  switch (event.type) {
    case "auth_url":
      return {
        kind: "auth_url",
        url: event.url,
        ...(event.instructions === undefined ? {} : { instructions: event.instructions }),
      };
    case "device_code":
      return {
        kind: "device_code",
        userCode: event.userCode,
        verificationUri: event.verificationUri,
        ...(event.intervalSeconds === undefined ? {} : { intervalSeconds: event.intervalSeconds }),
        ...(event.expiresInSeconds === undefined ? {} : { expiresInSeconds: event.expiresInSeconds }),
      };
    case "info":
    case "progress":
      return { kind: "info", message: event.message };
  }
  // Unreachable: the switch is exhaustive over Pi's auth-event union.
  throw new Error("unhandled Pi auth event");
}

export function toLoginPrompt(prompt: PiAuthPrompt): ProviderLoginPrompt {
  const cancellation = prompt.signal === undefined ? {} : { signal: prompt.signal };
  if (prompt.type === "select") {
    return {
      ...cancellation,
      kind: "select",
      message: prompt.message,
      options: prompt.options.map((option) => ({
        id: option.id,
        label: option.label,
        ...(option.description === undefined ? {} : { description: option.description }),
      })),
    };
  }
  return {
    ...cancellation,
    kind: prompt.type,
    message: prompt.message,
    ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
  };
}

/** The part of a pi `Provider` its `/login` menu reads; every `Provider` is one. */
export interface PiLoginProvider {
  readonly id: string;
  readonly name: string;
  readonly auth: {
    readonly oauth?: { readonly name: string; readonly isSubscription?: boolean; readonly loginLabel?: string };
    readonly apiKey?: { readonly name: string; readonly login?: unknown };
  };
}

/**
 * One provider as pi's `/login` offers it (`getLoginProviderOptions`): its
 * OAuth sign-in, then its API key, ambient when pi has no prompt for it (pi:
 * "configured outside pi"). Undefined when it accepts neither.
 */
export function piLoginProvider(provider: PiLoginProvider): LoginProvider | undefined {
  if (provider.id === ULTRA_PROVIDER) { return undefined; }
  const { oauth, apiKey } = provider.auth;
  const methods: LoginProviderMethod[] = [];
  if (oauth !== undefined) {
    methods.push({
      method: "oauth",
      name: oauth.name,
      subscription: oauth.isSubscription === true,
      ...(oauth.loginLabel === undefined ? {} : { loginLabel: oauth.loginLabel }),
    });
  }
  if (apiKey !== undefined) {
    methods.push(apiKey.login === undefined
      ? { method: "api_key", name: apiKey.name, ambient: true }
      : { method: "api_key", name: apiKey.name });
  }
  return methods.length === 0 ? undefined : { providerId: provider.id, name: provider.name, methods };
}

/** A host may leave its input callback pending after cancellation; Pi must still get the rejection. */
async function answerPrompt(interaction: ProviderLoginInteraction, prompt: ProviderLoginPrompt): Promise<string> {
  const { signal } = prompt;
  signal?.throwIfAborted();
  if (signal === undefined) {
    return interaction.prompt(prompt);
  }
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = (): void => { reject(signal.reason); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const answer = (async (): Promise<string> => {
      await Promise.resolve();
      signal.throwIfAborted();
      return interaction.prompt(prompt);
    })();
    return await Promise.race([answer, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Bridge cancellation and native prompts; only API-key secrets use Pi's literal config-value escapes. */
function toPiInteraction(interaction: ProviderLoginInteraction, method: ProviderLoginMethod): PiInteraction {
  return {
    ...(interaction.signal === undefined ? {} : { signal: interaction.signal }),
    notify: (event: PiAuthEvent): void => {
      interaction.onEvent(toLoginEvent(event));
    },
    prompt: async (prompt: PiAuthPrompt): Promise<string> => {
      const signal = prompt.signal === undefined ? interaction.signal
        : (interaction.signal === undefined ? prompt.signal : AbortSignal.any([prompt.signal, interaction.signal]));
      const answer = await answerPrompt(interaction, toLoginPrompt({ ...prompt, ...(signal === undefined ? {} : { signal }) }));
      return method === "api_key" && prompt.type === "secret" ? piLiteralConfigValue(answer) : answer;
    },
  };
}

/**
 * A non-interactive interaction for `setApiKey`: it answers pi's key prompt
 * (the first prompt, a secret) with the key and refuses any other, which stops
 * the flow before pi stores anything. A flow that asks more (amazon-bedrock and
 * google-vertex ask which credential first, the Cloudflare providers ask for
 * account and gateway ids after the key) needs the person: `login`.
 */
function keyOnlyInteraction(providerId: string, apiKey: string): ProviderLoginInteraction {
  let keyGiven = false;
  return {
    onEvent: (): void => {
      // A key-only flow surfaces no URL or device code.
    },
    prompt: async (prompt: ProviderLoginPrompt): Promise<string> => {
      await Promise.resolve();
      if (!keyGiven && prompt.kind === "secret") {
        keyGiven = true;
        return apiKey;
      }
      throw new Error(`${providerId}'s API-key login asks more than the key (${prompt.kind}: "${prompt.message}"): `
        + `use login("${providerId}", "api_key", interaction) instead of setApiKey`);
    },
  };
}

class PiProviderAuth implements ProviderAuthFacade {
  readonly #runtime: ModelRuntime;

  constructor(runtime: ModelRuntime) {
    this.#runtime = runtime;
  }

  async #statusOf(providerId: string): Promise<ProviderAuthStatus> {
    const check = await this.#runtime.checkAuth(providerId);
    if (check === undefined) {
      return { providerId, configured: false };
    }
    const status = this.#runtime.getProviderAuthStatus(providerId);
    const label = status.label ?? check.source;
    return {
      providerId,
      configured: true,
      method: check.type === "oauth" ? "oauth" : "api_key",
      ...(label === undefined ? {} : { label }),
      // Pi's `isUsingSubscription`, read from this check: pi's own reads the
      // availability snapshot, which `refreshOnCreate: false` leaves empty.
      subscription: check.type === "oauth" && this.#runtime.getProvider(providerId)?.auth.oauth?.isSubscription === true,
    };
  }

  async listProviders(options: { readonly resolve?: boolean } = {}): Promise<readonly ProviderAuthStatus[]> {
    const credentials = await this.#runtime.listCredentials();
    if (options.resolve === false) {
      return credentials.map((credential) => ({
        providerId: credential.providerId,
        configured: true,
        method: credential.type === "oauth" ? "oauth" : "api_key",
        subscription: credential.type === "oauth" && this.#runtime.getProvider(credential.providerId)?.auth.oauth?.isSubscription === true,
      }));
    }
    return Promise.all(credentials.map(async (credential) => {
      const status = await this.#statusOf(credential.providerId);
      return status;
    }));
  }

  loginProviders(): readonly LoginProvider[] {
    // Pi's `/login` lists its providers by name.
    const providers = this.#runtime.getProviders().toSorted((left, right) => left.name.localeCompare(right.name));
    return providers.flatMap((provider) => piLoginProvider(provider) ?? []);
  }

  async status(providerId: string): Promise<ProviderAuthStatus> {
    const status = await this.#statusOf(providerId);
    return status;
  }

  async login(
    providerId: string,
    method: ProviderLoginMethod,
    interaction: ProviderLoginInteraction,
    options?: ProviderLoginOptions,
  ): Promise<ProviderAuthStatus> {
    if (providerId === ULTRA_PROVIDER) { throw new Error("Google AI Ultra sign-in requires the official Pi CLI"); }
    const authType: PiAuthType = method;
    await this.#runtime.login(providerId, authType, toPiInteraction(interaction, method), options);
    const status = await this.#statusOf(providerId);
    return status;
  }

  async setApiKey(providerId: string, apiKey: string): Promise<void> {
    // Persist the key by running pi's api-key login flow, answering its key
    // prompt and nothing else (see keyOnlyInteraction).
    const authType: PiAuthType = "api_key";
    await this.#runtime.login(providerId, authType, toPiInteraction(keyOnlyInteraction(providerId, apiKey), authType));
  }

  async logout(providerId: string): Promise<void> {
    await this.#runtime.logout(providerId);
  }
}

/** `auth.json` and `models.json` (custom providers, listed by `loginProviders()` too) default into the agent dir sessions use. */
export type PiProviderAuthOptions = PiModelRuntimePaths;

/** Create a {@link ProviderAuthFacade} backed by Pi's `ModelRuntime`. */
export async function createPiProviderAuth(options: PiProviderAuthOptions = {}): Promise<ProviderAuthFacade> {
  const { piFacadeRuntime } = await import("./facade-runtime.js");
  const runtime = await piFacadeRuntime(options, { allowModelNetwork: false, refreshOnCreate: false });
  return new PiProviderAuth(runtime);
}
