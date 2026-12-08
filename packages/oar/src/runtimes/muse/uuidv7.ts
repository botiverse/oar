import { randomBytes } from "node:crypto";

/**
 * Generate an RFC 9562 UUIDv7 string for MSP idempotency handles (`commandId`).
 * MSP rejects UUIDv4 on `session/start`, `turn/start`, and other commands.
 */
export function uuidv7(): string {
  const bytes = randomBytes(16);
  const ms = BigInt(Date.now());
  bytes[0] = Number((ms >> 40n) & 0xFFn);
  bytes[1] = Number((ms >> 32n) & 0xFFn);
  bytes[2] = Number((ms >> 24n) & 0xFFn);
  bytes[3] = Number((ms >> 16n) & 0xFFn);
  bytes[4] = Number((ms >> 8n) & 0xFFn);
  bytes[5] = Number(ms & 0xFFn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0F) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3F) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
