import { startPiAimock } from "../../sea-trial/harness/aimock.js";
import type { Placement } from "./windows-job.js";

export async function withProvider<T>(placement: Placement, run: (agentDir?: string) => Promise<T>): Promise<T> {
  if (placement === "acp" || placement === "cmd") { return run(); }
  let first = true;
  const mock = await startPiAimock(provider => {
    provider.onMessage(/[\s\S]*/u, () => {
      if (!first) { return { content: "done" }; }
      first = false;
      // Keep the shell in the chain and use the same Node as the observer.
      const command = '"$OAR_PROBE_NODE" ./tool.mjs; :';
      return { toolCalls: [{ name: "bash", arguments: JSON.stringify({ command }) }] };
    });
  });
  try { return await run(process.env.OAR_PI_AGENT_DIR); }
  finally { await mock.stop(); }
}
