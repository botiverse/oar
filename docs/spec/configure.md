# Live configuration

`Session.configure?(configuration)` changes a running session's model and/or
reasoning effort between turns without restarting its process. The member is
present only where the runtime exposes a verified live setter; its absence is
the capability. Current mappings cover Codex app-server, Kimi ACP fallback and
KAP, Claude stream-json on Claude Code `>= 2.1.284`, Grok ACP, Antigravity ACP,
Pi SDK/RPC and community Oh My Pi (omp).

## Configuration

```ts
interface SessionConfiguration {
  readonly model?: string;
  readonly effort?: string | null;
}
```

- Given fields apply together in one configure call; omitted fields stay
  unchanged. `effort: null` asks the runtime to clear effort for a model that
  takes none; a runtime that cannot clear an explicit effort override rejects
  it `unsupported`.
- A blank `model` or non-null `effort`, a value containing a NUL character, or
  a configuration with neither field is rejected `unsupported` before anything
  is sent. Validation runs before the busy gate, so a malformed request during
  an active turn or queued input still answers `unsupported`.
- The call is refused `busy` while a turn is active, queued input is pending,
  an active goal is held, or a native compaction or another configure is in
  progress. A change never mutates an input admitted before it; callers
  re-apply settings after the boundary they want.
- An idle session reserves the change before publishing its request. A
  synchronous `rawEvents` observer that calls `configure` again or submits a
  `prompt` on the same session receives `busy`, even for a change that would
  keep the same model. The
  [shared behavior case](../../sea-trial/cases/session-configure.ts)
  exercises this ordering wherever the control is available.
- The call snapshots the configuration when invoked. Reusing or changing
  the caller's object cannot alter a pending request or its native writes.
  The call records a `configure` request (its `configuration` verbatim) and a
  response: `accepted` or `rejected` with a typed `code` and prose `reason`.
  Reachability refusals (`runtime_exited`, `disposed`, `session_released`)
  come from the session kernel like every control.
- The effect is never the request echoed: only the runtime's own `model` /
  `effort` events change `Session.model()` and `Session.effort()`, and an
  accepted response requires the runtime to confirm the selection it ran.

## Codex mapping

On Codex, `Session.configure` is present on `>= 0.133.0`; older or
unreported versions omit the member. Codex sends
`thread/settings/update { threadId, model?, effort? }` and confirms with the
pushed `thread/settings/updated { threadId, threadSettings }` frame. OAR waits
for that root push (bounded by `CODEX_SETTINGS_REPORT_MS`), checks
`threadSettings.model` / `threadSettings.effort` against the requested
configuration, and records the notification frame with its `model` /
`effort` events before answering the configure request. A native RPC error or
a mismatched report answers `rejected`: `runtime_refused`; a missing push
within the bound answers `rejected`: `error`. `effort: null` is rejected
`unsupported` because Codex treats `null` as omitted and cannot clear a
thread's explicit effort override. When every requested field already matches
the session's confirmed non-null root `model` / `effort` and Codex replies
without a push, OAR answers `accepted` at once. A process exit or disposal
while awaiting the push settles as `runtime_exited` or `disposed`. Persistent
Codex threads reject `queue` as `busy` while `configure` is in flight;
`ephemeral: true` Codex sessions hold `queue` inputs in the adapter queue and
drain them after `configure` settles.

Evidence: [Codex runtime page](../runtimes/codex.md#live-configuration),
[unit](../../tests/codex/codex-configure.test.ts) and the
[real app-server regression](../../sea-trial/vendor/codex-configure.vendor.test.ts).

## ACP session lifetime

Kimi ACP, Grok ACP and Antigravity ACP stop sending configuration commands
when the session is disposed. This includes a pending effort step and any
rollback. If a setter is already on the wire, OAR requests cancellation and
settles the control locally. Cancellation cannot undo a native write that
already ran.

On a shared Grok connection the reservation and cancellation apply only to
the session being configured. Other sessions on the same process can still
accept work. See the [two-session tests](../../tests/acp/acp-shared-configure.test.ts)
and [transport tests](../../tests/acp/acp-configure-transport-guards.test.ts).

## Kimi ACP mapping

`Session.configure` is present on Kimi's ACP fallback whenever the opening
response reports a `model` `configOptions` selector (`id: "model"`). A model change
sends `session/set_model { sessionId, modelId }` and waits for the matching
`config_option_update` push (or response read-back). An effort change checks
that the active (or newly switched) model's `configOptions` expose `thinking`
(`category: "thought_level"`) and offer the requested value before sending
`session/set_config_option { sessionId, configId: "thinking", value }` and
waiting for `config_option_update` or response read-back; a model with no
`thinking` selector or an unoffered value rejects `runtime_refused`. When a
combined `{ model, effort }` call changes the model and then fails its effort
step, OAR restores the previous confirmed model (and previous effort when
supported) before answering `rejected`: `runtime_refused`. `effort: null` is
rejected `unsupported` because Kimi ACP exposes no verified cleared-effort
value. Adapter-held `queue` inputs submitted while `configure` is in flight
wait in the host queue and drain after `configure` settles.

Evidence: [Kimi runtime page](../runtimes/kimi.md#models-instructions-and-context),
[unit](../../tests/acp/acp-kimi-configure.test.ts) and the
[real ACP regression](../../sea-trial/vendor/kimi-configure.vendor.test.ts).

## Kimi KAP mapping

`Session.configure` is present on Kimi KAP sessions when the KAP transport is
selected (`>= 2.7.2-botiverse.1` or `>= 2.7.3`). A model or effort change sends
`POST /sessions/{id}/profile` with `agent_config.model` and/or
`agent_config.thinking`. KAP's `data.agent` readback validates the requested
state, while only the real `agent` WebSocket frame enters the record stream.
OAR waits for a matching WebSocket readback after a change, including when the
HTTP response omits it. A response that reports a different model or thinking
level is rejected as `runtime_refused`.

KAP does not expose a verified effort-clearing value, so `effort: null` is
rejected as `unsupported`. Blank values and NUL characters are rejected before
the profile request. The control is refused as `busy` while a turn, held input,
compaction, or another configure is active. Inputs queued after configure has
started remain in OAR's held queue and drain after the configure response.

Evidence: [KAP wire capture](../../experiments/kimi-kap-wire/wire-samples.jsonl),
[KAP unit coverage](../../tests/kimi/kimi-kap-controls.test.ts), and the
[Kimi runtime mapping](../runtimes/kimi.md#models-instructions-and-context).

## Claude stream-json mapping

`Session.configure` is present on Claude stream-json sessions on Claude Code
`>= 2.1.284`; older or unreported versions omit the member. A model change
sends `set_model { model }`, and an effort change sends
`apply_flag_settings { settings: { effortLevel } }`. Claude acknowledges both
with `success` even when it ignores or clamps a value, so OAR always follows
the control with `get_settings` and uses only `response.applied` as the
authoritative model and effort read-back. The private settings payload is
redacted before it enters the record stream. A model-only change can report an
explicit cleared effort when the selected model takes none. `effort: null` is
rejected `unsupported` because Claude has no verified live clear operation.
Combined model and effort changes restore the previous model and flag-setting
effort on a failed native read-back when possible. Effort-only changes also
restore the previous setting after a clamped or ignored acknowledgement. A
transport timeout or write failure returns `error` without starting more
rollback requests. Adapter-held queue input remains held while the controls
and read-back settle, then drains after the configure response.

Evidence: [Claude runtime page](../runtimes/claude.md#models-instructions-and-context),
[unit](../../tests/claude/claude-configure.test.ts) and the
[real CLI regression](../../sea-trial/vendor/claude-configure.vendor.test.ts),
and the [control-channel probe](../../experiments/claude-live-configure-settings.md).

## Grok ACP mapping

`Session.configure` is present when Grok's opening response reports an effective
model. A model change uses `session/set_model { sessionId, modelId }`, followed
by an optional effort change through
`session/set_config_option { configId: "reasoning_effort", value }`. OAR waits
for the response or `config_option_update` read-back and accepts only the model
and effort Grok reports. A model-specific effort menu is checked before the
native request. Native refusals, missing selectors, and mismatched read-backs
are `runtime_refused`. Grok has no verified cleared-effort value, so
`effort: null` is `unsupported`.

Combined changes roll back the prior model and effort when the effort step is
refused. The adapter-held queue remains blocked until the configure response.

Evidence: [Grok runtime page](../runtimes/grok.md#models-and-instructions),
[unit](../../tests/acp/acp-grok-configure.test.ts), and
[live-configure wire notes](../runtimes/live-configure.md).

## Antigravity ACP mapping

`Session.configure` is present when Antigravity's opening response contains a
`model` config selector and a native model read-back. Both model and effort use
`session/set_config_option`. The model request runs first, then the effort
request uses the `thought_level` category's native option id. As at session
open, OAR records the `configOptions` response and waits within the request
deadline for each setter's matching `config_option_update` before running the
effort step or answering the configure request, so a delayed model update cannot
overwrite the effort read-back.

The selected model's effort menu is checked before the effort request. A
missing menu or an unoffered level returns `runtime_refused`, and OAR avoids an
effort request when the local read-back already proves it cannot apply. A model
response with no `thought_level` option emits an explicit cleared effort event,
so a model-only change cannot leave the previous level folded into the
session. Antigravity has no verified native clear value, so `effort: null`
returns `unsupported`.

When a combined change applies the model and the effort step is refused, OAR
restores the previous confirmed model and effort before answering
`runtime_refused`. The control is `busy` during an active turn, held input,
compaction, cancellation observation, or another configure. Held adapter input
drains only after the configure response.

Evidence: [Antigravity runtime page](../runtimes/antigravity.md#between-turn-live-configuration),
[unit](../../tests/acp/acp-antigravity-configure.test.ts), and
[real ACP regression](../../sea-trial/vendor/antigravity-configure.vendor.test.ts).

## Pi mapping

Both Pi execution modes expose configure. The bundled SDK calls
`AgentSession.setModel(model, { persist: false })` and
`setThinkingLevel(level, { persist: false })`. Pi RPC reads `get_state` before
the first write and after each `set_model` or `set_thinking_level`. The first
read captures changes made by extensions between turns. OAR resolves `provider/model`
through Pi's model runtime and checks the effective model and thinking level
after every change. `effort: null` maps to Pi's explicit `off` level, which is
the native representation of no reasoning.

Pi configure is refused while a turn, adapter-held input, compaction, or
another configure is active. A setter may fail after a partial write.
Both modes check the resulting state and attempt to restore the previous
model before restoring its thinking level. If restoration fails, the original
refusal stands and the latest confirmed native values remain visible.
Held input drains only after read-back and the configure response.

Evidence: [Pi runtime page](../runtimes/pi.md#models-instructions-and-context),
[SDK unit](../../tests/pi/pi-live-configure.test.ts), and
[RPC unit](../../tests/pi/pi-rpc-live-configure.test.ts),
[provider requests](../../sea-trial/vendor/effort.vendor.test.ts), and
[SDK transcript failure probe](../../experiments/pi-live-configure-settings.ts).

## Oh My Pi mapping

The community omp adapter sends `set_model { provider, modelId }` and
`set_thinking_level { level }`. Both answer success for a level the model does
not run, so OAR reads `get_state` before the first and after each: it sends only
a level the selected model offers and accepts only the reported result. Neither
writes the user's settings; the session file keeps the change for a resume.

omp carries the thinking level over to a new model that offers it, a configured
`auto` included. A model without levels reports a cleared effort. `effort: null`
is omp's `off`, refused as `runtime_refused` where the model always thinks and
nothing to send where it has no levels. A refused change puts back the previous
model and configured level if either moved.

Evidence: [omp runtime page](../runtimes/omp.md#live-configuration),
[unit](../../tests/community/omp/omp-configure.test.ts) and the
[real RPC regression](../../sea-trial/vendor/omp-configure.vendor.test.ts).
