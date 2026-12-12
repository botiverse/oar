import { stripVTControlCharacters } from "node:util";
import type { ProviderLoginInteraction } from "../../contracts/provider-auth.js";
import { openScriptTerminal, type ScriptTerminal } from "../../shared/executable/script-terminal.js";
import { ULTRA_PROVIDER } from "./ultra.js";

const SAVED = "Google AI Ultra plan connected. Credentials saved to ";
const FINISHING = "Finishing sign-in...";
const LOGIN_TIMEOUT_MS = 600_000;

interface Challenge {
  url: string;
  notice: string;
  message: string;
  redirect: string;
  state: string;
}

// Pi 1.9 prints the notice and terms between the authorization URL and the
// readline prompt. Parse just that block, before accepting any private input.
function challenge(output: string): Challenge | undefined {
  const text = stripVTControlCharacters(output).replaceAll("\r", "");
  const match = /(?:^|\n)Open this URL to sign in:\n  (?<url>https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+)\n(?<notice>Requests on the Google AI Ultra plan [^\n]+\n  Unpaid Services terms: https:\/\/ai\.google\.dev\/gemini-api\/terms#unpaid-services)\n(?<message>Continue with Google [^\n]+:) \((?<redirect>http:\/\/127\.0\.0\.1:\d+\/oauth2callback)\): /u.exec(text);
  const { url, notice, message, redirect } = match?.groups ?? {};
  if (url === undefined || notice === undefined || message === undefined || redirect === undefined) { return undefined; }
  const params = new URL(url).searchParams;
  const state = params.get("state");
  if (state === null || state === "" || params.get("redirect_uri") !== redirect) { throw new Error("Invalid Pi login challenge"); }
  return { url, notice, message, redirect, state };
}

async function answer(
  request: Challenge, interaction: ProviderLoginInteraction, terminal: ScriptTerminal, signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  interaction.onEvent({ kind: "auth_url", url: request.url });
  signal.throwIfAborted();
  interaction.onEvent({ kind: "info", message: request.notice });
  signal.throwIfAborted();
  const value = await interaction.prompt({ kind: "manual_code", message: request.message, signal });
  signal.throwIfAborted();
  // Reject terminal keystrokes, extra lines and callbacks belonging to other
  // logins. Pi independently verifies state and performs the exchange.
  if (value.length > 8192 || /[^!-~]/u.test(value) || !value.startsWith(`${request.redirect}?`)) {
    throw new Error("Invalid Pi sign-in response");
  }
  const params = new URL(value).searchParams;
  if (params.get("state") !== request.state || (params.get("code") ?? "") === "" || params.has("error")) {
    throw new Error("Invalid Pi sign-in response");
  }
  terminal.write(`${value}\r`);
}

async function interact(terminal: ScriptTerminal, interaction: ProviderLoginInteraction): Promise<void> {
  const prompt = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(LOGIN_TIMEOUT_MS), ...(interaction.signal === undefined ? [] : [interaction.signal])]);
  let buffer = "";
  let asked = false;
  let saved = false;
  let settled = false;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const finish = (error?: Error): void => {
    if (settled) { return; }
    settled = true;
    if (error === undefined) { resolve(); } else { reject(error); }
  };
  const active = (): boolean => !settled && !signal.aborted;
  const fail = (): void => { finish(new Error("Pi sign-in failed")); };
  // Pi saves before refreshing the catalog. Cancellation after this point
  // only skips that refresh. Still verify the credential with a separate check.
  const cancel = (): void => {
    prompt.abort();
    if (saved) { finish(); } else { finish(new Error("Pi sign-in cancelled or timed out")); }
  };
  try {
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) { cancel(); }
    terminal.onData((chunk) => {
      if (!active()) { return; }
      try {
        buffer += chunk;
        if (!asked) {
          if (buffer.length > 32_768) { fail(); return; }
          const request = challenge(buffer);
          if (request === undefined) { return; }
          asked = true;
          // oxlint-disable-next-line promise/prefer-await-to-then -- Keep draining the PTY while the user is in the browser.
          void answer(request, interaction, terminal, prompt.signal).catch(() => {
            if (!prompt.signal.aborted) { fail(); }
          });
          if (!active()) { return; }
        }
        // Readline can redraw the entire answer even with terminal echo off.
        // Never forward terminal output, including error text or pasted input.
        if (buffer.includes(SAVED)) { saved = true; }
        if (saved || buffer.includes(FINISHING)) { prompt.abort(); }
        buffer = buffer.slice(-SAVED.length);
      } catch { fail(); }
    });
    terminal.onExit(() => {
      if (saved) { finish(); } else { fail(); }
    });
    await promise;
  } finally {
    settled = true;
    signal.removeEventListener("abort", cancel);
    prompt.abort();
    buffer = "";
  }
}

/** Plain pipes are refused by Pi. Never attach a transcript or a child error to login results. */
export async function signInWithPi(
  command: string,
  env: NodeJS.ProcessEnv,
  interaction: ProviderLoginInteraction,
  openTerminal: typeof openScriptTerminal = openScriptTerminal,
): Promise<void> {
  if (interaction.signal?.aborted === true) { throw new Error("Pi sign-in cancelled"); }
  const terminal = openTerminal({
    command, args: ["auth", "login", ULTRA_PROVIDER, "--no-browser"], disableEcho: true,
    cwd: process.cwd(), env, platform: process.platform, cols: 4096, rows: 40,
  });
  if (terminal === null) { throw new Error("Pi sign-in requires script"); }
  try {
    await interact(terminal, interaction);
  } finally {
    await terminal.kill();
  }
}
