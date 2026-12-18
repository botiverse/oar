# Claude live configuration evidence

Probe date 2026-12-18 on Windows x64 with Claude Code `2.1.346`. The command
was run from the repository with a fresh session id and the stream-json control
channel. It sent no prompt, so no model turn was requested.

Command

```text
node --import tsx experiments/claude-live-configure-settings.ts
```

The probe opened with `sonnet` and `low`, then performed each control followed
by `get_settings`. The read-back was reduced to `applied.model` and
`applied.effort` before printing.

| Control | Native acknowledgement | Read-back after the control |
|---|---|---|
| `set_model { model: "opus" }` | `success` | `claude-opus-5-5` / `low` |
| `apply_flag_settings { settings: { effortLevel: "high" } }` | `success` | `claude-opus-5-5` / `high` |
| `apply_flag_settings { settings: { effortLevel: "bogus" } }` | `success` | `claude-opus-5-5` / `high` |
| `set_model { model: "haiku" }` | `success` | `claude-haiku-5-5` / `high` |

The unknown effort request returned `success` while leaving the previous
effective level in place. The model switch also returned `success`, while its
effect on the effort selector was visible only in the read-back. An earlier
probe on Claude `2.1.284` reported `null` effort after switching to haiku, so a
portable configure implementation must use the runtime's full read-back and
must not hardcode model-specific effort behavior.

The observed request order was

```text
get_settings → set_model → get_settings → apply_flag_settings → get_settings
→ apply_flag_settings → get_settings → set_model → get_settings
```

This is evidence for the `Session.configure` design gate. A bare native
acknowledgement cannot be exposed as the applied model or effort, and the
read-back must complete before a host admits the next turn.
