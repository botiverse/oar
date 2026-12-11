/* oxlint-disable import/prefer-default-export -- fixtures export names, like the package. */
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Write a cross-platform fake executable backed by Node into `dir`.
 * On POSIX, writes an executable shell wrapper (`chmod 0o755`); on Windows,
 * writes a `.cmd` shim invoking `process.execPath` on the `.mjs` script.
 */
export function writeFakeNodeBin(dir: string, name: string, scriptBody: string): string {
  const script = path.join(dir, `${name}.mjs`);
  writeFileSync(script, scriptBody, "utf8");
  if (process.platform === "win32") {
    const cmd = path.join(dir, `${name}.cmd`);
    writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`, "utf8");
    return cmd;
  }
  const bin = path.join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
  chmodSync(bin, 0o755);
  return bin;
}
