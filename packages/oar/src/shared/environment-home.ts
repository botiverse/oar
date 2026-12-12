import { environmentValue } from "./environment.js";
import { userInfo } from "node:os";

/** Match a child's home lookup, including removal of the host HOME/USERPROFILE. */
export function environmentHome(env: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform = process.platform): string {
  const value = environmentValue(env, platform === "win32" ? "USERPROFILE" : "HOME", platform);
  return value !== undefined && value.length > 0 ? value : userInfo().homedir;
}
