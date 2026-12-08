import type { AvailableInstallation } from "../../contracts/installation.js";
import type { LogoutOptions, LogoutResult } from "../../contracts/login.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { loginExecutable } from "../../shared/login.js";
import { commandLogout, confirmedLogout, runLogoutCommand, statusAfterLogout } from "../../shared/logout.js";
import { readMuseAuthStatus } from "./auth.js";

const LOGOUT_COMMAND = "muse logout";
const LOGOUT_TIMEOUT_MS = 30_000;

/** Signs Muse Code out with `muse logout`; `muse serve account/read` decides. */
export async function museLogout(
  installation: AvailableInstallation,
  options: LogoutOptions = {},
): Promise<LogoutResult> {
  const startedAt = Date.now();
  const env = sessionEnvironment(options.env);
  const target = loginExecutable(installation, "muse", undefined, env);
  if (target.kind === "settled") {
    return target.result;
  }
  const timeoutMs = options.timeoutMs ?? LOGOUT_TIMEOUT_MS;
  const end = await runLogoutCommand(target.installation.command, ["logout"], env, timeoutMs);
  if (end.kind === "not_started") {
    return { kind: "failed", reason: "process_failed", detail: end.detail };
  }
  const native = commandLogout(end, LOGOUT_COMMAND, timeoutMs);
  return confirmedLogout(
    native,
    await readMuseAuthStatus(installation, { env: options.env, ...statusAfterLogout(startedAt, options.timeoutMs) }),
    LOGOUT_COMMAND,
  );
}
