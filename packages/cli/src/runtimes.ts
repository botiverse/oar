import { readFileSync } from "node:fs";
import {
  createCursorRuntime,
  createRuntimeRegistry,
  defaultRuntimes as builtInRuntimes,
  type CursorRuntime,
  type CursorSdk,
  type InstallationSnapshot,
} from "@botiverse/oar";
import { createBubRuntime, createDimRuntime, createMorphRuntime } from "@botiverse/oar/community";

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

async function loadCursorSdk(): Promise<CursorSdk> {
  const sdk = await import("@cursor/sdk");
  return sdk;
}

/**
 * Cursor on the optional `@cursor/sdk` peer dependency: when installed by the
 * user, runs in process by default, or with `OAR_CURSOR_EXECUTION=subprocess`
 * in a Node child per session and call (`docs/runtimes/cursor.md#execution-modes`).
 * The in-process loader stays written out, so this compile still checks the
 * SDK against `CursorSdk`. When `@cursor/sdk` is absent, discovery reports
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
]);
