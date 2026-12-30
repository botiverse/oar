/* oxlint-disable max-lines -- SessionOptions documents the complete cross-runtime opening contract. */
import type { OpenStep } from "./open-step.js";

export type UserConfigurationCategory = "settings" | "mcp" | "instructions";
export type McpTransport = "stdio" | "http";
/**
 * One MCP server a session attaches (`SessionOptions.mcpServers`), in ACP's
 * `McpServer` shape: a stdio server the runtime starts (`command`, `args`,
 * `env`), or a streamable HTTP one (`type: "http"`, `url`, `headers`). No
 * SSE: the MCP spec deprecates it. `name` is the server's name in the
 * runtime, the one its tools are known by (claude: `mcp__<name>__<tool>`).
 *
 * OAR sends `env` and `headers` through the runtime's native configuration
 * channel; retained copies of that configuration mask their values. In other
 * record and error text, the shared known-credential rules select values by
 * name and shape (docs/spec/record-stream.md). Ordinary settings such as
 * NODE_ENV and Content-Type remain readable. Values must be strings: null
 * removal belongs to SessionOptions.env, not this native config.
 */
export type McpServer =
  | { readonly name: string; readonly command: string; readonly args?: readonly string[]; readonly env?: Readonly<Record<string, string>> }
  | { readonly name: string; readonly type: "http"; readonly url: string; readonly headers?: Readonly<Record<string, string>>;
      /** Set by serveMcpTools so the runtime can require the host's server during startup. */
      readonly origin?: "serveMcpTools" };
/**
 * SessionOptions.fork. `through` cuts the copy after one turn: the
 * runtime-native anchor of that turn, read from its root `turn_ended`
 * event's `forkAnchor` (`ViewTurn.forkAnchor` in the session view, which
 * also holds for a log persisted from an earlier process). Turns after it are
 * not in the copy. Omitted: the whole conversation is copied, the same as
 * cutting after the last turn. Only an anchor of a turn the source holds is
 * meaningful (forks keep the source's anchors); one the runtime cannot find
 * rejects the open with its own error. A blank or NUL anchor is refused first.
 */
export interface SessionFork { readonly through?: string }

/**
 * How a session opens. What a runtime cannot honor is refused, never
 * dropped: `session()` rejects with an `UnsupportedOptionError` naming the
 * option rather than open a session that runs without it. A host that must
 * decide before opening reads `Runtime.refusedSessionOptions`
 * (docs/spec/runtime-matrix.md#refused-session-options).
 */
export interface SessionOptions {
  /** Local ACP opening observations. Return promptly. Throws and rejected promises are isolated. */
  readonly telemetry?: { readonly onOpenStep?: (step: OpenStep) => unknown };
  /** Per list page when verifying the saved directory on resume. Positive integer milliseconds within the signed 32-bit timer range. */
  readonly resumeCwdPageTimeoutMs?: number;
  /**
   * Per native readback while a session opens (docs/spec/runtime-matrix.md#opening-readback-budget).
   * Positive integer milliseconds within the signed 32-bit timer range. Omitted: the adapter's default.
   */
  readonly openReadbackTimeoutMs?: number;
  /** Keep the latest provider request attributed to this session's root agent. Capture is off by default. */
  readonly modelRequests?: "latest";
  /**
   * Bound what this process retains for records(), the query folds and cursor
   * replay. Past this many bytes, the oldest frames lose `native` and tool
   * input and output, and are marked `elided`. Records, `seq`, event kinds,
   * usage and text remain. Live observers still receive every record complete,
   * so a host wanting the full history persists it. Omitted: retain everything.
   */
  readonly retainedBytes?: number;
  /**
   * Bound how many records this process retains in `records()` and for cursor
   * replay. Past this count, the oldest records are dropped after live
   * observers receive them complete. If a root `exited` or `released` response
   * would be dropped, the latest such terminal response is kept at the head of
   * `records()` (within the cap when `retainedRecords >= 2`, or beside the
   * newest record when `retainedRecords === 1`). Session projections
   * (`placement`, `status()`, `model()`, `effort()`, `serviceTier()`,
   * `usage()`, `contextUsage()`, `graph()`) fold every record as it arrives and
   * survive trimming unchanged. A cursor whose `afterSeq` predates the retained
   * window replays from the earliest retained record (`records()[0]?.seq`).
   * Positive safe integer; omitted retains every record.
   */
  readonly retainedRecords?: number;
  /** Open an ephemeral session not materialized to the runtime's persisted store or UI session list (Codex `>= 0.169.0` `thread/start` and `thread/fork`, confirmed on readback; refused with `resume` without `fork`, with `name` or `goals: true` on Codex, and by unsupported runtimes). Not recorded. */
  readonly ephemeral?: boolean;
  /**
   * Enable structured native goals, including any model-visible goal tools.
   * Codex and DSH support true. Other runtimes refuse it before open.
   * Omission or false preserves native defaults and exposes no Session.goal.
   * Supply again on resume. This launch choice is not recorded.
   */
  readonly goals?: boolean;
  /**
   * After an accepted abort, clean up processes started by that turn and keep
   * the session usable for the next prompt. Isolated Codex and Grok support
   * true. Other runtimes and shared Codex refuse it before open. Omission or
   * false preserves native behavior.
   *
   * Codex compares process snapshots before the prompt and interrupt. After
   * native confirmation of interruption, it checks process start identities
   * before killing new commands and their descendants. Earlier commands and
   * MCP servers keep their children. An incomplete snapshot or Windows
   * prevents Codex cleanup.
   *
   * Grok stops running terminals OAR hosted for that root turn when native
   * confirms it was aborted. Earlier turns and child sessions keep theirs.
   * The abort request's `cleanup` response reports the outcome and number
   * signalled (docs/spec/record-stream.md).
   * Supply again on resume. This launch choice is not recorded.
   */
  readonly endTurnProcessesOnAbort?: boolean;
  /** Working directory the runtime operates in. With `resume`, a directory other than the session's own is refused where the runtime would run in its own instead (kimi, opencode, antigravity, devin, factory, dsh: `ResumeCwdError`, an `UnsupportedOptionError` on `cwd`); pi and grok can report SessionNotFoundError for that cwd; Cursor reports what its SDK can find with this configuration (docs/runtimes/resume-cwd.md). */
  readonly cwd: string;
  /**
   * Additional workspace directories, resolved relative to cwd. Uses the
   * runtime's native workspace/access setting; cwd remains the primary
   * directory. This neither changes the sandbox mode nor guarantees OS
   * isolation. Loading project rules or instruction files in extra directories
   * varies by runtime and is not guaranteed by this option.
   * Omitted or empty adds no override: native configuration and
   * restore rules apply. Supply again on resume where supported; Kimi
   * refuses a non-empty list on resume because its native path ignores it.
   * Unsupported runtimes reject with UnsupportedOptionError. See
   * docs/spec/runtime-matrix.md#additional-directories for native scope and
   * persistence, including Codex's replacement of runtime workspace roots.
   */
  readonly additionalDirectories?: readonly string[];
  /** Runtime-native model identifier; the runtime's default when omitted. */
  readonly model?: string;
  readonly maxTokens?: number; /** Maximum output tokens per conversation-model request (positive safe integer; omitted preserves the runtime/model default; repeat on resume; refused where unsupported via `refusedSessionOptions.maxTokens`). */
  /**
   * Runtime-native reasoning-effort level for every turn of this Session, one
   * of the chosen model's `ModelEntry.effortLevels`. Applied at open, with or
   * without `resume`: a resumed session runs at the level given here. When
   * omitted the runtime chooses (its default, or on resume what it restores;
   * the runtime pages say which).
   *
   * Invariant: a runtime whose `listModels` reports `effortLevels` accepts
   * `effort`, and a runtime that accepts it lists the levels. A requested
   * effort is never ignored: the adapter applies it through the runtime's
   * native channel and reads the runtime's own report back. A runtime with no
   * effort channel for the selected model rejects with an
   * `UnsupportedOptionError` on `effort`. When the runtime refuses the level,
   * or would run another one (drop it for the model, clamp it, fall back to
   * its default), starting the session rejects with an Error naming the
   * requested level and what the runtime did instead. A runtime that forwards the level unchecked (codex)
   * reads it back as given, and its provider's refusal fails the first turn.
   * `Session.effort()` is the runtime's report, where it gives one.
   */
  readonly effort?: string;
  /** `"lower"` allows an open where the runtime explicitly reports a valid lower reasoning-effort level on its scale (for example a Claude `maxEffortLevel` or model clamp); `"any"` accepts any valid level on the runtime's scale (lower or higher than requested). Requires `effort`. Null/dropped effort, unknown levels, absent reports and read-back errors still fail. Refused by runtimes that do not support effort fallback. */
  readonly effortFallback?: "lower" | "any";
  /** Runtime-native service tier (`ModelEntry.serviceTiers` or `default` opt-out); applied at open. Codex and Claude verify the applied tier at open (unless `serviceTierFallback` is set) and fold native reports into `Session.serviceTier()`; Cursor validates against the live catalog and sends `params.fast` explicitly, keeps `Session.serviceTier()` as `null`, and refuses `serviceTierFallback`. */
  readonly serviceTier?: string;
  /** `"default"` allows an open where the runtime explicitly reports standard service (Codex `serviceTier: null`, Claude `off`/`cooldown` for `fast`); requires `serviceTier`. Aliases, other substitutions, absent reports and errors still fail. Refused by runtimes without server-side applied-tier readback (Cursor). */
  readonly serviceTierFallback?: "default";
  /**
   * JSON Schema for the session's final output, passed through unchanged.
   * Claude applies it at process launch to every turn, including spontaneous
   * turns. A completed Claude turn can still omit structuredOutput if the
   * model never supplies it; hosts must check for the field, not just kind.
   * Codex sends it on each OAR turn/start; steer keeps that turn's schema,
   * queue is refused, and autonomous goal turns have no schema. Codex delegates
   * validation to its provider and returns text only: the host parses and
   * validates it. Grok sends it on every prompt, queue drain and steer and
   * returns its native validated value. OAR never validates a schema or its
   * output. Give it again on resume; reopen to change it. Other core runtimes
   * refuse this option.
   */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /**
   * The session's display name in the runtime's own UI and session list
   * helps a user tell a host's sessions apart from their own. Claude, Codex,
   * Pi, DSH, Muse Code and community Cybion and omp accept it for a new session.
   * On resume, Codex, Pi, DSH and omp set it only when they can establish that
   * the session is unnamed. Claude, Muse Code and Cybion preserve the name.
   * Muse Code can name a fork without changing its source. Other runtimes
   * refuse this option. A blank name or one with a NUL character is refused
   * with `UnsupportedOptionError` before anything starts.
   */
  readonly name?: string;
  /**
   * Resume the native conversation identified by a previous Session.id. Blank,
   * `-`-prefixed and NUL-containing values reject with UnsupportedOptionError.
   * Verified missing-target signals reject with SessionNotFoundError; a target
   * the runtime keeps but will not open now (archived, or held by another
   * process) rejects with SessionUnavailableError; other failed opens keep
   * their own errors. Missing is scoped to the runtime's configuration,
   * including cwd for per-directory stores; kimi/opencode reject a different
   * cwd with UnsupportedOptionError (docs/spec/runtime-matrix.md#missing-resume-targets).
   */
  readonly resume?: string;
  /**
   * Open a NEW native session that starts as a copy of the saved session
   * `resume` names, instead of continuing that session. Requires `resume`;
   * without it the open rejects with `UnsupportedOptionError` on `fork`. The
   * opened Session reports the copy's own id (`Session.id`), read back from
   * the runtime, never the source's; later resumes name that id. The source
   * is not modified and stays resumable on its own. See SessionFork.
   *
   * Other options behave as on a resume of the source, not as on a new
   * session: claude forks with `--resume`, so `systemPrompt` and
   * `appendSystemPrompt` follow `Runtime.resumedSessionOptions`. Exceptions:
   * `name` names the copy as a new session; a codex fork runs the configured
   * default model and effort unless `model` and `effort` are given (it does
   * not keep the source's), and its instruction timing is untested. Claude
   * and Codex support anchored copies. OpenCode v2 accepts whole-session
   * copies when its ACP server advertises fork. See
   * docs/spec/runtime-matrix.md#forking-a-session.
   */
  readonly fork?: SessionFork;
  /** Environment changes for the processes THIS session spawns: a string sets the variable (including an empty string); null removes it from the inherited environment. The host environment is never changed. Subprocess runtimes: the runtime process itself (tools inherit). In-process runtimes: only the agent's tool subprocesses; provider config needs the runtime's native channel there. CAVEAT for PATH-like entries: a runtime that runs tools through a login shell (codex: zsh/bash -lc) lets profile scripts reorder or rebuild PATH (probed: codex demotes injected entries on Linux and macOS path_helper/.zprofile can drop them). Injected CLIs should be invoked by ABSOLUTE path. Pi refuses removals combined with stdio mcpServers because its MCP transport re-inherits the host environment. Refused when non-empty by cursor in its default in-process mode, whose tools run in the host process with no environment of their own (its subprocess mode applies it to the session's child): `session()` rejects with `UnsupportedOptionError` (`Runtime.refusedSessionOptions`, docs/spec/runtime-matrix.md#refused-session-options).
   *
   * Credential-like names with non-path values of at least eight characters,
   * plus password-bearing connection URLs, are redacted within each OAR
   * record and error; native inputs stay unchanged.
   * Model echoes split across streaming deltas are outside this guarantee:
   * hosts must not rely on this rule to prevent a model from revealing a key.
   * Exact name rules: docs/spec/record-stream.md, "Known session credentials".
   */
  readonly env?: Readonly<Record<string, string | null>>;
  /**
   * Omission, `"include"` and an empty list keep the native configuration.
   * `"exclude"` skips user plugins, skills, commands, agents, MCP, hooks,
   * memory and settings. All three categories together have the same effect.
   * On Claude the settings source also supplies user-scope MCP.
   * Native login, history, host options and organization policy remain.
   * Project sources vary by runtime. This does not sandbox tools.
   * See `refusedSessionOptions.userConfiguration` and `partialUserConfiguration`.
   */
  readonly userConfiguration?: "include" | "exclude" | { readonly exclude: readonly UserConfigurationCategory[] };
  /**
   * REPLACE the runtime's built-in system prompt (Claude prompt file, Codex
   * baseInstructions, Pi resource-loader systemPrompt). On Claude resume a
   * different value takes effect after native compaction; omitting it retains
   * the saved value only until compaction, then uses the new-session default.
   * Codex replaces immediately and retains the saved value when omitted.
   * See Runtime.resumedSessionOptions for measured timing and omission behavior.
   * Refused by cursor, kimi, antigravity and pi-durable with
   * UnsupportedOptionError; see Runtime.refusedSessionOptions and the runtime
   * matrix for version/value-specific refusals.
   */
  readonly systemPrompt?: string;
  /**
   * Append after the included native configuration and harness instructions, preserving both.
   * On Claude and Codex resume a different value takes effect after native
   * compaction. Omitting it retains the saved value only until compaction,
   * then uses the new-session default. Supply the current Claude/Codex prompt
   * on every open to retain it after compaction. Other runtimes' measured timing and
   * omission behavior are declared in Runtime.resumedSessionOptions; absence
   * means untested. Kimi KAP accepts this option on create and resume. Its ACP
   * fallback, Cursor, CodeBuddy and Devin refuse it with UnsupportedOptionError.
   * Antigravity refuses it when its server lacks append support.
   * Grok append-only resume must omit this option to
   * retain the saved value; changing it requires systemPrompt as well.
   */
  readonly appendSystemPrompt?: string;
  /**
   * Attach these MCP servers for this session. Supply them again on resume.
   * The runtime keeps servers from included configuration sources. Its native
   * rules determine how name collisions resolve and which environment a stdio
   * server inherits before its entry's `env` is applied.
   * Names must be unique. Reserved JavaScript object accessor names and
   * `__proto__` are refused with `UnsupportedOptionError`.
   * Check the installation's MCP transports and refused session options before
   * attaching servers. `refusedSessionOptions.mcpServerCredentials` covers
   * entries with nonempty stdio `env` or HTTP `headers`, including bearer
   * tokens from `serveMcpTools`. An unsupported entry rejects the open with
   * `UnsupportedOptionError` on `mcpServers`.
   * See docs/spec/runtime-matrix.md#refused-session-options.
   */
  readonly mcpServers?: readonly McpServer[];
  /**
   * Runtime-native tool names to disable through the runtime's own deny
   * channel. Names keep the runtime's vocabulary (including MCP names such
   * as `mcp__server__tool`); oar never constructs an allowlist or filters
   * tool events after execution. Give the list again on resume. Omitted or
   * empty means no additional restriction from OAR; native saved configuration
   * may still apply. Unsupported native deny channels
   * reject the open with UnsupportedOptionError. Native matching remains
   * native: Claude and Pi accept unmatched names without disabling anything
   * or reporting an error. See each runtime page for validation and groups. This is tool selection, not an OS
   * sandbox: another allowed tool may provide the same capability.
   */
  readonly disallowedTools?: readonly string[];
  /**
   * Extra command-line arguments for the runtime process this session
   * starts, for a host that knows a runtime flag OAR does not model (for
   * example codex `-c service_tier="fast"`). They go where that runtime's
   * CLI takes options; each runtime page says where. OAR passes them
   * unchecked and promises nothing about their effect: an argument can
   * conflict with one OAR passes, one that changes the protocol OAR speaks
   * (claude's output format, codex's `--listen`) breaks the session, and a
   * flag the runtime does not know usually makes it exit (the open rejects;
   * claude opens with its exit as the first record). OAR's own checks
   * (model, effort and the other typed options read back from the runtime)
   * cover only those options. OAR never records them (no record, event,
   * error or voyage header), though a runtime's own error output can quote
   * them. They are NOT secret: any local user can read a process's argv (`ps`), so credentials belong in `env`. Give them again on resume.
   * Refused when non-empty by runtimes with no process of their own (pi, cursor) and by morph: `session()` rejects with `UnsupportedOptionError` (`Runtime.refusedSessionOptions`).
   */
  readonly launchArgs?: readonly string[];
  /** Lower native background auto-memory defaults to `"off"` at the runtime's lowest configuration layer so explicit user, workspace or system settings still override it; refused where no such layer exists (`refusedSessionOptions.nativeMemoryDefault`). */
  readonly nativeMemoryDefault?: "off";
  /**
   * Stop the runtime sending the session's transcript or log to its vendor
   * outside the model requests themselves. Omitted preserves the user's and
   * runtime's own settings; there is no `"on"`. When given, `"off"` wins over
   * a user opt-in (the protective direction). Separate telemetry metrics are
   * out of scope. Supply again on resume. Refused where no verified switch
   * exists (`refusedSessionOptions.sessionLogUpload`).
   */
  readonly sessionLogUpload?: "off";
  /** Leave native permission, approval and sandbox config in charge instead of injecting OAR bypass flags (repeat on resume/fork; not recorded; unhandled approval requests still decline; refused where unsupported). */
  readonly nativePermissions?: "inherit";
  /**
   * The host answers the agent's questions: they wait, with no deadline, for
   * `Session.answerQuestion`, which is present only with this option. Omitted
   * keeps the runtime's unattended behavior. Questions only, never approvals.
   * Not recorded; give it again on resume and fork. Refused where unsupported
   * (`refusedSessionOptions.userQuestions`).
   */
  readonly userQuestions?: "host";
  /**
   * Permission requests from the agent. Omitted keeps the runtime's existing
   * unattended behavior and is supplied again on resume or fork. `host` holds
   * requests for `Session.answerApproval`; `decline` starts a non-bypass mode
   * that denies permission-gated actions without saving a grant, answering any
   * native request with its unique `reject_once` option or `cancelled`.
   */
  readonly approvals?: "host" | "decline";
}
