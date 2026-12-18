# CodeBuddy ACP permission evidence, 2026-12-18

This experiment checks whether CodeBuddy's ACP client can expose a permission
request to its host. It uses CodeBuddy 2.191.3 with a fresh temporary HOME and
a loopback OpenAI-compatible provider. No account, external model service or
repository file is used. The provider returns a synthetic `Write` tool call.
The probe also forces `CODEBUDDY_CONFIG_DIR` below that temporary HOME and
removes any inherited `CODEBUDDY_AUTH_TOKEN`.

Run it with the executable from the official npm package:

```sh
node permission-probe.mjs /absolute/path/to/codebuddy default
node permission-probe.mjs /absolute/path/to/codebuddy dontAsk
node permission-probe.mjs /absolute/path/to/codebuddy bypassPermissions
node permission-probe.mjs /absolute/path/to/codebuddy grant
node permission-probe.mjs /absolute/path/to/codebuddy resume
node permission-probe.mjs /absolute/path/to/codebuddy settings-precedence
```

The `default` case cancels the request. The `dontAsk` case refuses the tool
without sending a request. The `bypassPermissions` case runs the tool without
a request. The `grant` case answers the first request with `allow_always` and
checks a second tool call in the same session. The `resume` case repeats that
check after closing the first ACP process and loading the same native session
in a fresh process.

## Observed result

| Mode | ACP permission requests | Tool result | Observation |
| --- | ---: | --- | --- |
| `default` | 1 | cancelled | Request offered `allow_always`, `allow_once` and `reject_once`; the host can cancel it. |
| `dontAsk` | 0 | denied | No reverse request reached the host. |
| `bypassPermissions` | 0 | completed | The tool ran without a host decision. |
| `grant` | 1 | two completed turns | The first `allow_always` answer was reused for the second call in the same session. |
| `resume` | 2 | two completed turns | The session ID stayed the same, but the fresh process emitted a second permission request. The `allow_always` grant was process-scoped in this run. |
| `settings-precedence` | 1 | cancelled | User and project settings request `bypassPermissions`, but an explicit `--permission-mode default` still reaches the host. |

The raw request in the `default` case has the following safe shape:

```json
{
  "method": "session/request_permission",
  "params": {
    "options": [
      { "kind": "allow_always", "optionId": "allow_always" },
      { "kind": "allow_once", "optionId": "allow" },
      { "kind": "reject_once", "optionId": "reject" }
    ],
    "toolCall": { "_meta": { "codebuddy.ai/toolName": "Write" } }
  }
}
```

This is adapter evidence. The CodeBuddy adapter uses bypass by default, passes
`--permission-mode default` for `approvals: "host"`, and passes
`--permission-mode dontAsk` for `approvals: "decline"`. The
settings-precedence case and vendor regression confirm that explicit
`--permission-mode` arguments win over both user and project settings.
