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

This is adapter evidence. It does not establish a public OAR approval API.
The current CodeBuddy adapter starts every session with
`--permission-mode bypassPermissions`, so its normal OAR path cannot produce
the host-visible request observed in `default`. A follow-up implementation
should wait for the public approvals contract in issue #1522 and then decide
whether an explicit host policy should select the launch mode and how
`Session.answerApproval` would identify a request.
