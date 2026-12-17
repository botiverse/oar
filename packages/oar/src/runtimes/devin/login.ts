import type { AvailableInstallation } from "../../contracts/installation.js";
import type { LoginOptions, LoginResult, LogoutOptions, LogoutResult } from "../../contracts/login.js";
import type { ProviderLoginInteraction } from "../../contracts/provider-auth.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import type { ScriptTerminal } from "../../shared/executable/script-terminal.js";
import { loginBounds, loginExecutable, stoppedResult, stripTerminalEscapes } from "../../shared/login.js";
import { commandLogout, confirmedLogout, runLogoutCommand, statusAfterLogout } from "../../shared/logout.js";
import { readDevinAuthStatus } from "./auth.js";
import { devinLoginLaunch, devinTerminal } from "./login-terminal.js";

const LOGIN_FLOOR = "3000.12.57";
const NO_TERMINAL = { kind: "unsupported", reason: "unsupported_installation", detail: "Devin login requires the system script utility on Linux or macOS" } as const;
const NO_BROWSER = { kind: "unsupported", reason: "browser_suppression_unavailable", detail: "Cannot prevent Devin from opening a local browser on this host" } as const;
const ENV_KEY = { kind: "failed", reason: "rejected", detail: "WINDSURF_API_KEY overrides stored Devin credentials. Unset it before changing the stored account." } as const;
const FAILED = { kind: "failed", reason: "process_failed", detail: "Devin login ended without confirming sign-in" } as const;
const INTERACTION_FAILED = { kind: "failed", reason: "interaction_failed", detail: "Could not present the Devin sign-in link or read the code" } as const;

function cancelled(interaction: ProviderLoginInteraction): boolean { return interaction.signal?.aborted === true; }

const LINK_FIELDS = new Set(["state", "prompt", "code_challenge", "code_challenge_method", "cli_pkce_marker", "redirect_uri", "response_type", "redirect_parameters_type"]);

function signInUrl(text: string, env: NodeJS.ProcessEnv): string | undefined {
  const match = /Visit\s+(https?:\/\/\S+)\s+to sign in/u.exec(text)?.[1];
  if (match === undefined || !URL.canParse(match)) { return undefined; }
  const url = new URL(match);
  if (url.username || url.password || url.hash || (url.protocol !== "https:" && url.hostname !== "localhost")) { return undefined; }
  const webapp = env.DEVIN_WEBAPP_URL ?? "https://app.devin.ai";
  const website = env.WINDSURF_WEBSITE_URL ?? "https://windsurf.com";
  const expected = url.pathname === "/auth/cli/continue" ? webapp : website;
  if ((url.pathname !== "/auth/cli/continue" && url.pathname !== "/devin/account/login")
    || !URL.canParse(expected) || url.origin !== new URL(expected).origin) { return undefined; }
  const fields = url.searchParams;
  if ([...fields.keys()].some(key => !LINK_FIELDS.has(key) || fields.getAll(key).length !== 1)) { return undefined; }
  return fields.get("cli_pkce_marker") === "1" && fields.get("code_challenge_method") === "S256"
    && fields.has("code_challenge") && fields.has("state") ? match : undefined;
}

type Outcome = LoginResult | "existing" | "stored";

// Never expose terminal output: it may include a code, a path or a native diagnostic.
async function drive(terminal: ScriptTerminal, interaction: ProviderLoginInteraction, stopped: Promise<LoginResult>, env: NodeJS.ProcessEnv): Promise<Outcome> {
  const end = Promise.withResolvers<Outcome>();
  const promptAbort = new AbortController();
  const abortPrompt = (): void => { promptAbort.abort(); };
  let raw = "";
  let asked = false;
  let sent = false;
  let closed = false;
  interaction.signal?.addEventListener("abort", abortPrompt, { once: true });
  if (cancelled(interaction)) { promptAbort.abort(); }
  const stoppedPrompt = (): boolean => closed || cancelled(interaction) || promptAbort.signal.aborted;
  const ask = async (url: string): Promise<void> => {
    try {
      interaction.onEvent({ kind: "auth_url", url });
      if (stoppedPrompt()) { return; }
      const answer = await interaction.prompt({
        kind: "manual_code",
        message: "Paste the code from the Devin sign-in page",
        signal: promptAbort.signal,
      });
      const code = answer.trim();
      if (stoppedPrompt()) { return; }
      if (!/^[!-~]{1,4096}$/u.test(code)) { end.resolve({ kind: "failed", reason: "rejected", detail: "Expected one Devin authorization code" }); return; }
      sent = true;
      terminal.write(`${code}\r`);
    } catch {
      if (!stoppedPrompt()) {
        end.resolve(INTERACTION_FAILED);
      }
    }
  };
  terminal.onExit(() => {
    closed = true;
    promptAbort.abort();
    end.resolve(sent ? { kind: "failed", reason: "rejected", detail: "Devin did not confirm the authorization code" } : FAILED);
  });
  terminal.onData(chunk => {
    if (closed) { return; }
    raw = (raw + chunk).slice(-16_384);
    if (raw.includes("\u001B[6n")) {
      raw = raw.replaceAll("\u001B[6n", "");
      terminal.write("\u001B[1;1R");
    }
    const text = stripTerminalEscapes(raw);
    if (sent && text.includes("Login successful! Credentials stored.")) { end.resolve("stored"); return; }
    if (!asked && text.includes("You are already logged in.")) { end.resolve("existing"); return; }
    if (!asked && text.includes("Code:")) {
      asked = true;
      const url = signInUrl(text, env);
      if (url === undefined) { end.resolve(FAILED); }
      else { void ask(url); }
    }
  });
  try { return await Promise.race([end.promise, stopped]); }
  finally {
    closed = true;
    promptAbort.abort();
    interaction.signal?.removeEventListener("abort", abortPrompt);
  }
}

async function confirm(installation: AvailableInstallation, outcome: "stored" | "existing", interaction: ProviderLoginInteraction, options: LoginOptions): Promise<LoginResult> {
  if (cancelled(interaction)) {
    return outcome === "existing" ? { kind: "cancelled" } : { kind: "logged_in" };
  }
  const status = await readDevinAuthStatus(installation, { env: options.env, timeoutMs: 20_000, ...(interaction.signal === undefined ? {} : { signal: interaction.signal }) })
    .catch(() => ({ kind: "unknown" as const }));
  if (status.kind === "logged_in") { return { kind: "logged_in", ...(status.account === undefined ? {} : { account: status.account }) }; }
  if (outcome === "existing") {
    if (cancelled(interaction)) { return { kind: "cancelled" }; }
    return { kind: "failed", reason: "not_logged_in", detail: "Devin found an existing login but could not verify it. Check status and explicitly log out before signing in again." };
  }
  return status.kind === "logged_out" ? { kind: "failed", reason: "not_logged_in", detail: "Devin still reports signed out" } : { kind: "logged_in" };
}

export async function devinLogin(installation: AvailableInstallation, interaction: ProviderLoginInteraction, options: LoginOptions = {}): Promise<LoginResult> {
  const env = sessionEnvironment(options.env);
  const target = loginExecutable(installation, "Devin", LOGIN_FLOOR, env);
  if (target.kind === "settled") { return target.result; }
  if (cancelled(interaction)) { return { kind: "cancelled" }; }
  if (process.platform !== "linux" && process.platform !== "darwin") { return NO_TERMINAL; }
  if ((environmentValue(env, "WINDSURF_API_KEY") ?? "") !== "") { return ENV_KEY; }
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const expires = performance.now() + timeoutMs;
  const bounds = loginBounds(interaction.signal, timeoutMs);
  const stopped = async (): Promise<LoginResult> => stoppedResult(await bounds.stopped, timeoutMs);
  let launch: Awaited<ReturnType<typeof devinLoginLaunch>> = null;
  let terminal: ScriptTerminal | null = null;
  const stopTerminal = async (): Promise<void> => {
    const current = terminal;
    terminal = null;
    if (current !== null) {
      try { await current.kill(); } catch { /* A completed login result stays authoritative. */ }
    }
  };
  try {
    launch = await devinLoginLaunch(target.installation.command, env, options.openBrowser === false).catch(() => null);
    if (cancelled(interaction)) { return { kind: "cancelled" }; }
    if (performance.now() >= expires) { return stoppedResult("timed_out", timeoutMs); }
    if (launch === null) { return NO_BROWSER; }
    terminal = devinTerminal(launch);
    if (terminal === null) { return NO_TERMINAL; }
    const outcome = await drive(terminal, interaction, stopped(), env);
    await stopTerminal();
    if (typeof outcome !== "string") { return outcome; }
    return await confirm(installation, outcome, interaction, options);
  } catch { return FAILED; }
  finally {
    bounds.dispose();
    await stopTerminal();
    try { await launch?.dispose?.(); } catch { /* Preserve login outcome; private-temp exit hook retries. */ }
  }
}

export async function devinLogout(installation: AvailableInstallation, options: LogoutOptions = {}): Promise<LogoutResult> {
  const started = Date.now();
  const env = sessionEnvironment(options.env);
  const target = loginExecutable(installation, "Devin", LOGIN_FLOOR, env);
  if (target.kind === "settled") { return target.result; }
  if ((environmentValue(env, "WINDSURF_API_KEY") ?? "") !== "") { return ENV_KEY; }
  const timeout = options.timeoutMs ?? 30_000;
  const end = await runLogoutCommand(target.installation.command, ["auth", "logout"], env, timeout);
  if (end.kind === "not_started") { return { kind: "failed", reason: "process_failed", detail: "Could not run Devin logout" }; }
  // Native stderr can contain the stored session token.
  const native = commandLogout(end.kind === "exit" ? { ...end, stderr: [] } : end, "devin auth logout", timeout);
  const status = await readDevinAuthStatus(installation, { env: options.env, ...statusAfterLogout(started, options.timeoutMs) });
  return confirmedLogout(native, status, "devin auth logout");
}
