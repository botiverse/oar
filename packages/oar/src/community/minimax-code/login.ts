import type { AvailableInstallation } from "../../contracts/installation.js";
import type { LoginOptions, LoginResult } from "../../contracts/login.js";
import type { ProviderLoginInteraction } from "../../contracts/provider-auth.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { loginBounds, loginExecutable, spawnLoginProcess, stoppedResult, type LoginProcess } from "../../shared/login.js";

export interface MiniMaxCodeLoginOptions extends LoginOptions {
  /** Omit to use mcode's own region selection for this profile. */
  readonly region?: "cn" | "global";
}

/** mcode owns browser authorization, polling and storage. Only the device challenge leaves this driver. */
export async function miniMaxCodeLogin(
  installation: AvailableInstallation, interaction: ProviderLoginInteraction, options: MiniMaxCodeLoginOptions = {},
): Promise<LoginResult> {
  const { region, timeoutMs = 15 * 60_000 } = options;
  if (region !== undefined && !["cn", "global"].includes(region)) { throw new RangeError("MiniMax Code region must be cn or global"); }
  const env = sessionEnvironment(options.env);
  const target = loginExecutable(installation, "MiniMax Code", undefined, env);
  if (target.kind === "settled") { return target.result; }
  if (interaction.signal?.aborted === true) { return { kind: "cancelled" }; }

  const args = ["login"];
  if (options.openBrowser === false) { args.push("--no-browser"); }
  if (region !== undefined) { args.push("--region", region); }
  const bounds = loginBounds(interaction.signal, timeoutMs);
  const failure = Promise.withResolvers<LoginResult>();
  const state = { url: "", emitted: "", success: false, done: false };
  let child: LoginProcess | undefined = undefined;
  try {
    child = spawnLoginProcess(target.installation.command, args, env, {
      onLine(line, stream) {
        if (state.done) { return; }
        if (stream === "stdout") {
          state.success ||= /^(?:Signed in|Already signed in) with MiniMax(?: China| Global)?\.$/u.test(line);
          return;
        }
        if (line.startsWith("Open:")) {
          state.url = /^Open: (https:\/\/\S+)$/u.exec(line)?.[1] ?? "";
          return;
        }
        const code = /^Code: (\S+)$/u.exec(line)?.[1];
        if (code === undefined) { return; }
        const verificationUri = state.url;
        state.url = "";
        if (!URL.canParse(verificationUri)) { return; }
        const challenge = `${verificationUri}\n${code}`;
        if (challenge === state.emitted) { return; }
        state.emitted = challenge;
        try { interaction.onEvent({ kind: "device_code", verificationUri, userCode: code }); }
        catch {
          state.done = true;
          failure.resolve({ kind: "failed", reason: "interaction_failed", detail: "Could not present the MiniMax Code device code" });
        }
      },
    });
    const result = await Promise.race([
      child.exited.then((): LoginResult => ({ kind: "failed", reason: "process_failed", detail: "MiniMax Code ended without confirming sign-in" })),
      bounds.stopped.then((stop) => stoppedResult(stop, timeoutMs)),
      failure.promise,
    ]);
    state.done = true;
    return state.success ? { kind: "logged_in" } : result;
  } catch {
    return { kind: "failed", reason: "process_failed", detail: "MiniMax Code login could not start" };
  } finally {
    state.done = true;
    bounds.dispose();
    child?.stop();
    await child?.exited;
  }
}
