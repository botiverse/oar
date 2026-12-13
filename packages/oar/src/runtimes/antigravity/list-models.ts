/* oxlint-disable import/max-dependencies -- Model discovery combines native controls, projections and the shared query deadline. */
import { withQueryDeadline, type OwnQueryProcess } from "../../shared/executable/query.js";
import { antigravityEnvironment } from "./environment.js";
/* oxlint-disable typescript/promise-function-async -- Deadline callbacks deliberately return the SDK's native promises. */
import {
  client as createClient,
  methods,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";
import type { ModelEntry, ModelLister } from "../../contracts/list-models.js";
import { startAcpProcess, withAcpDeadline } from "../../shared/acp/process.js";
import { hasAcpCapability } from "../../shared/acp/profile.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";
import { antigravityAcpArgs } from "./session.js";
import { antigravityVersionPreflight } from "./version.js";
import { cleanOpenedConversation } from "./conversation-cleanup.js";
import { projectAntigravityModels, readAntigravityModelMenus } from "./model-menus.js";

export { projectAntigravityModels } from "./model-menus.js";

// oxlint-disable-next-line eslint/max-params -- The listing's process, deadline and opened-session report travel together.
async function readNewSession(command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv, own: OwnQueryProcess,
  opened: (sessionId: string) => void): Promise<ModelEntry[] | undefined> {
  const runtime = own(startAcpProcess(command, antigravityAcpArgs(env), createClient({ name: "oar" }), { cwd, env }));
  const initialize = methods.agent.initialize;
  const initialized = asRecord(await withAcpDeadline(
    runtime,
    initialize,
    timeoutMs,
    (requestOptions) => runtime.connection.agent.request(initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "oar", version: "0.0.0" },
    }, requestOptions),
  ));
  // Native configuration selects authentication; no login flow is started.
  const newSession = methods.agent.session.new;
  const response = await withAcpDeadline(
    runtime,
    newSession,
    timeoutMs,
    (requestOptions) => runtime.connection.agent.request<JsonRecord>(
      newSession,
      { cwd, mcpServers: [] },
      requestOptions,
    ),
  );
  const capabilities = asRecord(asRecord(initialized?.agentCapabilities)?.sessionCapabilities);
  if (typeof response.sessionId === "string") { opened(response.sessionId); }
  try {
    const fallback = projectAntigravityModels(response);
    if (fallback === undefined) { return undefined; }
    return await readAntigravityModelMenus(response, fallback, (configId, value) => withAcpDeadline(
      runtime, "session/set_config_option", timeoutMs,
      (requestOptions) => runtime.connection.agent.request("session/set_config_option", { sessionId: response.sessionId, configId, value }, requestOptions),
    ));
  } finally {
    if (typeof response.sessionId === "string" && hasAcpCapability(capabilities?.close)) {
      // Restoration errors still fail the listing, even if native close succeeds.
      await withAcpDeadline(runtime, methods.agent.session.close, timeoutMs, (requestOptions) => runtime.connection.agent.request(methods.agent.session.close, { sessionId: response.sessionId }, requestOptions)).catch(() => {});
    }
  }
}

export const antigravityListModels: ModelLister = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "antigravity model listing requires the agy CLI executable" };
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const env = antigravityEnvironment(options.env);
  const opened: { conversation?: { readonly id: string; readonly version: string }; signal?: AbortSignal } = {};
  try {
    return await withQueryDeadline("Antigravity model listing", timeoutMs, async (signal, own) => {
      opened.signal = signal;
      const version = await antigravityVersionPreflight(installation, env, { timeoutMs, signal });
      if (version.kind === "unsupported") { return version; }
      const models = await readNewSession(installation.command, listingCwd(options), version.timeoutMs, env, own,
        (id) => { opened.conversation = { id, version: version.version }; });
      if (models === undefined) {
        return { kind: "unsupported", reason: "this agy CLI build returns no model config option on session/new" };
      }
      return { kind: "ok", models };
    });
  } catch (error) {
    if (error instanceof RequestError && (error.code === -32_000 || /auth(?:entication)?|log(?:ged)? ?in/iu.test(error.message))) {
      return { kind: "unauthenticated", detail: error.message };
    }
    throw new Error("Failed to list Antigravity models", { cause: error });
  } finally {
    // session/close leaves the conversation saved. A live signal means the ACP tree finished
    // stopping within budget; after the deadline it may still be exiting, so the conversation stays.
    if (opened.conversation !== undefined && opened.signal?.aborted === false) {
      await cleanOpenedConversation(installation.command, opened.conversation, env, deadline);
    }
  }
};
