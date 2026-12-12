import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { snapshotDirectory } from "../../sea-trial/vendor/support/antigravity-file-skills.js";

test("snapshotDirectory keeps symlink entries without recursing through self-referential cycles", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "oar-agy-snapshot-"));
  try {
    await mkdir(path.join(home, "repo", "sub"), { recursive: true });
    await writeFile(path.join(home, "repo", "sub", "SKILL.md"), "body\n");
    await symlink(home, path.join(home, "home-alias"), "junction");
    await symlink(path.join(home, "repo", "sub"), path.join(home, "cwd-alias"), "junction");
    expect(await snapshotDirectory(home)).toEqual(["cwd-alias", "home-alias", "repo", "repo/sub", "repo/sub/SKILL.md"]);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
