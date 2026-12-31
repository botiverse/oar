# Liveness

"Whether an agent is alive or dead, and why" is a common problem for
multi-agent applications, and it belongs on the
[foundation list](foundations.md): naive integrations collapse "alive or
dead" into one boolean when it is really three different questions.

## Three questions, not one

1. **Is the process alive?** OS-level, cheap to answer, and the least
   meaningful: a live process can be wedged. claude's silent retry on 401
   is the canonical case: the process looks perfectly alive while making no
   progress forever, and the "why" is invisible unless the integration
   surfaces it.
2. **Is the session progressing?** A fact-stream question: are events
   flowing, are tool calls settling. Answerable only if status is a fold
   over the record stream (facts plus the accepted controls that settle
   them; flat events alone cannot tell whether an exit followed an accepted
   stop), which is why fact/control separation matters here too.
3. **If dead or stuck, why?** The one applications get wrong, because the
   natural implementation is *inference from silence*: no events for N
   seconds → "probably dead". But silence is ambiguous between thinking,
   waiting for input, a stuck retry loop, and actual death. Timeout guessing
   is where multi-agent applications rot, and sub-agents multiply it,
   because now you need to know *which* agent in the tree died, which is
   unanswerable without attribution.

## Death is a recorded fact, not an inference

The design answer is to make death observable in the record stream itself:

- **Dispose is a request record.** Asking a session to end is itself an
  event.
- **Process exit produces a response record.** Death shows up in the stream,
  not only in the OS.
- **A release is recorded the same way.** In shared placement a session can
  end while its process keeps running for its peers. OAR then records a release for that session, which
  settles waiting folds as an exit does, without inventing a native outcome
  ([shared runtime processes](system.md#shared-runtime-processes),
  [record contract](../spec/record-stream.md#placement-and-release)). It is
  distinct from pi-durable's dispose, which stops watching a run and records
  no exit.
- **Death settles what was waiting, without inventing outcomes.** When a
  process dies mid tool call, the `exited` record is what lets every fold
  stop waiting: the turn is sealed and the tool call stays without an
  outcome, because none was observed
  ([hard problem 8](hard-problems.md#the-session-and-event-model)). What
  each runtime tells its model about that call after a resume is measured in
  [crash and resume](../runtimes/crash-resume.md).
- **Replay is final under the default unbounded retention.** Combined with the
  cursor, an observer who reconnects and replays the retained stream reaches
  the same alive/dead/why conclusion as one who watched live. With
  `retainedRecords`, eviction can drop the accepted stop evidence before the
  terminal response: `Session.status()` stays exact because the kernel folds
  incrementally, while an external fold over the retained tail alone may lose
  the last turn outcome. Hosts that need replay-exact liveness beyond the
  window keep the records or a checkpoint
  ([bounding retained records](../spec/record-stream.md#bounding-retained-records)).
  (grok's leader mode stumbled toward this property; oar makes it a
  guarantee.)
- **Per-agent, not per-process.** Agent attribution in the stream makes the
  liveness answer addressable per agent in the tree, not just per OS
  process.

## The honest limit

oar cannot force a runtime to explain a hang. When the runtime is silent, we
report what is observable: how long the running turn has been silent and
the kind of the last folded record (`observeStalls` reports `lastRecordKind`,
for example `frame:tool_call_started`; a host that needs the record itself
keeps the records), and the recorded exit or release when there is one. The
rest is unknown, and OAR does not synthesize a heartbeat. A fake "healthy" is
worse than an honest "silent for N minutes; the last folded record was a tool
result".

## Liveness in the agent loop

At each checkpoint the host should have the last observed sequence, last native
event, active control, elapsed wait, and applicable deadline. Those facts let
policy choose to continue, inspect a runtime request, cancel, or hand off.
The policy belongs to the host; OAR records facts and runtime outcomes.

This keeps resource economics and liveness aligned: a deadline bounds what the
host will spend without turning silence into a fabricated death event. A
handoff carries the cursor and last observation so a new worker continues the
same decision from evidence.
