# Devin ACU observations (2026-12-29)

Linux x64, native Devin CLI 3000.18.2 (b22fc24837bd), ACP v1.
A fresh otherwise-empty session advertised `session-stats`, not `usage`, in
`available_commands_update`. Two short no-tool prompts in a fresh session and
one explicit `/session-stats` produced these selected numeric observations:

| Frame | ACU |
| --- | ---: |
| First completed turn, usage_update._meta["cognition.ai/totalAcuCost"] | 0.017909500747919083 |
| Second completed turn, same field | 0.039821499958634377 |
| sessionStats.requests[0], uid=acu, kind.type=cumulativeMetric, kind.value | 0.017909500747919083 |
| sessionStats.requests[1], same dimension | 0.021911999210715294 |

The statistics appeared as an agent message chunk with
`_meta["cognition.ai/instant"] = true` and
`_meta["cognition.ai/sessionStats"]` containing the request list.
The standard prompt answer contained tokens but not ACU.
After reconnecting and loading the same native session, two usage updates
each repeated 0.039821499958634377; an explicit session-stats returned the
same two request totals. The fresh empty session stats returned an empty request
list, not a numeric ACU estimate.

Reproduce using a signed-in native client and a disposable empty workspace:
observe ACP initialize/new, send two short ordinary prompts and the advertised
`/session-stats` command, then reconnect/load that same new session, inspect
usage_update metadata and repeat the stats command. The prompts consume quota;
use the test fixture for repeated verification. No account data or auth
material is included here. No inference about the account's billing strategy,
invoice, independently attributed subagent cost or credits-based plan follows
from these observations.

To check the public OAR adapter without starting another model turn, reopen
that disposable session with its original directory and ID:

```sh
pnpm tsx experiments/devin-acu-2026-12-29/resume.ts "$DEVIN_TEST_CWD" "$DEVIN_TEST_SESSION"
```

The probe prints only the live and replayed numeric estimates and exits
nonzero when a reading is missing or the two differ. On the two-turn session
above, both were 0.039821499958634377. The probe sends no prompts.

The session lifetime estimate is distinct from the since-open token contract.
The projection preserves only the largest nonnegative finite cumulative
snapshot observed for the root; late or duplicated smaller readings cannot
lower it. No independent ledger of adjustments/refunds is available; downward
corrections are not represented. Nothing is inferred from prose, absent
metadata, or credits-only responses. Native session IDs, not OAR opens, are the
scope for comparing these figures. Do not sum multiple observations of the same
persisted session.
