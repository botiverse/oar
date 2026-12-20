/**
 * Compare droid.list_models with OAR before opening any session.
 * pnpm tsx experiments/factory-droid/model-catalog.ts /absolute/path/to/droid
 */
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { factoryRuntime } from "../../packages/oar/src/runtimes/factory/index.js";
import { startDroidClient } from "../../packages/oar/src/runtimes/factory/client.js";
import { withQueryDeadline } from "../../packages/oar/src/shared/executable/query.js";
import { asRecordList } from "../../packages/oar/src/shared/json.js";
import { FACTORY_AIMOCK_MODEL, startFactoryAimock } from "../../sea-trial/harness/factory-aimock.js";

const [binary] = process.argv.slice(2);
assert.ok(binary !== undefined && isAbsolute(binary), "Supply an absolute droid executable");
const fixture = await startFactoryAimock();
try {
  const { cwd } = fixture;
  assert.ok(fixture.env.HOME !== undefined);
  const env = {
    ...fixture.env, OAR_FACTORY_BIN: binary, FACTORY_HOME_OVERRIDE: fixture.env.HOME, FACTORY_DISABLE_KEYRING: "1",
  };
  const installation = await factoryRuntime.installation({ env });
  assert.equal(installation.kind, "available");
  assert.equal(installation.via, "executable");
  assert.equal(installation.command, binary);
  const native = await withQueryDeadline("droid.list_models", 30_000, async (_signal, own) => {
    const client = own(startDroidClient(binary, { cwd, env: { ...process.env, ...env } }));
    client.handle({
      onNotification: () => {},
      onUnmatched: () => {},
      onServerRequest: message => { client.respond(message.id, { error: { code: -32_601, message: "not handled" } }); },
    });
    const response = await client.request("droid.list_models", {});
    return response.models;
  });
  const result = await factoryRuntime.listModels(installation, { cwd, env });
  assert.equal(result.kind, "ok");
  const rows = asRecordList(native);
  assert.ok(Array.isArray(native) && rows.length === native.length);
  assert.deepEqual(result.models.map(model => model.id), rows.map(row => row.id));
  assert.ok(rows.some(row => row.id === FACTORY_AIMOCK_MODEL));
  for (const [index, model] of result.models.entries()) {
    const row = rows[index];
    assert.ok(row !== undefined);
    assert.equal(model.displayName, row.displayName);
    assert.deepEqual(model.effortLevels, row.supportedReasoningEfforts);
    assert.equal(model.defaultEffort, row.defaultReasoningEffort);
    assert.equal(model.disabled !== undefined, row.disabled === true);
    assert.deepEqual(model.serviceTiers, row.serviceTiers);
    assert.equal(model.defaultServiceTier, row.defaultServiceTier);
  }
  assert.equal(fixture.raw.length, 0);
  console.log(JSON.stringify({ version: installation.version, providerRequests: fixture.raw.length, models: result.models }));
} finally {
  await fixture.stop();
}
