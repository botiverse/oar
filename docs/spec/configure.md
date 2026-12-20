# Live configuration

`Session.configure?(configuration)` changes a running session's model and/or
reasoning effort between turns without restarting its process. The member is
present only where the runtime exposes a verified live setter; its absence is
the capability (currently Codex app-server).

## Configuration

```ts
interface SessionConfiguration {
  readonly model?: string;
  readonly effort?: string | null;
}
```

- Given fields apply together in one native operation; omitted fields stay
  unchanged. `effort: null` explicitly clears effort for a model that takes
  none.
- A blank `model` or non-null `effort`, or a configuration with neither field,
  is rejected `unsupported` before anything is sent.
- The call is refused `busy` while a turn is active, queued input is pending,
  or a native compaction or another configure is in progress. A change never
  mutates an input admitted before it; callers re-apply settings after the
  boundary they want.
- The call records a `configure` request (its `configuration` verbatim) and a
  response: `accepted` or `rejected` with a typed `code` and prose `reason`.
  Reachability refusals (`runtime_exited`, `disposed`, `session_released`)
  come from the session kernel like every control.
- The effect is never the request echoed: only the runtime's own `model` /
  `effort` events change `Session.model()` and `Session.effort()`, and an
  accepted response requires the runtime to confirm the selection it ran.

## Codex mapping

Codex sends `thread/settings/update { threadId, model?, effort? }` and
confirms with the pushed `thread/settings/updated { threadId, threadSettings }`
frame. OAR waits for that root push (bounded by `CODEX_SETTINGS_REPORT_MS`),
checks `threadSettings.model` / `threadSettings.effort` against the requested
configuration, and records the notification frame with its `model` /
`effort` events before answering the configure request. A native RPC error or
a mismatched report answers `rejected`: `runtime_refused`; a missing push
within the bound answers `rejected`: `error`. `effort: null` is accepted when
codex reports `effort: null` (or omits it).

Evidence: [Codex runtime page](../runtimes/codex.md#live-configuration),
[unit](../../tests/codex/codex-configure.test.ts) and the
[real app-server regression](../../sea-trial/vendor/codex-configure.vendor.test.ts).
