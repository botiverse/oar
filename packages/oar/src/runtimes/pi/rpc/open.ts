import type { OwnQueryProcess } from "../../../shared/executable/query.js";
import { appendCleanupFailure, cleanupFailureReason } from "../../../shared/executable/process-cleanup.js";
/* oxlint-disable import/max-dependencies -- Native startup composes existing session, model, credential and process helpers. */
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcSessionState, RpcResponse } from "@earendil-works/pi-coding-agent";
import type { RefusedSessionOptions, SessionOptions } from "../../../contracts/index.js";
import { sessionEnvironment } from "../../../shared/environment.js";
import { spawnLineProcess, type LineProcess } from "../../../shared/executable/index.js";
import { withPrivateTempDir, type PrivateTempDir } from "../../../shared/private-temp.js";
import { checkSessionName, refuseSessionOptions } from "../../../shared/session-options.js";
import { reportedStderr } from "../../../shared/executable/reported-stderr.js";
import type { CredentialRedactor } from "../../../shared/credential-redactor.js";
import { piCliEnvironment } from "../environment.js";
import { piMcpServerConfig, validatePiMcpEnvironment } from "../mcp.js";
import { piThinkingLevel, piRefusedSessionOptions, piEffortRefusal, checkPiSystemPrompt } from "../open.js";
import { piFindSessionFile, piSessionDir, splitPiModelId } from "../resolve.js";
import type { PiRuntimeOptions } from "../options.js";
import { checkPiProjectPackages, reportMissingPiPackages } from "../project.js";
import { piRpcControl } from "./control.js";
import { openPiRpcIpcServer } from "./ipc.js";
import { piRpcLaunch } from "./launch.js";
import { assertPiRpcVersion } from "./version.js";
import { piRpcExtensionSource } from "./extension.js";
import { piRpcPromptFiles } from "./prompt-files.js";
import { RuntimeFailureError } from "../../../contracts/runtime-failure-error.js";
import { ModelConfirmationError } from "../../../contracts/model-confirmation-error.js";

export const piRpcRefusedSessionOptions: RefusedSessionOptions = {
  ...piRefusedSessionOptions,
  userConfiguration: "Pi RPC does not support userConfiguration exclusion; use the in-process SDK for host-only sessions",
  modelRequests: "Pi runs RPC command-line extensions before user extensions that can replace the provider request",
  launchArgs: "OAR owns Pi's RPC startup arguments; arbitrary CLI flags are not supported",
};

export function piRpcState(response: RpcResponse): RpcSessionState {
  if (!response.success) { throw new Error(response.error); }
  if (response.command !== "get_state") { throw new Error("Pi replied to a different command"); }
  return response.data;
}

export interface OpenPiRpc {
  readonly child: LineProcess;
  readonly control: ReturnType<typeof piRpcControl>;
  readonly state: RpcSessionState;
  readonly directory: Pick<PrivateTempDir, "path" | "remove">;
}

interface PiRpcReadLifetime {
  readonly signal: AbortSignal;
  readonly own: OwnQueryProcess;
  readonly noSession: true;
}

/** Native RPC startup, using the bundled dependency or a supported explicit command. */
export async function openPiRpc(options: SessionOptions, credentials: CredentialRedactor, receive: (message: Record<string, unknown>) => void, runtime: PiRuntimeOptions, lifetime?: PiRpcReadLifetime): Promise<OpenPiRpc> {
  const signal = lifetime?.signal;
  signal?.throwIfAborted();
  refuseSessionOptions(piRpcRefusedSessionOptions, options);
  checkSessionName(options);
  checkPiSystemPrompt(options.systemPrompt);
  // Removals are already applied to the RPC child's environment. Only the
  // in-process MCP path has to refuse them when re-inheriting the host env.
  validatePiMcpEnvironment({ ...options, env: {} });
  if (options.effort !== undefined) { piThinkingLevel(options.effort); }
  if (options.model !== undefined) { splitPiModelId(options.model); }
  const { env, agentDir } = piCliEnvironment(options.env);
  const sessionDir = piSessionDir(options.cwd, agentDir);
  // This SDK import already serves native session-file lookup. The resolver
  // inspects package metadata without loading extensions or starting services.
  const { SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const projectTrusted = runtime.projectTrusted ?? true;
  const settings = SettingsManager.create(options.cwd, agentDir, { projectTrusted });
  await checkPiProjectPackages(options.cwd, agentDir, settings, runtime);
  await reportMissingPiPackages(options.cwd, agentDir, settings);
  signal?.throwIfAborted();
  const launch = await piRpcLaunch(runtime.command, options.cwd, env, runtime.args, signal);
  signal?.throwIfAborted();
  const sessionFile = options.resume === undefined ? undefined : await piFindSessionFile(SessionManager, options.resume, options.cwd, sessionDir);
  const hasName = sessionFile !== undefined && SessionManager.open(sessionFile, sessionDir).getEntries().some((entry) => entry.type === "session_info");
  const { directory, extension, promptArgs } = await withPrivateTempDir("oar-pi-rpc-", async (dir) => {
    // A bundled host need not ship its own source files or a node_modules tree.
    const ext = path.join(dir.path, "extension.mjs");
    await writeFile(ext, piRpcExtensionSource, { mode: 0o600 });
    const prompts = await piRpcPromptFiles(dir.path, options);
    return { directory: dir, extension: ext, promptArgs: prompts };
  });
  try {
    const config = JSON.stringify({ agentDir, resume: options.resume !== undefined,
      hasHostAppend: Boolean(options.appendSystemPrompt), projectTrusted,
      servers: (options.mcpServers ?? []).map((server) => ({ name: server.name, config: piMcpServerConfig(server) })),
    });
    let childRef: LineProcess | null = null;
    const ipc = await openPiRpcIpcServer({
      config,
      remember: credentials.add,
      failed: () => { childRef?.kill(); },
    });
    credentials.add(ipc.token);
    const spawnWithIpc = (): LineProcess => {
      signal?.throwIfAborted();
      return spawnLineProcess(launch.command, [
        ...launch.args,
        projectTrusted ? "--approve" : "--no-approve",
        // The shared preflight refuses missing packages first. Native offline
        // mode also prevents installation if the store changes after that check.
        ...(runtime.allowProjectPackageInstall === true ? [] : ["--offline"]),
        // Pi's CLI parser does not split --flag=value; both paths are resolved absolute paths, never raw session ids.
        "--no-mcp", "--session-dir", sessionDir, "-e", extension,
        ...(lifetime?.noSession === true ? ["--no-session"] : []),
        ...(sessionFile === undefined ? [] : ["--session", sessionFile]),
        ...(options.model === undefined ? [] : ["--model", options.model]),
        ...(options.effort === undefined ? [] : ["--thinking", options.effort]),
        ...(options.name === undefined || hasName ? [] : ["--name", options.name]),
        ...promptArgs,
        ...((options.disallowedTools?.length ?? 0) === 0 ? [] : ["--exclude-tools", (options.disallowedTools ?? []).join(",")]),
      ], {
        cwd: options.cwd,
        env: sessionEnvironment({
          OAR_PI_RPC_DIRECTORY: directory.path,
          OAR_PI_RPC_ENDPOINT: ipc.endpoint,
          OAR_PI_RPC_TOKEN: ipc.token,
        }, env),
        killTree: true,
        shutdown: "stdin",
        inheritStderr: false,
      });
    };
    let child: LineProcess | null = null;
    try {
      child = spawnWithIpc();
    } catch (error) {
      ipc.close();
      throw error;
    }
    childRef = child;
    child.onExit(() => { ipc.close(); });
    lifetime?.own(child);
    const control = piRpcControl(child, receive, credentials.redact);
    try {
      await child.spawned;
      const response = await control.request({ type: "get_state" });
      const state = piRpcState(response);
      if (!existsSync(path.join(directory.path, "ready"))) { throw new Error(`Pi did not load the OAR RPC extension: ${reportedStderr(child.diagnostics(), credentials.redact)}`); }
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Written only by the bundled extension into this private directory.
      const ready: { modelRegistered: boolean; version: string } = JSON.parse(readFileSync(path.join(directory.path, "ready"), "utf8"));
      assertPiRpcVersion(ready.version, runtime.command === undefined ? launch.version : undefined);
      if (options.model !== undefined && !ready.modelRegistered) {
        throw new RuntimeFailureError("model_unavailable", `pi model ${options.model} is not registered in the native model registry`);
      }
      if (options.resume !== undefined && state.sessionId !== options.resume) { throw new Error(`Pi resumed a different session: ${state.sessionId}`); }
      const effective = state.model === undefined ? null : `${state.model.provider}/${state.model.id}`;
      if (options.model !== undefined && options.model !== effective) { throw new ModelConfirmationError(`pi did not apply model ${options.model}: the session reports ${effective ?? "no model"}`, { requested: options.model, reported: effective }); }
      if (options.effort !== undefined && options.effort !== state.thinkingLevel) {
        const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
        throw new Error(piEffortRefusal(options.effort, { model: state.model, thinkingLevel: state.thinkingLevel,
          getAvailableThinkingLevels: () => state.model === undefined ? [] : getSupportedThinkingLevels(state.model),
        }) ?? "Pi did not apply the requested effort");
      }
      return { child, control, state, directory };
    } catch (error) {
      child.kill();
      await child.exited;
      const reason = cleanupFailureReason(child.diagnostics().cleanup);
      throw credentials.redactValue(appendCleanupFailure(error, reason));
    }
  } catch (error) { directory.remove(); throw error; }
}
