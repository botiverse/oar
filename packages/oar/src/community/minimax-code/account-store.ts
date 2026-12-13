import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";
import { getSystemErrorMap } from "node:util";
import { asNumber, asRecord, parseJson } from "../../shared/json.js";

/*
 * mcode 0.8.8's file credential store, read as mcode reads it and never
 * changed (from its bundle: the private-file opener, the store and record
 * validators, and the lease check that decides whether a stored token can be
 * sent without a refresh).
 *
 * On POSIX mcode walks the directories with `lstat`, opens `auth.json` without
 * following a link, and refuses either a link or a file
 * that is not a regular file of this user that no group or other can write;
 * a file group or other can read, and a directory on the way that is not
 * this user's own `0700`, mcode repairs with chmod before reading. This
 * reader changes nothing, so it declines all of these. On Windows the file
 * is read as is.
 *
 * The store is `{ schemaVersion: 1, records }`, and mcode refuses the whole
 * file if any record is invalid. A record holds `schemaVersion` 1, non-empty
 * `accessToken` and `refreshToken`, `tokenType` `Bearer`, client
 * `mcode-public`, audience `agent-backend`, string `scopes` including
 * `agent.default`, a finite `expiresAtMs`, a non-negative integer
 * `generation`, and optional string `subject`, `accountId` and `loginEpoch`.
 */

export const CLIENT_ID = "mcode-public";
export const AUDIENCE = "agent-backend";
const REQUIRED_SCOPE = "agent.default";
const GROUP_OTHER_WRITE = 0o22;
const GROUP_OTHER = 0o77;
const OWNER_READ = 0o400;
const PRIVATE_DIRECTORY = 0o700;
const systemErrorCodes = new Set([...getSystemErrorMap().values()].map(([code]) => code));

export interface StoredRecord { readonly accessToken: string; readonly expiresAtMs: number; readonly generation: number }

/**
 * What the store holds: `absent` (no file), `unsafe` (a file or directory mcode
 * would refuse or repair), `invalid` (a store or record mcode would refuse),
 * or the records by key.
 */
export type StoreRead =
  | { readonly kind: "absent" | "unsafe" | "invalid" }
  | { readonly kind: "records"; readonly records: ReadonlyMap<string, StoredRecord> };

/** A failure that names only its system error code, never the path. */
function ioFailure(error: unknown, what: string): Error {
  const code = asRecord(error)?.code;
  const reason = typeof code === "string" && systemErrorCodes.has(code) ? code : "unknown I/O error";
  return new Error(`MiniMax Code ${what} could not be read (${reason})`);
}

const errorCode = (error: unknown): unknown => asRecord(error)?.code;
const ownedBySelf = (uid: number): boolean => uid === process.getuid?.();

/** Each directory from `<data>/auth` down to the file's, as mcode's own `0700` and this user's, and none a link; null when one is missing. */
async function directoriesPrivate(authHome: string, file: string): Promise<boolean | null> {
  const parts = path.relative(authHome, path.dirname(file)).split(path.sep).filter((part) => part !== "");
  let directory = authHome;
  for (const part of ["", ...parts]) {
    directory = path.join(directory, part);
    // Not `stat`: mcode refuses a directory link on the way, as it does a file link.
    const info = await lstat(directory).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") { return null; }
      // oxlint-disable-next-line preserve-caught-error -- The native cause names the path; keep only its system error code.
      throw ioFailure(error, "credential directory");
    });
    if (info === null) { return null; }
    if (!info.isDirectory() || !ownedBySelf(info.uid) || (info.mode & 0o777) !== PRIVATE_DIRECTORY) { return false; }
  }
  return true;
}

type PrivateRead = { readonly kind: "text"; readonly text: string } | { readonly kind: "absent" | "unsafe" };

/** The file's text as mcode's private-file opener would read it, or what stops it. */
async function readPrivate(authHome: string, file: string): Promise<PrivateRead> {
  if (process.platform === "win32") {
    const text = await readFile(file, "utf8").catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") { return null; }
      // oxlint-disable-next-line preserve-caught-error -- The native cause names the path; keep only its system error code.
      throw ioFailure(error, "credential file");
    });
    return text === null ? { kind: "absent" } : { kind: "text", text };
  }
  const directories = await directoriesPrivate(authHome, file);
  if (directories === null) { return { kind: "absent" }; }
  if (!directories) { return { kind: "unsafe" }; }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    const code = errorCode(error);
    if (code === "ENOENT") { return "absent" as const; }
    if (code === "ELOOP" || code === "EACCES" || code === "EPERM") { return "unsafe" as const; }
    // oxlint-disable-next-line preserve-caught-error -- The native cause names the path; keep only its system error code.
    throw ioFailure(error, "credential file");
  });
  if (typeof handle === "string") { return { kind: handle }; }
  try {
    const info = await handle.stat();
    const fileOk = info.isFile() && ownedBySelf(info.uid) && (info.mode & GROUP_OTHER_WRITE) === 0;
    // Anything short of owner-only and owner-readable, mcode would chmod first.
    const privateOk = (info.mode & GROUP_OTHER) === 0 && (info.mode & OWNER_READ) !== 0;
    if (!fileOk || !privateOk) { return { kind: "unsafe" }; }
    return { kind: "text", text: await handle.readFile("utf8") };
  } catch (error) {
    throw ioFailure(error, "credential file");
  } finally {
    await handle.close().catch(() => null);
  }
}

const optionalText = (value: unknown): boolean => value === undefined || typeof value === "string";
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** A record mcode's validator and lease check both accept, or null. */
function validRecord(value: unknown): StoredRecord | null {
  const record = asRecord(value);
  if (record === null || record.schemaVersion !== 1) { return null; }
  const { accessToken, refreshToken, scopes, expiresAtMs, generation } = record;
  if (!nonEmpty(accessToken) || !nonEmpty(refreshToken) || record.tokenType !== "Bearer") { return null; }
  if (record.clientId !== CLIENT_ID || record.audience !== AUDIENCE) { return null; }
  if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string") || !scopes.includes(REQUIRED_SCOPE)) { return null; }
  const expires = asNumber(expiresAtMs);
  if (expires === null || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) { return null; }
  if (!optionalText(record.subject) || !optionalText(record.accountId) || !optionalText(record.loginEpoch)) { return null; }
  return { accessToken, expiresAtMs: expires, generation };
}

/** The store at `file` under `<data>/auth`, read without changing it. */
export async function readStore(authHome: string, file: string): Promise<StoreRead> {
  const read = await readPrivate(authHome, file);
  if (read.kind !== "text") { return { kind: read.kind }; }
  const parsed = parseJson(read.text);
  if (parsed === undefined) { throw new Error("MiniMax Code credential file is not valid JSON"); }
  const store = asRecord(parsed);
  const records = asRecord(store?.records);
  if (store?.schemaVersion !== 1 || records === null) { return { kind: "invalid" }; }
  const valid = new Map<string, StoredRecord>();
  for (const [key, value] of Object.entries(records)) {
    const record = validRecord(value);
    // One bad record makes mcode refuse the whole file.
    if (record === null) { return { kind: "invalid" }; }
    valid.set(key, record);
  }
  return { kind: "records", records: valid };
}
