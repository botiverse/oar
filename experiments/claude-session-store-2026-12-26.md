# Claude local session store, Claude Code 2.1.354 and Agent SDK 0.3.358

Observed 2026-12-26 on macOS arm64. Baseline: **Claude Code 2.1.354**
(`claude --version`) with an isolated `CLAUDE_CONFIG_DIR`, a local
`claude-aimock` provider and no account; `@anthropic-ai/claude-agent-sdk`
**0.3.358** for the reader comparison (`0.3.296` exported the same four
functions and was inspected statically). Versions are evidence baselines, not
a support range.

## Question

After the Codex and OpenCode driver-native readers landed, #631 still needs
Claude session listing and reading. Claude Code has no persisted-session
subcommand in `claude --help`; `claude agents --json` reports active
interactive or background processes, not the stored conversations a resume
picker needs ([survey](native-read-survey.md)). The only maintained listing
and read implementation found is in the Agent SDK.

This probe asks whether the Agent SDK's session functions are a native
runtime endpoint or a local transcript reader, and what a real isolated
Claude session writes to the configuration home.

## Method

1. Opened an OAR Claude session in a fresh project directory with a fresh
   `CLAUDE_CONFIG_DIR`, `SessionOptions.name: "OAR store probe"`, and one
   completed turn with the prompt `hello store probe`; disposed it.
2. Listed the configuration home and inspected the JSONL line types, field
   names and file sizes, without printing conversation text or credentials.
3. Set `process.env.CLAUDE_CONFIG_DIR` to that isolated home and called the
   Agent SDK's `listSessions`, `getSessionInfo`, `getSessionMessages`, and
   `listSubagents` against the same directory:
   - `listSessions({ dir: <project> })`
   - `listSessions()` across all projects
   - `listSessions({ dir: <project>, includeProgrammatic: false })`
   - `getSessionInfo(id, { dir: <project> })`
   - `getSessionMessages(id, { dir: <project> })` and with
     `includeSystemMessages: true`
   - `listSubagents(id, { dir: <project> })`
4. Ran the same SDK calls against a synthetic store with one malformed JSONL
   file, one minimal user-message JSONL file, and a missing id.

## Observations

### What Claude wrote

The single-turn session wrote one transcript:

- `<config>/projects/<encoded-cwd>/<sessionId>.jsonl`
- The observed encoding replaced each non-alphanumeric character of the
  absolute cwd with `-`; the existing [fork probe](session-fork.ts) uses the
  same observed mapping. The SDK also has worktree and Windows path rules
  beyond this single case.
- The file was **30 lines and 161,713 bytes** for one short turn. Most of the
  size came from `api-request*` records, not the two displayed messages. A
  reader that scans whole transcripts needs a deadline and should not treat
  file size as conversation size.
- Top-level line types observed, in first-occurrence order:
  `custom-title`, `agent-name`, `api-request-route`, `queue-operation`,
  `user`, `attachment`, `atis-latch`, `api-request-shape`,
  `api-request-blob`, `api-request`, `assistant`, `last-prompt`,
  `cost-state`.
- The `user` row carried `entrypoint: "sdk-cli"`, `promptSource: "sdk"`,
  `isSidechain: false`, `cwd`, `gitBranch`, `sessionId`, `uuid`,
  `parentUuid`, `timestamp`, `version` and turn-attribution fields. The
  `assistant` row carried the model message plus `effort`, `perTurnEffort`,
  `requestRef`, `requestedModel`, `apiBlockIndex`, `madeBy` and related
  fields.
- `custom-title` held `OAR store probe`; `agent-name` held the same name;
  `last-prompt` held the last user prompt reference; `cost-state` held the
  token/cost totals. None has a public stream-json frame for the session
  transcript as a whole.

### What the Agent SDK returned

For the OAR-created session, `listSessions({ dir })` and `listSessions()`
returned the same one entry. Fields with the probe's run-specific values
abbreviated:

```json
[{
  "sessionId": "<uuid>",
  "summary": "OAR store probe",
  "lastModified": 1798290670120,
  "fileSize": 161713,
  "customTitle": "OAR store probe",
  "firstPrompt": "hello store probe",
  "gitBranch": "<current branch>",
  "cwd": "<probe project>",
  "createdAt": 1798290670048
}]
```

`listSessions({ dir, includeProgrammatic: false })` returned `[]`. The
observed transcript's `entrypoint` was `sdk-cli`, so OAR's own print-mode
sessions count as programmatic in the SDK's default-true classification.

`getSessionInfo(id, { dir })` returned the same object.
`getSessionMessages(id, { dir })` returned two entries, both with
`type`, `uuid`, `session_id`, `message`, `parent_tool_use_id: null`,
`parent_agent_id: null` and an observed `timestamp`; the user entry came
first and the assistant entry second. `includeSystemMessages: true` returned
the same two entries for this simple turn. `listSubagents(id, { dir })`
returned `[]`.

The SDK types show additional optional fields (`tag`, `archived`) and
subagent readers (`getSubagentMessages`), plus mutation functions
(`renameSession`, `tagSession`, `archiveSession`, `unarchiveSession`,
`deleteSession`, `forkSession`). The probe did not exercise those branches.

On the synthetic store, `listSessions` skipped the malformed JSONL file and
returned the valid minimal session. `getSessionMessages` returned `[]` for a
malformed file and for a missing id, and `getSessionInfo` returned
`undefined` for both. Calling `listSessions({ dir: <wrong project> })`
returned `[]` even while `listSessions()` still returned the session, so the
`dir` filter is a project-directory selector, not a fuzzy filter.

### Why the SDK is not a stream-json endpoint

Static inspection of the SDK package shows that its session functions read
the local filesystem: project-directory enumeration (including git
worktrees), `projects/<project>/<sessionId>.jsonl`, `archived.json`, and
subagent sidecars such as `<sessionId>/subagents/agent-<agentId>.jsonl` with
`.meta.json` files. Message reading builds the conversation chain from
`parentUuid` links and filters sidechain entries. The functions do not launch
Claude, call a control request, or send a model request.

The reader options (`ListSessionsOptions`, `GetSessionInfoOptions`,
`GetSessionMessagesOptions`, `ListSubagentsOptions`) have no `env` field.
Their implementation resolves the configuration home from the process
environment (`CLAUDE_CONFIG_DIR` at call time), not from a per-call option.
The probe therefore had to set `process.env.CLAUDE_CONFIG_DIR` before calling
the SDK. An OAR query that accepts `SessionOptions.env` cannot pass that
environment to the SDK without changing process-global state.

## Consequences for OAR

- A Claude listing/reading driver cannot call a CLI subcommand or a
  stream-json control method. It must read the local transcript store, or
  delegate to the Agent SDK with its process-environment constraint.
- OAR already drives `claude -p` directly and does not depend on the SDK.
  The design in
  [decisions.md](../docs/design/decisions.md#claude-driver-native-session-store-and-native-control-2026-12-26)
  chooses a narrow, read-only local reader on
  `@botiverse/oar/runtimes/claude`, with OAR's per-call `env`, deadline and
  credential redaction. The reader is experimental because the store is
  private and may change between Claude releases.
- The first implementation needs real-claude regressions for the observed
  project-directory mapping, programmatic filtering, metadata fields,
  parent-chain reading, malformed or missing transcripts, and worktree or
  Windows path behavior before those branches are claimed.
- Listing and reading stored history must not fabricate live `Session`
  records or events. The common `Session` contract still has no history
  readback. Live native access is a separate stream-json control escape
  hatch described in the same decision.

## Open evidence gaps

- Subagent transcript and sidecar behavior on a turn that actually spawns
  children.
- Archived, tagged, renamed and forked sessions, including which actions
  create separate files (`archived.json`, title/tag sidecars).
- Git worktree discovery and Windows path normalization in the SDK's project
  mapping.
- Classification of interactive and other entrypoints under
  `includeProgrammatic`, beyond the observed `sdk-cli` OAR session.
- Large-store scan timing and memory behavior; the probe had one 161 KB
  transcript.
