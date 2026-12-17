import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative } from "node:path";
import { expect, type TestContext } from "vitest";

/** Query a real Windows directory alias without interpolating the path into the command. */
export default function windowsShortPath(longPath: string, context: TestContext): string {
  const shortPath = execFileSync("cmd.exe", ["/d", "/e:on", "/v:off", "/u", "/c", "for %I in (.) do @echo %~fsI"], {
    cwd: longPath,
    encoding: "utf16le",
    timeout: 15_000,
    windowsHide: true,
  }).trim();
  expect(isAbsolute(shortPath), shortPath).toBe(true);
  if (relative(longPath, shortPath) === "") {
    context.skip("The temporary directory has no distinct Windows 8.3 short name.");
  }
  expect(realpathSync.native(shortPath)).toBe(realpathSync.native(longPath));
  console.info("Windows 8.3 alias", JSON.stringify({ longName: basename(longPath), shortName: basename(shortPath) }));
  return shortPath;
}
