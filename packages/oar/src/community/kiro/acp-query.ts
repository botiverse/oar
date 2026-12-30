import type { ListModelsOptions } from "../../contracts/list-models.js";
import { initializeAcpConnection } from "../../shared/acp/initialize.js";
import { createAcpClient, methods, startAcpProcess, withAcpDeadline } from "../../shared/acp/process.js";
import { sessionCredentialRedactor } from "../../shared/credential-redactor.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { asRecord } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";
import { kiroArgs } from "./options.js";

// A quota read only initializes ACP. A catalog read also needs session/new,
// so delete that specific empty session before dropping the connection.
export async function kiroQuery(command: string, kind: "models" | "usage", options: ListModelsOptions): Promise<unknown> {
  const cwd = listingCwd(options);
  const timeout = options.timeoutMs ?? 30_000;
  const response = await withQueryDeadline("Kiro query", timeout, async (signal, own) => {
    const runtime = own(startAcpProcess(command, kiroArgs, createAcpClient({ name: "oar" }), {
      cwd, env: sessionEnvironment(options.env), inheritStderr: false,
      sessionExit: "isolated", redact: sessionCredentialRedactor(options.env === undefined ? {} : { env: options.env }).redact,
    }));
    const init = await initializeAcpConnection(runtime, { initializeTimeoutMs: timeout }, { cwd }, () => {});
    // Route errors through the shared ACP redactor before retaining any cause.
    const request = async (method: string, params: object): Promise<unknown> => {
      signal.throwIfAborted();
      const reply = await withAcpDeadline(runtime, method, timeout,
        // oxlint-disable-next-line typescript/promise-function-async -- Forward the SDK promise unchanged.
        settings => runtime.connection.agent.request(method, params, settings));
      return reply;
    };
    if (kind === "usage") { return request("_kiro/account/getUsage", {}); }

    const result = await request(methods.agent.session.new, { cwd, mcpServers: [] });
    const sessionId = asRecord(result)?.sessionId;
    const caps = asRecord(asRecord(init.agentCapabilities)?.sessionCapabilities);
    if (typeof sessionId === "string" && sessionId !== "" && asRecord(caps?.delete) !== null) {
      await request(methods.agent.session.delete, { sessionId });
    }
    return result;
  });
  return response;
}
