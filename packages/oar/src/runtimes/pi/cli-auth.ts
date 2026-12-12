import type { AvailableInstallation, ProviderAuthFacade, ProviderAuthStatus, SessionOptions } from "../../contracts/index.js";
import { findScriptUtility } from "../../shared/executable/script-terminal.js";
import { runExecutable } from "../../shared/executable/index.js";
import { asRecord, parseJson } from "../../shared/json.js";
import { versionAtLeast } from "../../shared/update.js";
import { piCliEnvironment } from "./environment.js";
import { isStablePiVersion } from "./rpc/version.js";
import { signInWithPi } from "./cli-login.js";
import { ULTRA_PROVIDER } from "./ultra.js";

export type PiCliProviderAuth = Pick<ProviderAuthFacade, "loginProviders" | "login" | "status" | "logout">;

const name = "Google AI Ultra plan";

/** The installed, official Pi application owns this OAuth client. Use the same command and env for RPC. */
export function createPiCliProviderAuth(
  installation: AvailableInstallation,
  options: { readonly env?: SessionOptions["env"] } = {},
): PiCliProviderAuth {
  const { env } = piCliEnvironment(options.env);
  const command = installation.via === "executable" && installation.command !== ""
    && isStablePiVersion(installation.version) && versionAtLeast(installation.version, "1.9.0")
    && (process.platform === "linux" || process.platform === "darwin") && findScriptUtility(env) !== null
    ? installation.command : undefined;

  function executable(providerId: string): string {
    if (command === undefined || providerId !== ULTRA_PROVIDER) { throw new Error("Unsupported Pi CLI login provider or installation"); }
    return command;
  }

  async function check(providerId: string): Promise<ProviderAuthStatus> {
    const result = await runExecutable(executable(providerId), ["auth", "check", "--provider", providerId, "--json", "--no-refresh"], { env });
    const data = asRecord(parseJson(result.stdout));
    if (data?.provider === providerId) {
      if (result.ok && data.status === "ready" && data.authType === "oauth") {
        return { providerId, configured: true, method: "oauth", subscription: true };
      }
      if (result.exitCode === 1 && data.status === "not_ready" && data.reason === "credentials_not_configured") {
        return { providerId, configured: false };
      }
    }
    throw new Error("Pi could not check the local sign-in");
  }

  return {
    loginProviders: () => command === undefined ? [] : [{
      providerId: ULTRA_PROVIDER, name, methods: [{ method: "oauth", name, subscription: true, loginLabel: "Sign in with Google (AI Ultra)" }],
    }],
    status: check,
    async login(providerId, method, interaction) {
      if (method !== "oauth") { throw new Error("Pi CLI sign-in requires OAuth"); }
      await signInWithPi(executable(providerId), env, interaction);
      const status = await check(providerId);
      if (!status.configured) { throw new Error("Pi did not save the sign-in"); }
      return status;
    },
    async logout(providerId) {
      const result = await runExecutable(executable(providerId), ["auth", "logout", providerId], { env });
      if (!result.ok) { throw new Error("Pi could not sign out"); }
    },
  };
}
