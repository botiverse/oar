# Live model and effort changes

Local probes, 2026-09-29: claude 2.1.284, codex-cli 0.155.1, grok 1.0.41,
kimi 2.0.0, pi SDK 0.84.2 ([experiments/effort-channels.ts](../../experiments/effort-channels.ts)),
and Antigravity ACP 1.6.2 on 2026-12-22 ([sea-trial/vendor/antigravity-configure.vendor.test.ts](../../sea-trial/vendor/antigravity-configure.vendor.test.ts)). These
are native facts for `Session.configure({ model?, effort? })`, which OAR ships
for Claude (`>= 2.1.284`,
[`packages/oar/src/runtimes/claude/live-configure.ts`](../../packages/oar/src/runtimes/claude/live-configure.ts)),
Codex (`>= 0.133.0`,
[`packages/oar/src/runtimes/codex/configure.ts`](../../packages/oar/src/runtimes/codex/configure.ts)),
Kimi KAP (when its native KAP transport is selected), Kimi's ACP fallback
(when opening `configOptions` includes `model`), Grok ACP, Antigravity ACP,
and Pi SDK/RPC
([`packages/oar/src/runtimes/kimi/session.ts`](../../packages/oar/src/runtimes/kimi/session.ts),
[`packages/oar/src/runtimes/grok/live-configure.ts`](../../packages/oar/src/runtimes/grok/live-configure.ts),
[`packages/oar/src/runtimes/antigravity/live-configure.ts`](../../packages/oar/src/runtimes/antigravity/live-configure.ts),
[`packages/oar/src/runtimes/pi/live-configure.ts`](../../packages/oar/src/runtimes/pi/live-configure.ts),
and [`packages/oar/src/shared/acp/session.ts`](../../packages/oar/src/shared/acp/session.ts);
see [configure](../spec/configure.md),
[claude](claude.md#models-instructions-and-context),
[codex](codex.md#live-configuration),
[grok](grok.md),
[kimi](kimi.md#models-instructions-and-context), and
[pi](pi.md)).

The cross-runtime sea-trial case
[`session.configure-contract`](../../sea-trial/cases/session-configure.ts)
is capability-gated on `Session.configure` and checks shared validation
(including whitespace, NUL and validation-before-busy), recorded
request/response and snapshot boundaries, observer reservation against a
prompt or overlapping configure, read-back, busy-boundary, queue-order,
effort-clearing and post-dispose reachability behavior. Adapter tests remain
responsible for each native protocol's wire shape.

**The question.** Which native surface changes the model and/or reasoning
effort of a *running* session between turns without restarting the runtime
process, and how does that meet each adapter's queue? Where `Session.configure`
is implemented (Claude `>= 2.1.284`, Codex `>= 0.133.0`, Kimi KAP and Kimi's
ACP fallback, Grok ACP, Antigravity ACP, and Pi SDK/RPC), a host can change either setting between turns in place. On the
other surveyed runtimes, OAR applies both at open only
(`SessionOptions.model` / `effort`, read back against the runtime's own report),
so a host switching mid-conversation disposes the Session at a turn boundary
and resumes the native id with new options. Claude stream-json, Kimi KAP and
Kimi ACP and Antigravity ACP keep the process alive and wait for the runtime's read-back before
draining held input. Restarting remains the recovery path for unsupported transports,
and it causes a new handshake where Claude re-runs its SessionStart hooks and
every runtime starts its MCP servers again.

## What each runtime offers

| Runtime | Model, live | Effort, live | The runtime's word afterwards | Queue that a change must be ordered against |
|---|---|---|---|---|
| claude 2.1.284 / 2.1.352 | control request `set_model {model}` | control request `apply_flag_settings {settings: {effortLevel}}` (`set_max_thinking_tokens` is the older budget knob) | `set_model` answers `{model}` (and sends a 1-token `/v1/messages` validation probe for concrete non-alias model ids, failing `error` if validation fails); `apply_flag_settings` answers a bare `success`; `get_settings.applied.{model, effort}` reports what took effect | adapter-held (OAR drains one message per turn end by writing stdin) |
| codex 0.155.1 | `thread/settings/update {threadId, model}` (experimental API, which OAR enables; OAR already uses it at open to set a resumed thread's effort) | `thread/settings/update {threadId, effort}` | reply `{}`, then `thread/settings/updated {threadSettings: {model, effort, ...}}` | native (`thread/queue/add`): a drained submission runs the thread's current settings |
| grok 1.0.41 | `session/set_model` or `session/set_config_option {configId: "model"}` | `session/set_config_option {configId: "reasoning_effort"}` | the answer's `configOptions` (current values), a `config_option_update` push, and `_x.ai/session_notification model_changed {model_id, reasoning_effort}` | adapter-held (OAR drains one prompt per turn end) |
| kimi 2.0.0 | `session/set_model` (also a `model` config option) | `session/set_config_option {configId: "thinking"}` | the answer's `configOptions` and a `config_option_update` push | adapter-held |
| kimi KAP `>= 2.7.2-botiverse.1` | `POST /sessions/{id}/profile {agent_config: {model}}` | `POST /sessions/{id}/profile {agent_config: {thinking}}` | `data.agent` and `agent` WebSocket readback | adapter-held |
| antigravity ACP `>= 1.5.0` | `session/set_config_option {configId: "model"}` | `session/set_config_option` with the native `thought_level` option id | response `configOptions` and a matching `config_option_update` | adapter-held |
| pi SDK 1.9.0 / RPC | `AgentSession.setModel(model)` / RPC `set_model {provider, modelId}` | `AgentSession.setThinkingLevel(level)` / RPC `set_thinking_level {level}` | `thinking_level_changed {level}`; `AgentSession.model` / `thinkingLevel` getters (`get_state` over RPC) | adapter-held (OAR starts the next held input at `agent_settled`) |
| cursor [`@cursor/sdk` 1.5.3](cursor.md#models-instructions-and-context) (SDK inspection) | `agent.send(message, { model })` starts a run, so OAR omits `Session.configure` | the same selection's reasoning parameter (`effort`, `reasoning` or `reasoning_effort` by model family) | `agent.model` updates after a successful send with a model. `run.wait()` reports the run's selection. | adapter-held (OAR sends the next held input as a new run when the current one ends) |

Probed, token-free:

- **claude:** on one idle process opened with `--model sonnet --effort low`,
  `set_model opus` moved `get_settings.applied` to `claude-opus-5-5` / `low`,
  `apply_flag_settings {effortLevel: "high"}` to `high`, and `set_model haiku`
  to `claude-haiku-4-5-20251001` / `null` (the model takes no effort). Every
  answer had `subtype: "success"`, including `apply_flag_settings` with an unknown
  level, so only a `get_settings` read-back tells what took effect.
  `system/init` says `per_turn_effort_active: true`: claude sends an effort
  change inside the conversation at the turn where it changes, keeping the
  prompt cache (`system/per_turn_effort_changed` reports a fallback).
  `update_settings` writes settings *files* and is not a session setter.
  Follow-up control-channel probes on Claude `2.1.346` and `2.1.352` (with local
  `claude-aimock`) are recorded in
  [`experiments/claude-live-configure-settings.md`](../../experiments/claude-live-configure-settings.md).
  Unknown effort levels still answer `success` while keeping the prior applied
  level. Switching to `haiku` reported `claude-haiku-5-5` / `high` because the
  moving `haiku` alias switched from effort-less Haiku 4.5 (`2.1.284`) to
  effort-capable Haiku 5.5 in `2.1.293`; concrete `claude-opus-4-6` silently
  clamps `xhigh` to `high`, concrete `claude-haiku-4-5-20251001` still clears
  `applied.effort` to `null`, and switching back to `opus` revives `xhigh`
  because `apply_flag_settings` retains `effortLevel` in memory across clamped
  and effort-less model hops. Built-in short aliases (`sonnet`, `opus`, `haiku`)
  resolve locally (`response: {model}`), whereas concrete model ids trigger a
  1-token `/v1/messages` validation probe on first selection in the process
  before answering (failing `error` with `check_failed` or `check_unreachable`
  and leaving `applied.model` unchanged when validation fails, without emitting
  stream frames or counting toward `get_usage` `session.model_usage`). Neither
  setter writes `settings.json`, and
  the next prompt turn sends the live-configured model and `output_config.effort`
  on the wire. Every `configure` call must therefore read `get_settings.applied`
  after its control(s) complete rather than trusting the acknowledgement or
  inferring effort from the model name.
- **codex (aimock provider):** between two turns of one thread,
  `thread/settings/update {effort: "high"}` answered `{}`, codex pushed
  `thread/settings/updated` with `effort: "high"`, and both the next prompted
  turn's Responses request and the turn codex started from its own queue
  afterwards carried `reasoning.effort: "high"`. `thread/queue/add` takes no
  per-submission overrides (`threadId`, `input`, `clientUserMessageId`).
  `turn/start` also takes `model` / `effort` ("for this turn and subsequent
  turns"); `turn/settings/update {turnId, model, effort}` changes one
  *running* turn only ("not future turns"). `config/value/write` edits
  `config.toml` and is not a session setter. Nor is a `config` override on
  `thread/resume`: it rebuilds the thread's settings from `config.toml`, so a
  resume that does not repeat `model` switches to the configured default
  (live: `gpt-6-luna` came back as `gpt-6-astra`), and the rebuild stays with
  the thread even without a turn. `thread/settings/update` to the level a
  thread already runs pushes nothing.
- **grok, kimi, Antigravity:** `session/set_config_option` works on an idle
  session, with no prompt needed. A model switch re-derives the effort option's
  menu for the new model (grok-4.5 offers high/medium/low where grok-4.7 adds
  xhigh; kimi-k2.5 offers off/on/low where k3 offers low/high/max), keeping a
  level the new menu still has. Antigravity 1.6.2 returns the complete
  `configOptions` snapshot in the setter response and follows each setter
  (including a same-value call) with an asynchronous `config_option_update`. An unknown value is refused
  `-32602 Invalid params`.
- **pi:** on 0.84.2 both setters rewrote pi's *global* settings as the user's
  new default (`settingsManager.setDefaultModelAndProvider`,
  `setDefaultThinkingLevel` when the level changed). From 0.84.3 onward
  (re-verified on 1.9.0 in
  [`experiments/pi-live-configure-settings.ts`](../../experiments/pi-live-configure-settings.ts),
  above OAR's 1.4.0 RPC floor), embedded `AgentSession.setModel` /
  `setThinkingLevel` default `options.persist` to `false` (writing
  `settings.json` only when `{ persist: true }` is passed explicitly), while
  subprocess `--mode rpc` `set_model` / `set_thinking_level` accept no
  `persist` flag and are unconditionally session-scoped. Both leave
  `settings.json` byte-identical, besides appending `model_change` /
  `thinking_level_change` to a persistent session file. Note that `setModel`
  resolves the target model's thinking level from per-model or global defaults
  in `settings.json` before falling back to the session's current
  `thinkingLevel`, then clamps to the model's supported levels: a model-only
  live change on pi must re-apply an unpersisted session effort if it is meant
  to survive the model switch.

Not probed anywhere: a change *during* a turn (claude and ACP accept the
request at any time, but when it reaches the running model calls is unknown;
codex's `turn/settings/update` is the one surface documented for it), and a
change racing a queued input.

## Codex queue-order follow-up

The latter race now has a deterministic native probe in
[`experiments/codex-configure-queue-order.ts`](../../experiments/codex-configure-queue-order.ts).
On Codex CLI 0.177.4 for Windows x64, using the local aimock provider,
the probe first set the thread to `low`, held one turn, admitted a native
`thread/queue/add`, then issued `thread/settings/update { effort: "high" }`
while the first turn was still active. The queued turn's Responses request
carried `reasoning.effort: "high"` and completed normally.

This is native protocol evidence of a causal-ordering hazard for
`Session.configure`: `thread/queue/add` does not snapshot settings for the
submission, so a later update can retroactively mutate an input admitted
earlier. OAR's Codex adapter refuses configuration while a turn or queued input
is pending. Claude's adapter uses the same idle boundary and holds adapter
queue input until the configure read-back settles
([configure](../spec/configure.md)).

## What a `Session.configure` would have to settle

- **A control like the others.** A `configure` request record answered by
  the runtime's own acknowledgement. The effect is the `model` / `effort`
  events the runtime then says, never the request echoed (the rule the
  open-time read-back follows). claude's `set_model` reports only `{model}`
  and `apply_flag_settings` reports a bare `success`; only `get_settings`
  reports `applied.{model, effort}`, alongside the merged user settings. As at
  open ([decision](../design/decisions.md#recording-claudes-effort-read-back-2026-09-29)),
  the raw `get_settings` answer would be redacted to `applied` before entering
  the stream, and switching to a model whose `applied.effort` is `null` would
  also need an explicit cleared-effort representation so `Session.effort()`
  does not retain a stale level.
- **Turn boundaries and queues.** Every accepted input must keep the settings
  in force when it was admitted. On the adapter-held queues (claude, grok,
  kimi, pi, cursor) the adapter drains one held input at each turn end, while
  codex's native `thread/queue/add` drains without snapshotting thread settings
  and would be retroactively mutated by an earlier `thread/settings/update`
  (see `experiments/codex-configure-queue-order.ts` above). Refusing
  `configure` with `busy` while a turn is active or queued input is pending (or
  deferring it behind all already queued inputs at an explicit idle boundary)
  preserves causal ordering across both queue models.
- **Where the setter has side effects.** pi 0.84.2 rewrote the user's global
  defaults on every setter call, which blocked an early design; from 0.84.3
  onward (including OAR's 1.4.0 RPC floor and 1.9.0 SDK) embedded setters
  default `options.persist` to `false` and RPC setters never persist to
  `settings.json`, recording only session transcript entries when persistent.
- **Resume semantics stay separate.** Asked for nothing, codex, grok and kimi
  restore the level the session last ran with; pi restores the level its
  session file recorded, and an explicit level on resume is not recorded;
  claude restores none; a resumed cursor agent restores no model, so OAR
  reopens it with its latest run's selection (`Agent.listRuns`,
  [model.ts](../../packages/oar/src/runtimes/cursor/model.ts)). A configure changes the running session; what the
  next resume restores remains each runtime's rule and belongs in its page.
  `Runtime.resumedSessionOptions` declares that rule, in this release for the
  system prompt options (`systemPrompt`, `appendSystemPrompt`), `effort` on
  Bottega, and `maxTokens` on DSH
  ([resumed session options](../spec/runtime-matrix.md#resumed-session-options)).
