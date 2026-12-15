type Identifier = string | { readonly numeric: string };
interface Parsed {
  readonly release: readonly [number, number, number];
  readonly numericRelease: readonly [string, string, string];
  readonly prerelease: readonly Identifier[];
}

const NUMERIC = String.raw`(?:0|[1-9]\d*)`;
const PRERELEASE_IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD_IDENTIFIER = String.raw`[0-9A-Za-z-]+`;
const SEMVER = new RegExp(String.raw`^v?(${NUMERIC})\.(${NUMERIC})\.(${NUMERIC})(?:-(${PRERELEASE_IDENTIFIER}(?:\.${PRERELEASE_IDENTIFIER})*))?(?:\+${BUILD_IDENTIFIER}(?:\.${BUILD_IDENTIFIER})*)?$`, "u");
const SEMVER_IN_TEXT = /(?:^|[^A-Za-z0-9._+])(v?\d+\.\d+\.\d+[A-Za-z0-9._+-]*)/u;

export function parseSemver(version: string): Parsed | null {
  const match = SEMVER.exec(version.trim());
  if (match === null) { return null; }
  const prerelease = match[4]?.split(".").map((part): Identifier => /^\d+$/u.test(part) ? { numeric: part } : part) ?? [];
  if (match[1] === undefined || match[2] === undefined || match[3] === undefined) { return null; }
  return { release: [Number(match[1]), Number(match[2]), Number(match[3])], numericRelease: [match[1], match[2], match[3]], prerelease };
}

function compareNumeric(left: string, right: string): number {
  if (left.length !== right.length) { return left.length - right.length; }
  return left === right ? 0 : (left < right ? -1 : 1);
}

/** Semver 2.0.0 section 11: numeric identifiers below alphanumeric ones, a prefix below a longer list, any prerelease below its release. */
function comparePrerelease(left: readonly Identifier[], right: readonly Identifier[]): number {
  if (left.length === 0 || right.length === 0) { return right.length - left.length; }
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined || b === undefined) { break; }
    if (a !== b) {
      if (typeof a === "object" && typeof b === "object") {
        const order = compareNumeric(a.numeric, b.numeric);
        if (order !== 0) { return order; }
        continue;
      }
      if (typeof a === "object") { return -1; }
      if (typeof b === "object") { return 1; }
      if (a !== b) { return a < b ? -1 : 1; }
    }
  }
  return left.length - right.length;
}

/** Negative, zero or positive by semver precedence; null when either side is not a version. */
export function compareSemver(left: string, right: string): number | null {
  const [a, b] = [parseSemver(left), parseSemver(right)];
  if (a === null || b === null) { return null; }
  for (const index of [0, 1, 2] as const) {
    const difference = compareNumeric(a.numericRelease[index], b.numericRelease[index]);
    if (difference !== 0) { return difference; }
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** First semver token inside a `--version` line, or undefined when none is present. */
export function extractSemver(versionText: string | undefined): string | undefined {
  if (versionText === undefined) { return undefined; }
  const candidate = SEMVER_IN_TEXT.exec(versionText)?.[1];
  if (candidate === undefined || parseSemver(candidate) === null) { return undefined; }
  return candidate.startsWith("v") ? candidate.slice(1) : candidate;
}

/** Whether a `--version` line contains a semver at or above `floor` (prereleases sort below their release). */
export function semverAtLeast(versionText: string | undefined, floor: string): boolean {
  const token = extractSemver(versionText);
  const order = token === undefined ? null : compareSemver(token, floor);
  return order !== null && order >= 0;
}

/** Whether a `--version` line contains a readable semver strictly below `floor`. */
export function semverBelow(versionText: string | undefined, floor: string): boolean {
  const token = extractSemver(versionText);
  const order = token === undefined ? null : compareSemver(token, floor);
  return order !== null && order < 0;
}
