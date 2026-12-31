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
if (usage.kind === "available") console.log(usage.windows);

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

Omitting `approvals` keeps execution unattended, including in `oar run kiro`.
Tools can execute commands and change files without a reviewer. The adapter
leaves Kiro's Autopilot setting alone and uses OAR's unattended ACP handler.

Explicit `approvals: "host"` or `approvals: "decline"` requires confirmation
of `autopilot=off` after model selection on every new or loaded session.
`"decline"` rejects permission requests automatically. For `"host"`, subscribe
before prompting and answer each request through the host's review UI.

```ts
const session = await kiro.session(installation, { cwd: process.cwd(), approvals: "host" });
session.rawEvents(record => {
  if (record.kind !== "request" || record.direction !== "toApp" ||
      record.body.kind !== "native" || record.body.type !== "session/request_permission") return;
  void review(record.body.native)
    .catch(() => false)
    .then(allow => session.answerApproval?.(record.id, { kind: allow ? "allow_once" : "reject" }));
});
```

Observed on Kiro CLI 3.14.0 with workspace trust set to `untrusted` and
Autopilot off, using separate temporary directories on macOS.

| Tool | While review was pending | Outcome |
| --- | --- | --- |
| Shell command (`execute_bash`) | No `terminal/create` request or marker file yet | Allowing once launched the command and created the marker. Rejection left it absent. |
| File edit (`fs_write`) | **The change was already on disk.** | Acceptance kept it. Rejection rolled it back. In separate pending reviews, both `abort()` and `dispose()` restored the original file. |

Inspect all files in `_meta.kiro.files` before answering a change review.
These observations apply to the tested tools and orderly cancellation paths.
A crash or forced process termination may leave edits behind. Workspace trust
controls configuration loading. Use an isolated working copy if a transient
write could affect another process.

## Models, sessions and usage

- The model catalog comes from a temporary `session/new`. The adapter deletes
  this empty session on builds advertising deletion. It reads each model's
  own effort levels and confirms requested model and effort values at open.
- Resume checks the saved working directory through `session/list` before
  `session/load`. Kiro 3.14.0 allowed resume after acknowledging `session/close`
  on disposal. The CLI can replay prior messages while reopening.
- `accountUsage` calls `_kiro/account/getUsage` without opening a conversation.
  The account-scoped `CREDIT` window reports a used ratio. Its label includes
  the base plan counts and reset date when available. Add-ons, bonus credits and overages
  are separate. An account query may lag the latest turn.
- `kiroCreditsOf` reads Kiro's `session_info_update` metadata. Turn and session
  values are independent snapshots. A rejected change can still incur charges.
  This helper is opt-in. Use `oar run --json` or `--record` for the original
  frames. Ordinary CLI progress stays independent of vendor billing units.
- Install, update, login and logout remain native CLI operations. This adapter
  has no live steering, host MCP injection, system prompt override or fork.
  See [declared refusals](../../packages/oar/src/community/kiro/options.ts)
  and [live observations](../../experiments/kiro-acp.md).
