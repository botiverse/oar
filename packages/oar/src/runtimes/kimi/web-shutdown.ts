import { type LineProcess } from "../../shared/executable/index.js";
import { killGraceMs } from "../../shared/executable/process-signals.js";
import { kimiWebRequest, type WebEndpoint } from "./web-query.js";

/*
 * After /shutdown kimi finishes a credential refresh in flight, then exits by
 * itself (2.10.2: 1.4, 2.9 and 5.9 s for refreshes answered after 1.5, 3 and
 * 6 s). Stopping it sooner can lose the login (refresh-settle.ts), so it gets
 * the ordinary kill grace period. With no refresh it exits at once.
 */

/** Use a fresh cleanup signal: a cancelled query must still request native shutdown. */
export async function stopKimiWeb(child: LineProcess, web: WebEndpoint): Promise<void> {
  if (child.stopping()) { await child.exited; return; }
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new Error("Kimi native shutdown timed out"));
    controller.abort();
  }, killGraceMs());
  let graceful = false;
  const shutdown = async (): Promise<void> => {
    await child.prepareShutdown();
    controller.signal.throwIfAborted();
    child.markNativeStop();
    await kimiWebRequest(web, controller.signal, "/shutdown", "POST");
    await child.exited;
  };
  try { await Promise.race([shutdown(), deadline.promise]); graceful = true; }
  catch { /* A failed native request retains the existing bounded process cleanup. */ }
  finally {
    clearTimeout(timer); controller.abort();
    if (!graceful && !child.stopping()) { child.kill(); }
    await child.exited;
  }
}
