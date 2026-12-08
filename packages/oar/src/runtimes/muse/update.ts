import type { AvailableInstallation, VersionUnsupportedInstallation } from "../../contracts/installation.js";
import type { UpdateCheck, UpdateCheckOptions, UpdateChecker } from "../../contracts/update.js";
import { asRecord, parseJson } from "../../shared/json.js";
import { CHECK_TIMEOUT_MS, comparedCheck, executableUpdate, readReleaseSource, versionAtLeast } from "../../shared/update.js";

/** Official public release channel manifest read by Meta's muse-launcher.sh (`MUSE_CHANNEL`, default `muse-stable`). */
export const MUSE_STABLE_CHANNEL_URL = "https://api.meta.ai/muse-code/channels/muse-stable";

const SEMVER_PREFIX = /^(\d+\.\d+\.\d+)/u;

/** Extract the base semver from Muse channel strings such as `1.4.25-R9361.1`. */
export function museChannelSemver(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return SEMVER_PREFIX.exec(value.trim())?.[1] ?? "";
}

/** Check for Muse Code CLI updates against Meta's public channel endpoint. */
export function museUpdateCheck(options: { readonly channelUrl?: string } = {}): UpdateChecker {
  const channelUrl = options.channelUrl ?? MUSE_STABLE_CHANNEL_URL;
  return async (
    installation: AvailableInstallation | VersionUnsupportedInstallation,
    checkOptions: UpdateCheckOptions = {},
  ): Promise<UpdateCheck> => {
    const update = executableUpdate(installation);
    if (update.kind === "unavailable") {
      return update.check;
    }
    const read = await readReleaseSource(channelUrl, checkOptions.timeoutMs ?? CHECK_TIMEOUT_MS);
    if (!read.ok) {
      return read.check;
    }
    const parsed = asRecord(parseJson(read.text));
    const latest = museChannelSemver(parsed?.version);
    const channel = typeof parsed?.channel === "string" && parsed.channel.length > 0 ? parsed.channel : undefined;
    const check = comparedCheck(update.installed, latest, channelUrl, channel);
    return check.kind === "ok" && check.updateAvailable
      ? { ...check, updateAvailable: !versionAtLeast(check.installed, check.latest) }
      : check;
  };
}

export const museCheckUpdate: UpdateChecker = museUpdateCheck();
