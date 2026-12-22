import { MAX_TIMER_MS } from "../timer.js";

/** A private child whose kill method stops its process tree and whose exit joins cleanup. */
interface QueryProcess {
  kill(): void;
  readonly exited: Promise<unknown>;
}

export type OwnQueryProcess = <P extends QueryProcess>(process: P) => P;

/**
 * `child` for `own()`, with a stop that first waits for `settle`: for a runtime
 * that must finish a write of its own before it may be stopped. `settle` bounds
 * itself. The caller's deadline still answers on time; the wait then continues
 * behind it. A host that exits meanwhile ends the child at once, as ever.
 */
export function stopAfter(child: QueryProcess, settle: () => Promise<void>): QueryProcess {
  let requested = false;
  const stop = async (): Promise<void> => {
    try { await Promise.race([settle(), child.exited]); }
    finally { child.kill(); }
  };
  return {
    exited: child.exited,
    kill() {
      if (requested) { return; }
      requested = true;
      // oxlint-disable-next-line promise/prefer-await-to-then -- kill() is synchronous; a failed wait still stops the child.
      void stop().catch(() => {});
    },
  };
}

export function assertQueryTimeout(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new RangeError("timeoutMs must be positive and fit a timer");
  }
}

/**
 * Bound a read from startup through cleanup. Register freshly launched children
 * with own(), even when startup resumes after the deadline. On timeout the
 * caller gets its answer immediately while the process trees finish stopping.
 * An operation promising joined cleanup to its caller, such as logout, owns
 * its process separately.
 *
 * `cleanup: "background"` lets a demonstrated pure reader return a successful
 * answer as soon as the stop has started. Each tree stays owned by its process
 * (host exit still ends it), the deadline and abort listener stay armed until
 * the trees have stopped, and a late failure cannot change the answer. Errors
 * and timeouts still join. Only for a read whose caller can rely on nothing
 * being released on return: never with a caller's explicit cwd or temporary
 * home, a write, a restoration, or a lock the caller may take next.
 */
export async function withQueryDeadline<T>(
  name: string,
  timeoutMs: number,
  query: (signal: AbortSignal, own: OwnQueryProcess) => Promise<T>,
  timeoutResult?: T,
  signal?: AbortSignal,
  cleanup: "joined" | "background" = "joined",
): Promise<T> {
  assertQueryTimeout(timeoutMs);
  const controller = new AbortController();
  const deadline = Promise.withResolvers<T>();
  const children = new Set<QueryProcess>();
  let closed = false;
  let settledRead: Promise<T> | undefined = undefined;
  const own: OwnQueryProcess = child => {
    if (closed || controller.signal.aborted) { child.kill(); }
    else { children.add(child); }
    return child;
  };
  const stop = (): void => {
    const error = new DOMException(`${name} timed out`, "TimeoutError");
    if (settledRead !== undefined) { deadline.resolve(settledRead); }
    else if (timeoutResult === undefined) { deadline.reject(error); }
    else { deadline.resolve(timeoutResult); }
    controller.abort(error);
  };
  const timer = setTimeout(stop, timeoutMs);
  const release = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", stop); };
  // Settles once every tree has stopped or failed to; a failure is the tree's own to report.
  const releaseAfter = async (stopping: Promise<unknown>): Promise<void> => {
    try { await stopping; } finally { release(); }
  };
  // Set inside work(); a holder keeps the type checker from narrowing it to its initial value.
  const background: { stopping?: Promise<unknown> } = {};
  const work = async (): Promise<T> => {
    let answered = false;
    try {
      if (signal?.aborted === true) { stop(); return await deadline.promise; }
      signal?.addEventListener("abort", stop, { once: true });
      const reading = query(controller.signal, own);
      try {
        const answer = await Promise.race([reading, deadline.promise]);
        answered = !controller.signal.aborted;
        return answer;
      } finally {
        // A slow shutdown cannot erase an answer the runtime already gave.
        if (!controller.signal.aborted) { settledRead = reading; }
      }
    } finally {
      closed = true;
      const exits: Promise<unknown>[] = [];
      for (const child of children) {
        child.kill();
        exits.push(child.exited);
      }
      // allSettled: one tree failing early must not release the deadline while another still stops.
      if (answered && cleanup === "background") { background.stopping = Promise.allSettled(exits); }
      else { await Promise.all(exits); }
    }
  };
  try { return await Promise.race([work(), deadline.promise]); }
  finally {
    // Every stop has started; a background one keeps the deadline armed until it ends.
    if (background.stopping === undefined) { release(); }
    else { void releaseAfter(background.stopping); }
  }
}
