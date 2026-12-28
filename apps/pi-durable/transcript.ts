import { initialSessionView, reduceSessionView, type RawEvent, type Session, type SessionView, type Unsubscribe } from "../../packages/oar/src/browser.js";

/** Keep paint scheduling in the host. A background tab may suspend animation
 * frames, so also bound the buffer and flush immediately on control records. */
export function observeTranscript(
  session: Pick<Session, "id" | "rawEvents">,
  render: (view: SessionView) => void,
  schedule: (paint: () => void) => Unsubscribe,
): Unsubscribe {
  let view = initialSessionView(session.id);
  const pending: RawEvent[] = [];
  let cancel: Unsubscribe | undefined = undefined;

  function reset(): void {
    cancel?.();
    cancel = undefined;
    pending.length = 0;
  }

  function flush(): void {
    if (pending.length === 0) { return; }
    try { view = reduceSessionView(view, pending, session.id); }
    finally { reset(); }
    render(view);
  }

  function receive(record: RawEvent): void {
    pending.push(record);
    const streaming = record.kind === "frame" && record.body.events.length > 0
      && record.body.events.every(event => event.kind === "text_delta" || event.kind === "reasoning");
    if (!streaming || pending.length >= 32) { flush(); }
    else { cancel ??= schedule(flush); }
  }

  try {
    const stop = session.rawEvents(receive, { sessionId: session.id, afterSeq: -1 });
    return () => { stop(); reset(); };
  } catch (error) {
    reset();
    throw error;
  }
}
