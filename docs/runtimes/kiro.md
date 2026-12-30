# Kiro CLI

**Community runtime**, maintained by [@wChenonly](https://github.com/wChenonly).

Kiro CLI runs as an ACP v3 process over stdio. The community adapter launches
`kiro-cli acp --agent-engine v3 --workspace-trust untrusted` using the CLI's own
login. Install Kiro and run `kiro-cli login` first. Set `OAR_KIRO_BIN` to select
a specific executable. The probe checks the version and ACP help.

```sh
oar installation kiro
oar account status kiro
oar models kiro
oar account usage kiro --json
oar run kiro "Describe the project without changing files"
oar run kiro "Summarize the previous answer" --resume <session-id>
```

OAR CLI includes Kiro. Library users import the community constructor explicitly.

```ts
import { promptAndWait } from "@botiverse/oar";
import { createKiroRuntime, kiroCreditsOf } from "@botiverse/oar/community";

const kiro = createKiroRuntime();
const installation = await kiro.installation();
if (installation.kind !== "available") throw new Error("Kiro CLI unavailable");
const usage = await kiro.accountUsage(installation);
if (usage.kind === "available") console.log(usage.planCredits);

const session = await kiro.session(installation, { cwd: process.cwd() });
try {
  session.rawEvents(record => {
    if (record.sessionId !== session.id) return;
    const usage = kiroCreditsOf(record);
    if (usage) console.log(usage.scope, usage.credits);
  });
  console.log(await promptAndWait(session, "Describe the project"));
} finally {
  await session.dispose();
}
```

## Host approvals

Every new or loaded session must confirm `autopilot=off` after model selection.
The default, including `oar run`, declines permission requests. With
`approvals: "host"`, subscribe to `session.rawEvents` before prompting, handle
each incoming request and call `session.answerApproval` with its request id.
For example, a host supplying its own `review` UI can use the following handler.

```ts
session.rawEvents(record => {
  if (record.kind !== "request" || record.direction !== "toApp" ||
      record.body.kind !== "native" || record.body.type !== "session/request_permission") return;
  void review(record.body.native)
    .catch(() => false)
    .then(allow => session.answerApproval?.(record.id, { kind: allow ? "allow_once" : "reject" }));
});
```

**Kiro can write before asking for review.** On 3.14.0, the file was visible
during the pending `Review changes` prompt. Kiro retained the file on acceptance
and rolled it back on rejection. Inspect the whole set of changes, including
`_meta.kiro.files`, before answering. Untrusted workspace mode limits loading
project configuration. It provides no filesystem sandbox. Use an isolated
working copy when transient writes matter.

## Models, sessions and usage

- The model catalog comes from a temporary `session/new`. The adapter deletes
  this empty session on builds advertising deletion. It reads each model's
  own effort levels and confirms requested model and effort values at open.
- Resume checks the saved working directory through `session/list` before
  `session/load`. The CLI can replay prior messages while reopening.
- `accountUsage` calls `_kiro/account/getUsage` without opening a conversation.
  `planCredits` exposes used, limit, remaining and the optional reset date.
  Remaining covers only the base plan. Add-ons, bonus credits and overages
  are separate. An account query may lag the latest turn.
- `kiroCreditsOf` reads Kiro's `session_info_update` metadata. Turn and session
  values are independent snapshots. A rejected change can still incur charges.
  Human-readable `oar run` displays these values. JSON and voyage logs preserve
  the native records. No credit value is converted to tokens.
- Install, update, login and logout remain native CLI operations. This adapter
  has no live steering, host MCP injection, system prompt override or fork.
  See [declared refusals](../../packages/oar/src/community/kiro/options.ts)
  and [live observations](../../experiments/kiro-acp.md).
