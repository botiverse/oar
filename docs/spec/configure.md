# Live configuration

`Session.configure?(configuration)` changes a running session's model and/or
reasoning effort between turns without restarting its process. The member is
present only where the runtime exposes a verified live setter; its absence is
the capability. Current mappings cover Codex app-server and the Kimi ACP
fallback.

## Configuration

```ts
interface SessionConfiguration {
  readonly model?: string;
  readonly effort?: string | null;
}
```

- Given fields apply together in one native operation; omitted fields stay
  unchanged. `effort: null` asks the runtime to clear effort for a model that
  takes none; a runtime that cannot clear an explicit effort override rejects
  it `unsupported`.
- A blank `model` or non-null `effort`, a value containing a NUL character, or
  a configuration with neither field is rejected `unsupported` before anything
  is sent.
- The call is refused `busy` while a turn is active, queued input is pending,
  an active goal is held, or a native compaction or another configure is in
  progress. A change never mutates an input admitted before it; callers
  re-apply settings after the boundary they want. A queue admitted while a
  configure is already in progress remains adapter-held and drains after the
  configure settles.
- The call records a `configure` request (its `configuration` verbatim) and a
  response: `accepted` or `rejected` with a typed `code` and prose `reason`.
  Reachability refusals (`runtime_exited`, `disposed`, `session_released`)
  come from the session kernel like every control.
- The effect is never the request echoed: only the runtime's own `model` /
  `effort` events change `Session.model()` and `Session.effort()`, and an
  accepted response requires the runtime to confirm the selection it ran.

## Codex mapping

`Session.configure` is present on Codex `>= 0.133.0` only; older or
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
while awaiting the push settles as `runtime_exited` or `disposed`.

Evidence: [Codex runtime page](../runtimes/codex.md#live-configuration),
[unit](../../tests/codex/codex-configure.test.ts) and the
[real app-server regression](../../sea-trial/vendor/codex-configure.vendor.test.ts).

## Kimi ACP fallback mapping

The member is present when the opening response reports a `model` selector.
Kimi sends `session/set_model` for a model change. An effort change also
requires a `thought_level` selector for the active or newly selected model,
then sends `session/set_config_option { configId: "thinking", value }`.
Each operation waits for a matching `config_option_update` or response
read-back, and a refused combined change rolls the model back when possible.
KAP uses a separate transport and does not expose this member in this release.

Evidence: [Kimi runtime page](../runtimes/kimi.md#models-instructions-and-context),
[unit](../../tests/acp/acp-kimi-configure.test.ts) and the
[aimock regression](../../sea-trial/vendor/kimi-configure.vendor.test.ts).
