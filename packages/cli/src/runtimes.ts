import { readFileSync } from "node:fs";
import {
  createCursorRuntime,
  createRuntimeRegistry,
  defaultRuntimes as builtInRuntimes,
  type CursorRuntime,
  type CursorSdk,
  type InstallationSnapshot,
} from "@botiverse/oar";
import { createBubRuntime, createDimRuntime, createFxRuntime, createKiroRuntime, createMiniMaxCodeRuntime, createMorphRuntime, createOiRuntime, createOmpRuntime, createVibeRuntime } from "@botiverse/oar/community";

const CURSOR_SDK_MODULE = "@cursor/sdk";

export interface CliCursorRuntimeOptions {
  readonly execution?: string;
  readonly resolveSdk?: () => string | null;
  readonly sdkVersion?: string;
}

function cursorSdkPeerVersion(): string {
  const parsed: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (typeof parsed !== "object" || parsed === null || !("peerDependencies" in parsed)) {
    return "1.5.3";
  }
  const peers = parsed.peerDependencies;
  if (typeof peers !== "object" || peers === null || !("@cursor/sdk" in peers)) {
    return "1.5.3";
  }
  const version = peers["@cursor/sdk"];
  return typeof version === "string" && version !== "" ? version : "1.5.3";
}

function resolveCursorSdk(): string | null {
  try {
    return import.meta.resolve("@cursor/sdk");
  } catch {
    return null;
  }
}

function isObjectOrFunction(value: unknown): value is object {
  return (typeof value === "object" || typeof value === "function") && value !== null;
}

function isCursorSdk(value: unknown): value is CursorSdk {
  if (!isObjectOrFunction(value) || !("Agent" in value) || !("Cursor" in value)) {
    return false;
  }
  const agent = value.Agent;
  const cursor = value.Cursor;
  if (!isObjectOrFunction(cursor) || !("models" in cursor)) {
    return false;
  }
  const models = cursor.models;
  return isObjectOrFunction(agent) &&
    "create" in agent && typeof agent.create === "function" &&
    "resume" in agent && typeof agent.resume === "function" &&
    "listRuns" in agent && typeof agent.listRuns === "function" &&
    isObjectOrFunction(models) && "list" in models && typeof models.list === "function";
}

async function loadCursorSdk(): Promise<CursorSdk> {
  const sdk: unknown = await import(CURSOR_SDK_MODULE);
  if (!isCursorSdk(sdk)) {
    throw new TypeError("@cursor/sdk must export Agent (create, resume, listRuns) and Cursor.models.list");
  }
  return sdk;
}

/**
 * Cursor on the optional `@cursor/sdk` peer dependency: when installed by the
 * user, runs in process by default, or with `OAR_CURSOR_EXECUTION=subprocess`
 * in a Node child per session and call (`docs/runtimes/cursor.md#execution-modes`).
 * Dynamic loading lets `@botiverse/oar-cli` compile without `@cursor/sdk`.
 * The workspace `sea-trial` typecheck checks the installed SDK against
 * `CursorSdk`. When `@cursor/sdk` is absent, discovery reports
 * `unsupported` (`dependency_missing`) instead of failing CLI startup.
 */
export function createCliCursorRuntime(options?: CliCursorRuntimeOptions): CursorRuntime {
  const resolved = (options?.resolveSdk ?? resolveCursorSdk)();
  const version = options?.sdkVersion ?? cursorSdkPeerVersion();
  const execution = options?.execution ?? process.env.OAR_CURSOR_EXECUTION;
  if (resolved === null) {
    const base = execution === "subprocess"
      ? createCursorRuntime({ execution: "subprocess", sdkModule: "@cursor/sdk" })
      : createCursorRuntime({ sdk: loadCursorSdk });
    return {
      ...base,
      installation: async (): Promise<InstallationSnapshot> => {
        await Promise.resolve();
        return {
          kind: "unsupported",
          code: "dependency_missing",
          reason: `Cursor requires optional peer dependency @cursor/sdk@${version} (proprietary, subject to Cursor's Terms of Service). Install it separately: npm install @cursor/sdk@${version}`,
        };
      },
    };
  }
  if (execution === "subprocess") {
    return createCursorRuntime({ execution: "subprocess", sdkModule: resolved });
  }
  return createCursorRuntime({ sdk: loadCursorSdk });
}

/** OAR's built-in runtimes, plus cursor (configured above), plus the community runtimes. */
export const runtimes = createRuntimeRegistry([
  ...builtInRuntimes.list(),
  createCliCursorRuntime(),
  createMorphRuntime(),
  createDimRuntime(),
  createBubRuntime(),
  createMiniMaxCodeRuntime(),
  createFxRuntime(),
  createVibeRuntime(),
  createKiroRuntime(),
  createOiRuntime(),
  createOmpRuntime(),
]);
