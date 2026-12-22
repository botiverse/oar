/* oxlint-disable import/prefer-default-export -- One versioned fixture option. */
import assert from "node:assert/strict";
import { codexRuntime } from "../../../packages/oar/src/index.js";
import { versionAtLeast } from "../../../packages/oar/src/shared/update.js";
import { namespaceCodexGoalCalls, type AimockOptions } from "../../harness/aimock.js";

/** The aimock option that lets a scripted model call the goal tools of the codex under test. */
export async function codexGoalToolOptions(): Promise<AimockOptions> {
  const installation = await codexRuntime.installation();
  assert.ok(installation.kind === "available" && installation.via === "executable", "goal fixtures require the codex executable");
  const version = /\d+\.\d+\.\d+/u.exec(installation.version ?? "")?.[0]; // "codex-cli 0.176.0"
  assert.ok(version !== undefined, "goal fixtures require the native codex version");
  return versionAtLeast(version, "0.176.0") ? { rewriteResponse: namespaceCodexGoalCalls } : {};
}
