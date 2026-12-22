# Continuation handoff

`ContinuationHandoff` is the first provider-independent artifact for moving a
session decision between workers. It is a host-owned JSON value. OAR does not
store it, schedule workers, or start an automatic continuation loop.

The artifact records the runtime identity and native session id, the working
directory, the OAR stream id and cursor, the last model and effort reported by
the runtime, the observed session graph, the capabilities used by the host's
decision, and the next action. `streamId` is separate from `cursor` because a
native resume creates a fresh OAR stream whose sequence starts at zero.

```ts
interface ContinuationHandoff {
  version: 1;
  runtimeId: string;
  cwd: string;
  sessionId: string;
  streamId: string;
  cursor: { sessionId: string; afterSeq: number };
  model: string | null;
  effort: string | null;
  graph: SessionGraph;
  capabilities: SessionCapabilities;
  lastObserved: { seq: number; status: "idle" | "running" | "released" | "exited" };
  next: { kind: "resume" } | { kind: "reject"; code: string; reason: string };
}
```

Before attempting `SessionOptions.resume`, a worker can call
`validateContinuationHandoff`. The helper checks the artifact shape and host
facts only. It rejects a different runtime, native session, working directory,
or persisted cursor range. It does not claim that the native session still
exists. The runtime open remains the authority for that fact.

The artifact does not contain a transcript or native resume payload. Native
history is not isomorphic to OAR's event stream, and the host's persisted
records remain the source for replay. Runtime-specific resume behavior is
measured in [crash and resume](../runtimes/crash-resume.md).

This is a first increment for [roadmap section 2](../design/roadmap.md#2-make-continuation-first-class).
It deliberately leaves durable storage, worker leases, retry policy and
remote transport to the host application.
