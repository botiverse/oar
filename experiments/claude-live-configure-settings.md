# Claude live configuration evidence

Probe date 2026-12-18. Windows x64 with Claude Code `2.1.346` established the
initial four-step alias and unknown-effort read-back sequence without a model
turn; Linux x64 with Claude Code `2.1.352` ran the full isolated two-phase
script below (unauthenticated alias and validation-error controls plus local
`claude-aimock` controls for concrete model IDs, clamping, clearing, retained
flag-setting revival, wire delivery, and settings-file persistence). Every
subprocess in the two-phase script runs in a fresh temporary `HOME` and
`CLAUDE_CONFIG_DIR` with host credentials cleared; no real account credentials
or external network requests are used.

Command

```text
node --import tsx experiments/claude-live-configure-settings.ts
```

## Phase 1: offline alias, unknown-effort, and validation-refusal controls

Opened with `--model sonnet --effort low` and all credentials cleared, then
performed each control followed by `get_settings` (reduced to `applied.model`
and `applied.effort` before printing). A separate isolated subprocess with a
synthetic API key pointed at a closed `127.0.0.1` loopback port verified the
unreachable-provider refusal:

| Control | Native acknowledgement | Read-back after the control |
|---|---|---|
| `set_model { model: "opus" }` | `success` (`response.model: "claude-opus-5-5"`) | `claude-opus-5-5` / `low` |
| `apply_flag_settings { settings: { effortLevel: "high" } }` | `success` | `claude-opus-5-5` / `high` |
| `apply_flag_settings { settings: { effortLevel: "bogus" } }` | `success` | `claude-opus-5-5` / `high` |
| `set_model { model: "haiku" }` | `success` (`response.model: "claude-haiku-5-5"`) | `claude-haiku-5-5` / `high` |
| `set_model { model: "claude-haiku-4-5-20251001" }` (no credentials) | `error` (`error_code: "check_failed"`) | `claude-haiku-5-5` / `high` |
| `set_model { model: "claude-haiku-4-5-20251001" }` (closed loopback URL) | `error` (`error_code: "check_unreachable"`) | `claude-sonnet-5-5` / `low` |

The unknown effort request returned `success` while leaving the previous
effective level in place. Built-in short aliases (`sonnet`, `opus`, `haiku`)
resolve locally without credentials (`2.1.346` and `2.1.352` alike); switching
to `haiku` reported `high` because the moving `haiku` alias switched from
effort-less `claude-haiku-4-5-20251001` (observed on `2.1.284`) to
effort-capable `claude-haiku-5-5` in `2.1.293`. Passing a concrete model ID
without credentials or against an unreachable endpoint fails `set_model` with
`check_failed` or `check_unreachable` and leaves `applied.model` unchanged.

## Phase 2: concrete model validation, clamping, clearing, and revival (`claude-aimock`, `2.1.352`)

Opened with `--model sonnet --effort low` against local `startClaudeAimock`:

| Control | Validation `/v1/messages` calls | Native acknowledgement | Read-back (`applied.model` / `applied.effort`) |
|---|---:|---|---|
| `set_model { model: "opus" }` | `0` | `success` (`{ model: "claude-opus-5-5" }`) | `claude-opus-5-5` / `low` |
| `apply_flag_settings { settings: { effortLevel: "xhigh" } }` | `0` | `success` | `claude-opus-5-5` / `xhigh` |
| `set_model { model: "claude-opus-4-6" }` | `1` (`max_tokens: 1`) | `success` (`{ model: "claude-opus-4-6" }`) | `claude-opus-4-6` / `high` |
| `set_model { model: "claude-haiku-4-5-20251001" }` | `1` (`max_tokens: 1`) | `success` (`{ model: "claude-haiku-4-5-20251001" }`) | `claude-haiku-4-5-20251001` / `null` |
| `set_model { model: "opus" }` | `0` | `success` (`{ model: "claude-opus-5-5" }`) | `claude-opus-5-5` / `xhigh` |
| `set_model { model: "claude-opus-4-6" }` | `0` (cached in process) | `success` (`{ model: "claude-opus-4-6" }`) | `claude-opus-4-6` / `high` |

Key consequences for `Session.configure`:

1. **Non-alias `set_model` validates over `/v1/messages` on first use:** concrete
   model IDs (such as `ModelEntry.resolvedId`, non-alias entries in
   `claudeRuntime.listModels`, or caller-pinned model IDs) trigger a 1-token
   `/v1/messages` validation probe the first time that process selects them
   (cached on later switches in the same process) before `control_response`
   resolves, and answer `subtype: "error"` (`check_failed` or
   `check_unreachable`) when validation fails. The validation probe emits zero
   stream-json frames on stdout and leaves `get_usage` (`session.model_usage`)
   at `{}`.
2. **Model switches clamp, clear, and revive retained `flagSettings` effort:**
   `set_model`'s response carries only `{ model }`. Switching to
   `claude-opus-4-6` silently clamps `xhigh` to `high`; switching to
   `claude-haiku-4-5-20251001` clears `applied.effort` to `null`; switching
   back to `opus` revives `xhigh` because `apply_flag_settings` keeps
   `effortLevel: "xhigh"` in Claude's in-memory flag settings across clamped
   and effort-less hops. Every `Session.configure` call must therefore read
   `get_settings.applied` after completing its native control(s) before
   admitting the next turn.
3. **Wire delivery and no disk persistence:** a subsequent user turn sent
   `model: "claude-opus-4-6"` and `output_config.effort: "high"` to the
   scripted provider, and neither `CLAUDE_CONFIG_DIR/settings.json` nor
   `cwd/.claude` was created.
