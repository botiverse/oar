# Runtime knowledge

The subject is each runtime's **programming interface for calling an agent**:
which operation to call, with what input and identity, what its result means,
and what the caller can observe or control afterward. Native concepts explain
those contracts; internals matter where they explain API behavior.

These pages connect **native concepts and calling surfaces → high-level OAR
mapping → per-feature details and evidence**. They serve abstraction design as
well as adapter maintenance, so a runtime can be useful design input even when
it is not an OAR backend or prospective consumer.

## Pages

Daily maintenance: [version inventory and dated probe results](../../experiments/runtime-version-checks/).
Run `pnpm tsx experiments/runtime-versions.ts` to compare stable releases
with the installed CLIs, the bundled Pi SDK and the host-supplied Cursor and
Pi Durable SDKs before selecting live probes.

| Runtime | Native entry used by OAR | Read for |
|---|---|---|
| [Antigravity](antigravity.md) | `agy acp`, native CLI 1.5.0+ | Same-loop steer, grouped models/effort, appended instructions; tool denials, extra directories and MCP credentials refused |
| [Bottega](bottega.md) | `bottega serve`, JSON lines over stdio | Input origin as a line or an inbox event, an event turning its app on, wakes governed by the host, effort per model, running in a container |
| [Bub](bub.md) | **Community runtime** (`@botiverse/oar/community`); `bub acp`, the bub-acp-server plugin's ACP server | Session index versus tape, resume confirmed against the index, close versus detach, provider errors in `data.details` |
| [Claude Code](claude.md) | CLI print mode, bidirectional `stream-json` | Persistent conversations, user turns versus model steps, input delivery, native children, usage |
| [Codex](codex.md) | App-server v2 over stdio | Thread/turn/item identity, bidirectional requests, native queue, collaboration threads |
| [CodeBuddy Code](codebuddy.md) | Native CLI ACP sessions; private stream-json account controls | Consecutive turns, model/effort readback, native context 0/0 and token-ledger limits |
| [Cybion](cybion.md) | **Community runtime** (`@botiverse/oar/community`); Agent API over HTTP (`/v1/threads`) | Thread as session, polled history as the event stream, one turn at a time, mid-turn input as a native steer, cancel through the deployment's own route |
| [Cursor](cursor.md) | Embedded `@cursor/sdk` (local agent) | Agent versus run, steer acknowledgement, subagent updates inside the task call, per-family effort parameters, the SDK's own credential |
| [DeepSeek Harness](dsh.md) | `dsh --profile acp` with a private plugin over injected native services, no ACP | Durable log versus transient stream, native inbox, version floor and method inventory, child catalog edges, resume by saved directory |
| [Dim](dim.md) | **Community runtime** (`@botiverse/oar/community`); `dima acp`, ACP over the per-home App Server | Shared App Server started outside the session, close versus detach, catalog-only model option, native resume-cwd refusal |
| [Devin](devin.md) | `devin acp`, native CLI (`3000.12.57` probed) | `bypass` mode selection, synchronous `session/set_config_option` model/effort, `session/list` resume-cwd guard, `WINDSURF_API_KEY` status boundary, `distribution` update markers |
| [Factory Droid](factory.md) | `droid exec` stream-jsonrpc; sign-in on droid's own ACP entry | Native steering drained into the running turn, interrupt drops by RPC id, model/effort readback against silent fallback, custom models for login-free tests |
| [fx](fx.md) | **Community runtime** (`@botiverse/oar/community`); `fx acp`, fx's ACP server | Full access for the process only, steering by prompt flag, a `refusal` stop that is fx's failed turn, append-only instructions kept on resume |
| [Grok](grok.md) | `grok agent stdio`, ACP plus vendor extensions | Shared-placement refusal, independent child sessions, client execution, context versus billing |
| [Kimi](kimi.md) | `kimi web --json` (KAP) on `>= 2.7.2-botiverse.1` / `>= 2.7.3` candidates with `kimi acp` fallback | Session/agent/turn distinctions, native KAP versus ACP visibility, completion and compaction |
| [MiniMax Code](minimax-code.md) | **Community runtime** (`@botiverse/oar/community`); `mcode acp`, the CLI's ACP server | Profile data directories, resume confirmed against `session/list`, close versus detach, refusals not yet verified live |
| [Mister Morph](morph.md) | **Community runtime** (`@botiverse/oar/community`); Console Runtime API over loopback HTTP + WebSocket | Topic as session, snapshot stream versus authoritative task query, steer by submission, attached versus started Console |
| [Kiro CLI](kiro.md) | **Community runtime** (`@botiverse/oar/community`), ACP v3 over stdio | Supervised change review, session resume, model selection and plan, session and turn credits |
| [Mistral Vibe](vibe.md) | **Community runtime** (`@botiverse/oar/community`); `vibe-acp`, ACP over stdio | `VIBE_HOME` as the state directory itself, each model's own thinking levels against an agent that echoes any value, resume confirmed against `session/list`, provider failures as `-32000`/`-31001`/`-32603`, local credential presence |
| [Muse Code](muse.md) | `muse serve`, native Muse Session Protocol (MSP) JSON-RPC 2.0 over stdio | UUIDv7 idempotent commands, native queue/withdraw/steer/fork, `sessionMcp` capability negotiation, read-only Contributor mode disclosure |
| [oi](oi.md) | **Community runtime** (`@botiverse/oar/community`); `oi rpc`, oi's ACP agent | Yolo for the process only, ephemeral sessions by `--no-save`, effort refused because oi fits it silently, MCP tools loaded through oi's `tool_search` |
| [Oh My Pi (omp)](omp.md) | **Community runtime** (`@botiverse/oar/community`); `omp --mode rpc`, omp's own JSONL protocol | `prompt_result` as the turn's end, steer only during a turn, thinking levels fitted silently and read back from `get_state`, resume only in the saved directory, protocol v2 chunked frame reassembly |
| [OpenCode](opencode.md) | `opencode acp`, ACP | Installed v1/v2 line selection, native steering differences, child attribution, model queries and prompt-option limits |
| [Pi](pi.md) | Embedded `@earendil-works/pi-coding-agent` SDK, or its optional native RPC process | Agent run versus internal turns, history tree, session replacement, extension-dependent capabilities |
| [Pi Durable](pi-durable.md) | Host-owned `@earendil-works/pi-durable` Harness and `observeConversation` | Durable submissions, adopted runs, ordered view revisions, controller-only disposal and browser use |
| [Qoder](qoder.md) | `qodercli --sdk` daemon protocol from 1.1.81 (bidirectional `stream-json` worker on 1.1.78 to 1.1.80) | Private login/status, native input cancellation, next-priority steering, per-query token visibility and current-open totals |
| [Qwen Code](qwen.md) | CLI SDK channel, bidirectional `stream-json` | Native initialization, held input queue, restored usage boundary and cold extension-store lock |
| [Maka](maka.md) | **Reference only; no OAR adapter** | Runtime Host client calls, continuation query/start, recovery identities and caller obligations |
| [OpenAI Agents API](agents-api.md) | **Reference only; no OAR adapter** | Managed Codex harness over HTTP: session/turn/item model, input events as control, no-replay stream, environment as a separate object, subagent attribution fields |

Cross-runtime investigations:

- [Steer, queue and cancellation](input-cancellation.md) (local probes without model turns, 2026-09-16): native withdrawal surfaces, adapter-held queues, abort semantics.
- [Resume in another directory](resume-cwd.md) (live, 2026-10-03; antigravity 2026-11-05, devin 2026-11-13): which runtimes keep a conversation when it moves to another working directory, which refuse, and the typed `ResumeCwdError`.
- [Steer delivery](steer-delivery.md) (scripted-provider probes, 2026-09-16): what each runtime echoes for a steer and how the echo correlates with the input.
- [Native runtime inventories](inventory.md) (skills, commands, MCP servers and tools): what each runtime's own discovery calls return.
- [Live model and effort changes](live-configure.md) (local probes, 2026-09-29): native setters that change a running session without a restart, and the adapter queues they meet.
- [Runtime updaters](update.md) (sandbox probes, 2026-10-01): how each runtime updates itself and how its updater can claim success without upgrading.
- [Runtime installers](install.md) (sandbox runs, 2026-10-09): what each vendor installer put where, whether the runtime's own updater recognizes the copy, and an install that exits 0 having installed nothing.
- [Crash and resume](crash-resume.md) (live probes, 2026-10-02): what claude, codex and pi keep when the process tree dies mid tool call, and what they do by themselves on reopen.

Live-probe investigations of runtimes without an adapter live under
[`investigations/`](investigations/README.md): currently
[goose](investigations/goose.md).
They are reference only and follow the same evidence conventions.

Each page records its own native source, documentation and observed binary
versions (first review 2026-09-08, OAR `9b102d0`). Those versions are evidence
baselines, not a declared support range.

## Read the mappings precisely

These are documentation labels, not a capability API:

| Status | Meaning |
|---|---|
| Mapped / supported | The current adapter implements the stated operation. Read its limits and verification evidence; the label is not a universal compatibility claim. |
| Partial / projected | OAR carries some of the native behavior or information. The page names what is transformed, omitted, or constrained. |
| Not exposed / unexposed | The native feature exists, but there is no corresponding public OAR operation or record. Native configuration may still affect execution. |
| Unavailable on selected transport | The underlying runtime has information or control that the interface selected by OAR does not expose. Separate this from information OAR itself drops. |
| Unverified | The stated semantic guarantee has not been established by the cited evidence. An implemented method can still have an unverified interpretation. |
| Reference only | Design input from a runtime without a current OAR integration. Comparisons do not imply an implementation plan. |

Keep three layers distinct in every capability row: what the native runtime
can do, what its selected interface reveals, and what OAR actually carries.
Native session persistence does not imply OAR history replay; a
`contextUsage()` method does not prove that cumulative token counts measure
current context occupancy.

## Evidence discipline

- **Native source or official documentation** establishes the native model
  and advertised protocol. Pin source revisions where possible; date rolling
  documentation and identify the relevant interface.
- **OAR implementation** establishes today's mapping. Follow executable paths
  rather than trusting an old comment or inferring support from a type alone.
- **Recorded observation** establishes what happened on the named version,
  configuration, and probe. Link the experiment or fixture and preserve its
  limits; do not silently generalize to a later binary.
- **Tests** establish particular assertions at a particular seam. Distinguish
  fake process/SDK fixtures, real runtime with a scripted model, and real
  authenticated calls. A test file or CI configuration is not a fresh pass.
- **Open questions and design implications** remain visibly separate from
  facts. Do not turn an attractive inference into a native guarantee.

## Questions each page should answer

1. What does the runtime own? Which objects have distinct identity, lifetime,
   persistence, and authority: process, session, thread, turn, run, item,
   request, tool call, child agent?
2. How does a program connect and call the agent: SDK, process protocol, or
   RPC? What are the concrete operations, inputs, results, errors, and
   asynchronous events? Which are public entry points versus internal APIs?
3. Which native interfaces expose those concepts, and which one does OAR use?
   What capabilities depend on version, configuration, extensions, or trust?
4. How does each native capability map into today's public contract? Include
   control, observation, interaction, history, tools, configuration, usage,
   and resource release; name missing capabilities explicitly.
5. Which distinctions must an abstraction preserve? What does an
   acknowledgement prove? Who owns retries or execution? What can be
   reconstructed from records, and what remains unknown?
6. What evidence validates those claims, and which focused probe would settle
   the most consequential remaining uncertainty?

For **resume**, always distinguish: which token is persisted and where it is
valid; whether the call loads history, attaches to running work, starts a
continuation, or replays events; whether new prompt submission is separate;
what configuration is restored or overridden; and what happens on missing
identity, concurrent controllers, or an ambiguous response. Do not infer one
guarantee from another because the method is named `resume`.

Page structure:

1. **Native concepts and calling interfaces.** The runtime's own objects and
   lifetimes, then the available SDK/CLI/protocol entry points.
2. **High-level mapping to OAR.** How native objects, identities, control,
   and observation correspond to OAR, small enough to orient the reader
   before individual operations.
3. **Capability details.** Separate subsections for creation/resume,
   prompt/steer/queue, cancellation/release, events/history/children,
   models/context, tools/permissions, and other relevant features. Each
   connects the native API, OAR mapping, limits, and evidence.
4. **Evidence and verification.** Source/observed versions, existing tests,
   and unresolved questions. A short review baseline may appear at the top;
   it should not displace the conceptual introduction.

Keep broader runtime design brief and tied to caller-visible behavior. Do not
force every runtime into an identical internal taxonomy or reproduce its
entire manual. Reference-only pages use the same outline and mark the OAR
comparison explicitly as unimplemented.

## Where this fits and how to maintain it

[`../design/`](../design/README.md) records OAR's design reasoning;
[`../spec/`](../spec/README.md) is the record-stream contract the adapters
implement. These runtime pages record native facts and **current
implementation** (which native frames become which records and events, which
controls are which requests, what each adapter declares in `capabilities`)
and may expose reasons to revisit either. A contract guarantee is not
evidence that a particular adapter honors it live; the evidence sections say
what was verified. [`experiments/`](../../experiments/README.md) keeps
reproducible live probes; [`sea-trial/`](../../sea-trial/README.md) explains
ongoing behavior validation; the [source index](../../packages/oar/src/README.md)
identifies implementation ownership.

When an adapter change, dependency upgrade, or probe changes a mapping, update
its page in the same commit. Preserve uncertainty until new evidence resolves
it; replace stale conclusions rather than building a chronological diary.
Adding a runtime page updates this index and the root knowledge index.
Follow the [development workflow](../development.md) for implementation and
validation; these pages inform that work and do not replace its tests.
