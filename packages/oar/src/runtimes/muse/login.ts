import type { AvailableInstallation } from "../../contracts/installation.js";
import type { LoginOptions, LoginResult } from "../../contracts/login.js";
import type { ProviderLoginInteraction } from "../../contracts/provider-auth.js";
import { sessionEnvironment } from "../../shared/environment.js";
import type { JsonRecord } from "../../shared/json.js";
import { errorMessage, LoginSecrets, loginBounds, loginExecutable, stoppedResult, type LoginStop } from "../../shared/login.js";
import { assertPositiveTimerMs } from "../../shared/timer.js";
import { projectMuseAccountState } from "./auth.js";
import { initializeMspClient, startMspClient, type MspClient } from "./msp-client.js";

const STATUS_TIMEOUT_MS = 20_000;
const CANCEL_TIMEOUT_MS = 2000;
const LOGIN_TIMEOUT_MS = 16 * 60_000;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

type LoginCompletion =
  | { readonly kind: "completed"; readonly params: JsonRecord }
  | { readonly kind: "exited"; readonly code: number | null };

type StartRace =
  | { readonly kind: "reply"; readonly reply: JsonRecord }
  | { readonly kind: "stop"; readonly stop: LoginStop };

async function closeQuietly(client: MspClient): Promise<void> {
  try {
    await client.close();
  } catch {
    client.kill();
    await client.exited;
  }
}

async function readAccountAfterLogin(client: MspClient, signal: AbortSignal | undefined): Promise<unknown> {
  if (signal?.aborted === true) { return undefined; }
  const bounds = loginBounds(signal, STATUS_TIMEOUT_MS);
  try {
    const read = (async (): Promise<unknown> => {
      try {
        return await client.request("account/read");
      } catch {
        return undefined;
      }
    })();
    const timed = (async (): Promise<undefined> => {
      await bounds.stopped;
      return undefined;
    })();
    return await Promise.race([read, timed]);
  } finally {
    bounds.dispose();
  }
}

async function confirmMuseLogin(
  client: MspClient,
  signal: AbortSignal | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
): Promise<LoginResult> {
  const raw = await readAccountAfterLogin(client, signal);
  if (raw === undefined) {
    return { kind: "logged_in" };
  }
  const status = projectMuseAccountState(raw, env);
  if (status.kind === "logged_out") {
    return { kind: "failed", reason: "not_logged_in", detail: "muse reported login success, yet account/read shows loggedOut" };
  }
  return status.kind === "logged_in"
    ? { kind: "logged_in", ...(status.account === undefined ? {} : { account: status.account }) }
    : { kind: "logged_in" };
}

/**
 * Sign in to Muse Code over MSP `account/loginStart` (`deviceCode`), which
 * returns `{ verificationUrl, userCode }` without opening a browser and emits
 * `account/loginCompleted` once finished.
 */
export async function museLogin(
  installation: AvailableInstallation,
  interaction: ProviderLoginInteraction,
  options: LoginOptions = {},
): Promise<LoginResult> {
  const env = sessionEnvironment(options.env);
  const target = loginExecutable(installation, "muse", undefined, env);
  if (target.kind === "settled") {
    return target.result;
  }
  const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
  assertPositiveTimerMs(timeoutMs);
  const secrets = new LoginSecrets();
  let startedClient: MspClient | null = null;
  try {
    startedClient = startMspClient(target.installation.command, options.env, undefined, {
      inheritStderr: false,
      killTree: true,
      shutdown: "stdin",
      serveArgs: ["--provider", "meta", "--disable-sandbox"],
      redact: (line) => secrets.redact(line),
    });
  } catch (error) {
    return { kind: "failed", reason: "process_failed", detail: secrets.line(errorMessage(error)) };
  }
  const client = startedClient;
  const bounds = loginBounds(interaction.signal, timeoutMs);
  let settled = false;
  const { promise: completion, resolve: resolveCompletion } = Promise.withResolvers<LoginCompletion>();
  const { promise: callbackFailure, resolve: failCallback } = Promise.withResolvers<{ readonly kind: "interaction_failed"; readonly message: string }>();

  const emit = (event: Parameters<ProviderLoginInteraction["onEvent"]>[0]): void => {
    if (settled) { return; }
    try {
      interaction.onEvent(event);
    } catch (error) {
      failCallback({ kind: "interaction_failed", message: errorMessage(error) });
    }
  };

  client.handle({
    onNotification(method, params) {
      if (method === "account/loginCompleted") {
        resolveCompletion({ kind: "completed", params });
      }
    },
    onServerRequest(id) {
      client.respond(id, { error: { code: -32_601, message: "unsupported during login" } });
    },
  });
  client.onExit((code) => {
    resolveCompletion({ kind: "exited", code });
  });

  const stopFlow = async (sendCancel: boolean): Promise<void> => {
    if (sendCancel) {
      const cancelBounds = loginBounds(undefined, CANCEL_TIMEOUT_MS);
      try {
        const cancel = async (): Promise<void> => {
          try { await client.request("account/loginCancel"); } catch { /* Best-effort cancel before close. */ }
        };
        await Promise.race([cancel(), cancelBounds.stopped]);
      } finally {
        cancelBounds.dispose();
      }
    }
    await closeQuietly(client);
  };

  const startDeviceLogin = async (): Promise<StartRace> => {
    await client.spawned;
    await initializeMspClient(client, "oar_login", true);
    return {
      kind: "reply",
      reply: await client.request("account/loginStart", { type: "deviceCode" }),
    };
  };
  const waitStop = async (): Promise<{ readonly kind: "stop"; readonly stop: LoginStop }> => ({
    kind: "stop",
    stop: await bounds.stopped,
  });

  try {
    const started = await Promise.race([startDeviceLogin(), waitStop()]);
    if (started.kind === "stop") {
      settled = true;
      await stopFlow(false);
      return stoppedResult(started.stop, timeoutMs);
    }
    const url = text(started.reply.verificationUrl);
    const code = text(started.reply.userCode);
    if (url !== undefined && code !== undefined) {
      emit({ kind: "device_code", verificationUri: url, userCode: code });
    } else if (url !== undefined) {
      emit({ kind: "auth_url", url });
    }
    const outcome = await Promise.race([completion, callbackFailure, waitStop()]);
    settled = true;
    if (outcome.kind === "stop") {
      await stopFlow(true);
      return stoppedResult(outcome.stop, timeoutMs);
    }
    if (outcome.kind === "interaction_failed") {
      await stopFlow(true);
      return { kind: "failed", reason: "interaction_failed", detail: secrets.line(outcome.message) };
    }
    if (outcome.kind === "exited") {
      return { kind: "failed", reason: "process_failed", detail: `muse serve exited${outcome.code === null ? "" : ` with code ${String(outcome.code)}`}` };
    }
    const loginOutcome = text(outcome.params.outcome);
    if (loginOutcome === "granted") {
      const result = await confirmMuseLogin(client, interaction.signal, env);
      await closeQuietly(client);
      return result;
    }
    await closeQuietly(client);
    if (loginOutcome === "cancelled") {
      return { kind: "cancelled" };
    }
    const detail = text(outcome.params.message) ?? (loginOutcome === "expired" ? "Device code expired" : `Muse login ${loginOutcome ?? "failed"}`);
    return { kind: "failed", reason: loginOutcome === "denied" || loginOutcome === "expired" ? "rejected" : "process_failed", detail: secrets.line(detail) };
  } catch (error) {
    settled = true;
    await stopFlow(false);
    return { kind: "failed", reason: "process_failed", detail: secrets.line(errorMessage(error)) };
  } finally {
    bounds.dispose();
  }
}
