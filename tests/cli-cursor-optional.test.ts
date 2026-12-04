import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { readModels, renderModels } from "../packages/cli/src/models.js";
import { createCliCursorRuntime } from "../packages/cli/src/runtimes.js";
import { CURSOR_SDK_VERSION } from "../packages/oar/src/runtimes/cursor/sdk-version.js";

for (const execution of [undefined, "subprocess"] as const) {
  test(`CLI cursor runtime reports dependency_missing when optional @cursor/sdk is absent (execution=${execution ?? "default"})`, async () => {
    const cursor = createCliCursorRuntime({
      ...(execution === undefined ? {} : { execution }),
      resolveSdk: () => null,
      sdkVersion: CURSOR_SDK_VERSION,
    });
    const snapshot = await cursor.installation();
    const expectedReason = `Cursor requires optional peer dependency @cursor/sdk@${CURSOR_SDK_VERSION} (proprietary, subject to Cursor's Terms of Service). Install it separately: npm install @cursor/sdk@${CURSOR_SDK_VERSION}`;
    expect(snapshot).toEqual({ kind: "unsupported", code: "dependency_missing", reason: expectedReason });
    assert.equal(cursor.refusedSessionOptions.env === undefined, execution === "subprocess");
    const modelsReport = await readModels(cursor);
    assert.equal(modelsReport.runtimeId, "cursor");
    assert.equal(modelsReport.models, null);
    assert.deepEqual(modelsReport.installation, snapshot);
    assert.deepEqual(renderModels(modelsReport), [`cursor: not available (unsupported: ${expectedReason})`]);
  });
}

for (const execution of [undefined, "subprocess"] as const) {
  test(`CLI cursor runtime detects availability when optional @cursor/sdk resolves (execution=${execution ?? "default"})`, async () => {
    const sdkModule = import.meta.resolve("@cursor/sdk");
    const cursor = createCliCursorRuntime({
      ...(execution === undefined ? {} : { execution }),
      resolveSdk: () => sdkModule,
      sdkVersion: CURSOR_SDK_VERSION,
    });
    const snapshot = await cursor.installation();
    expect(snapshot).toEqual({ kind: "available", via: "bundled" });
  });
}
