import type { kiroAccountUsage } from "./queries.js";
import type { Runtime } from "../../contracts/runtime.js";
import { onFirstCall } from "../../shared/lazy.js";
import { defineRedactedRuntime } from "../../shared/runtime.js";
import { kiroRefusedOptions } from "./options.js";
import { authStatus, installation } from "./installation.js";

export type KiroRuntime = { readonly accountUsage: typeof kiroAccountUsage } & Runtime
  & Required<Pick<Runtime, "installation" | "authStatus" | "listModels" | "refusedSessionOptions">>;

export function createKiroRuntime(): KiroRuntime {
  return defineRedactedRuntime({
    id: "kiro",
    brand: { name: "Kiro CLI", icon: null },
    credentials: { scope: "single_account", management: "native" },
    sessionCapabilities: () => ({ steer: false, stopTask: false, taskEventTypes: [], mcpTransports: [] }),
    manualCompaction: { kind: "unsupported", reason: "Kiro compaction completion is unverified" },
    installation,
    authStatus,
    refusedSessionOptions: kiroRefusedOptions,
    session: onFirstCall(async () => {
      const { kiroSession } = await import("./session.js");
      return kiroSession;
    }),
    listModels: onFirstCall(async () => {
      const { kiroListModels } = await import("./queries.js");
      return kiroListModels;
    }),
    accountUsage: onFirstCall(async () => {
      const { kiroAccountUsage } = await import("./queries.js");
      return kiroAccountUsage;
    }),
  }, { execution: "process" });
}
