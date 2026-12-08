/* oxlint-disable oxc/no-map-spread -- Project only native skill metadata. */
import type { InventoryReader, SkillEntry } from "../../contracts/inventory.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { spawnLineProcess } from "../../shared/executable/index.js";
import { asRecord, asRecordList, parseJson, type JsonRecord } from "../../shared/json.js";
import { inventoryOk, inventoryRead, named, skillScope, textField, unsupportedInventory, workspaceScope } from "../../shared/inventory.js";

function projectMuseSkill(row: JsonRecord): SkillEntry {
  const activation = typeof row.activation === "string" ? row.activation : undefined;
  return {
    name: named(row),
    ...textField("description", row.short_description ?? row.description),
    ...textField("source", row.scope),
    ...skillScope(row.scope, { bundled: "builtin", plugin: "other", user: "user", project: "project" }),
    ...textField("path", row.path),
    ...(activation === "user-invocable-only" ? { disableModelInvocation: true, userInvocable: true } : {}),
  };
}

/** Native CLI skill catalog (`muse skills list --json`), no session or model request. */
export const museSkills: InventoryReader<SkillEntry> = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return unsupportedInventory("installation_unsupported", "Muse skill discovery requires an executable");
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  const scope = workspaceScope(options);
  const result = await inventoryRead(async (_signal, own) => {
    const child = own(spawnLineProcess(
      installation.command,
      ["skills", "list", "--enabled-only", "--workspace", scope.cwd, "--trust-workspace", "--json"],
      { cwd: scope.cwd, env: sessionEnvironment(options.env), killTree: true, inheritStderr: false },
    ));
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    await child.spawned;
    const code = await child.exited;
    if (code !== 0) {
      throw new Error("Muse skill query failed");
    }
    const parsed = asRecord(parseJson(Buffer.concat(chunks).toString("utf8")));
    const rows = asRecordList(parsed?.skills);
    const items = rows.map((row) => projectMuseSkill(row));
    const hasDiagnostics = Array.isArray(parsed?.diagnostics) && parsed.diagnostics.length > 0;
    return inventoryOk(scope, "discovered", items, hasDiagnostics);
  }, timeoutMs);
  return result;
};
