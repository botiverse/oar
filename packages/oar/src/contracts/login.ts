import type { AvailableInstallation } from "./installation.js";
import type { ProviderLoginInteraction } from "./provider-auth.js";
import type { SessionOptions } from "./session-options.js";
import type { UtcInstant } from "./account-usage.js";

/** What the runtime says about the account it is signed in to. Every field is the runtime's own word, absent when it gives none. */
export interface LoginAccount {
  /** Native credential form; unrelated to whether a key is billed against a plan. */
  readonly credential?: "account" | "api_key";
  /** Native billing basis, omitted when the runtime does not establish it. */
  readonly metering?: "plan" | "usage";
  readonly email?: string;
  /** Native stable account identifier when locally exposed (Claude `oauthAccount.accountUuid`, Codex `tokens.account_id`). */
  readonly accountId?: string;
  /** The name the runtime shows the user for the plan (`Ultra`, `Google AI Ultra`, ...), or its native code (`max`, `pro`, ...) when it exposes no display name. */
  readonly plan?: string;
  /** The runtime's name for how it is signed in (`claude.ai`, `chatgpt`, `apiKey`, ...). */
  readonly method?: string;
  /**
   * When the stored sign-in stops working, as the runtime reports it: a
   * credential the runtime does not renew by itself (cursor's minted API
   * key), after which it is logged out until the next login.
   */
  readonly expiresAt?: UtcInstant;
  /**
   * Whether the runtime's local or account settings opt submitted content
   * into vendor model training (for example Muse Code's Contributor mode).
   * Omitted when the runtime does not expose or cannot establish this state.
   */
  readonly trainingOptIn?: boolean;
}

/** Identity the runtime still remembers from a previous sign-in. It grants no access. */
export interface LastAccount {
  readonly email?: string;
  readonly displayName?: string;
}

/** Why a login ended without a logged-in runtime. */
export type LoginFailureReason =
  | "timed_out" // oar's deadline passed before the runtime reported success; the login process and everything it started were stopped
  | "rejected" // the runtime reported that the sign-in failed (`detail` carries its words)
  | "not_logged_in" // the runtime reported success, yet its own status query says logged out
  | "interaction_failed" // the caller's `prompt` or `onEvent` threw; the login process was stopped
  | "process_failed"; // the executable is no longer there (checked before anything is spawned), the login process could not start, or it ended without a result

/** Why oar cannot drive this runtime's login. */
export type LoginUnsupportedReason =
  | "browser_suppression_unavailable" // this machine cannot guarantee openBrowser:false; nothing is launched
  | "unsupported_installation" // not the installation the runtime's login runs on (claude, codex: a machine-installed executable; cursor: the bundled SDK)
  | "version_unsupported"; // the installed version predates the login path oar drives (`detail` names the floor)

/**
 * How a login ended. `failed.detail` and `unsupported.detail` are for people:
 * one line in the runtime's own words where it gave one, with every pasted
 * code and token shape redacted.
 */
export type LoginResult =
  /** The runtime's own status query confirms the sign-in (or, when it cannot tell, the runtime reported success). */
  | { readonly kind: "logged_in"; readonly account?: LoginAccount }
  | { readonly kind: "failed"; readonly reason: LoginFailureReason; readonly detail?: string }
  /** `interaction.signal` aborted before the runtime reported success; the login process and everything it started were stopped. */
  | { readonly kind: "cancelled" }
  | { readonly kind: "unsupported"; readonly reason: LoginUnsupportedReason; readonly detail?: string };

export interface LoginOptions {
  /** Same overlay as SessionOptions.env: strings set, null deletes; never changes the host environment. */
  readonly env?: SessionOptions["env"];
  /**
   * Allow the runtime to open a browser on this machine (default true).
   * false prevents local browser opening; auth_url/device_code events still
   * reach the caller. A runtime that never opens a browser stays that way.
   */
  readonly openBrowser?: boolean;
  /** Bound for the whole flow, the person's time in the browser included; each runtime has its own default. */
  readonly timeoutMs?: number;
}

/**
 * Signs the installation in through the runtime's own login, without a
 * terminal. Changes the machine's credentials: oar never calls it on its own.
 *
 * - Events go to `interaction.onEvent`: `auth_url` and `device_code` carry
 *   what a person opens or types, `info` the runtime's guidance. When the
 *   runtime needs a code pasted back, `interaction.prompt` is asked with
 *   `kind: "manual_code"`; the answer is written to the runtime's stdin only.
 * - Never: a token or a pasted code in an event, a result, an error or a log.
 * - Never logs the current account out first: a login that fails, times out
 *   or is cancelled normally leaves the previous login as it was. Native
 *   exceptions are documented per runtime: Kimi can write credentials before
 *   reporting success. Re-read authStatus after an unsuccessful Kimi login;
 *   OAR never rolls back native writes.
 * - Aborting `interaction.signal` stops the login process with everything it
 *   started (an in-process SDK's login: its wait, and any write after it)
 *   and resolves `cancelled`. A prompt still open when the login
 *   settles is moot; the caller closes it.
 * - Once the runtime reports success it has stored the new login: a deadline
 *   or abort after that never yields `timed_out` or `cancelled`. The status
 *   query decides; when it cannot answer (it failed, or the caller aborted)
 *   the result is `logged_in` without an account.
 * - Logins are not serialized: whether two may run at once is the host's
 *   policy.
 */
export type RuntimeLogin = (
  installation: AvailableInstallation,
  interaction: ProviderLoginInteraction,
  options?: LoginOptions,
) => Promise<LoginResult>;

/** Why a logout ended without a runtime that reads logged out. */
export type LogoutFailureReason =
  | "timed_out" // oar's deadline passed before the runtime's logout finished; the logout process and everything it started were stopped
  | "rejected" // the runtime reported that the logout failed (`detail` carries its words)
  | "process_failed" // the executable is no longer there (checked before anything is spawned), the logout process could not start, or it ended without a result
  | "still_logged_in"; // the runtime's logout succeeded, yet its own status query still reads logged in: credentials from the environment or another source (`detail` says what it read)

/**
 * How a logout ended. `failed.detail` and `unsupported.detail` are for
 * people, redacted as a login's are.
 */
export type LogoutResult =
  /**
   * The runtime's own status query confirms it reads logged out after its
   * logout ran (also when it was logged out already), or, when the status
   * cannot tell, the runtime reported that its logout succeeded.
   */
  | { readonly kind: "logged_out" }
  | { readonly kind: "failed"; readonly reason: LogoutFailureReason; readonly detail?: string }
  | { readonly kind: "unsupported"; readonly reason: LoginUnsupportedReason; readonly detail?: string };

export interface LogoutOptions {
  /** Same overlay as SessionOptions.env: strings set, null deletes; never changes the host environment. */
  readonly env?: SessionOptions["env"];
  /**
   * Bound for the runtime's logout; each runtime has its own default. When
   * given, the status query that confirms it gets the rest of this budget
   * instead of its own default, so both share it. That query always gets at
   * least one second, and a process that ignores its stop request gets the
   * kill grace period, so a logout can end slightly after `timeoutMs`.
   */
  readonly timeoutMs?: number;
}

/**
 * Signs the installation out through the runtime's own logout (its command
 * or SDK call), never by deleting its credential files. Changes the
 * machine's credentials: oar never calls it on its own.
 *
 * - The status query decides: `logged_out` when `authStatus` reads logged
 *   out after the logout ran, whatever the logout itself answered (one that
 *   was logged out already is `logged_out` too). A logout that succeeded
 *   while the status still reads logged in is `failed` / `still_logged_in`;
 *   never `logged_out`. When the status cannot tell (`unknown`), the
 *   runtime's own report decides: a logout that succeeded is `logged_out`,
 *   one that failed is its failure.
 * - Credentials outside the runtime's own store (an API key in the
 *   environment, such as `ANTHROPIC_API_KEY` or `CURSOR_API_KEY`) are not
 *   touched.
 * - Whether the credential is also revoked on the vendor's side is the
 *   runtime's own behaviour; each runtime's page says what it does.
 * - Never: a token in a result, an error or a log; nothing the logout
 *   process prints reaches the host's output.
 * - Logouts are not serialized: whether one may run beside a login is the
 *   host's policy.
 */
export type RuntimeLogout = (
  installation: AvailableInstallation,
  options?: LogoutOptions,
) => Promise<LogoutResult>;

/**
 * Whether the runtime is logged in, from its native status or local configuration.
 * `source` names the command, SDK call or configuration observed.
 * `logged_out.detail` can explain setup and the observation scope.
 */
export type AuthStatus =
  | { readonly kind: "logged_in"; readonly account?: LoginAccount; readonly source: string }
  | { readonly kind: "logged_out"; readonly source: string; readonly detail?: string; readonly lastAccount?: LastAccount }
  /** The status query failed, was unreadable, or local configuration cannot establish a login. */
  | {
    readonly kind: "unknown";
    /** Version refusal says nothing about whether the account is signed in. */
    readonly code?: "version_unsupported";
    readonly installedVersion?: string;
    readonly requiredVersion?: string;
    readonly detail?: string;
    readonly source?: string;
    /** Nonempty source labels for observed, unvalidated local configuration. No values. Omitted on query failure; absence does not mean no configuration. */
    readonly configured?: readonly string[];
  };

export interface AuthStatusOptions {
  /** Same overlay as SessionOptions.env: strings set, null deletes; never changes the host environment. */
  readonly env?: SessionOptions["env"];
  /** Bounds the whole status read. At the deadline returns unknown with a timeout detail; owned process cleanup continues in the background. */
  readonly timeoutMs?: number;
}

/**
 * Runs the runtime's status query, never a login flow, and returns no secret.
 * A native query may contact its service or refresh stored credentials.
 * `localOnly` is an evidenced adapter declaration: no network, credential
 * refresh or key-command execution. Absence permits those native effects.
 * `orient` calls only declared readers at local depth.
 */
export type AuthStatusReader = ((
  installation: AvailableInstallation,
  options?: AuthStatusOptions,
) => Promise<AuthStatus>) & { readonly localOnly?: true };
