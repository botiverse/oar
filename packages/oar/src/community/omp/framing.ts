import { asRecord, parseJson, type JsonRecord } from "../../shared/json.js";

/*
 * First-party protocol v2 chunk decoder for `omp --mode rpc` (omp docs/rpc.md
 * "Transport and Framing"). Single-line JSON objects pass through unchanged;
 * oversized frames sent as `rpc_chunk` sequences are validated and reassembled
 * into one parsed JSON object.
 */

export const OMP_V2_FRAME_BYTES = 1024 * 1024;
export const OMP_V2_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const OMP_CHUNK_PAYLOAD_BYTES = 256 * 1024;
const MAX_CHUNKS = Math.ceil(OMP_V2_REASSEMBLED_BYTES / OMP_CHUNK_PAYLOAD_BYTES);
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

interface ActiveSequence {
  readonly chunkId: string;
  readonly count: number;
  readonly byteLength: number;
  nextIndex: number;
  receivedBytes: number;
  readonly parts: Buffer[];
}

function decodeBase64Chunk(raw: unknown): Buffer {
  if (typeof raw !== "string" || raw.length === 0 || !STRICT_BASE64.test(raw)) {
    throw new Error("invalid omp rpc_chunk base64 payload");
  }
  const bytes = Buffer.from(raw, "base64");
  if (bytes.toString("base64") !== raw) {
    throw new Error("invalid omp rpc_chunk base64 payload");
  }
  if (bytes.byteLength > OMP_CHUNK_PAYLOAD_BYTES) {
    throw new Error("omp rpc_chunk payload exceeds transport limit");
  }
  return bytes;
}

function validateChunkHeader(frame: JsonRecord): { readonly chunkId: string; readonly index: number; readonly count: number; readonly byteLength: number } {
  const { chunkId, index, count, byteLength } = frame;
  if (
    typeof chunkId !== "string" ||
    chunkId.length === 0 ||
    chunkId.length > 128 ||
    typeof index !== "number" ||
    typeof count !== "number" ||
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(count) ||
    !Number.isSafeInteger(byteLength) ||
    index < 0 ||
    count < 2 ||
    count > MAX_CHUNKS ||
    index >= count ||
    byteLength < OMP_V2_FRAME_BYTES ||
    byteLength > OMP_V2_REASSEMBLED_BYTES
  ) {
    throw new Error("invalid omp rpc_chunk metadata");
  }
  return { chunkId, index, count, byteLength };
}

/** Whether a `ready` frame advertises omp's protocol v2 chunked transport. */
export function supportsOmpProtocolV2(ready: JsonRecord): boolean {
  return (
    ready.type === "ready" &&
    Array.isArray(ready.supportedProtocolVersions) &&
    ready.supportedProtocolVersions.includes(2) &&
    ready.maxFrameBytes === OMP_V2_FRAME_BYTES &&
    ready.maxReassembledFrameBytes === OMP_V2_REASSEMBLED_BYTES
  );
}

/** Stateful decoder for one `omp --mode rpc` stdout stream. */
export function createOmpFrameDecoder(): { decode(line: string): JsonRecord | null } {
  let active: ActiveSequence | null = null;
  const utf8 = new TextDecoder("utf-8", { fatal: true });

  return {
    decode(line: string): JsonRecord | null {
      const parsed = asRecord(parseJson(line));
      if (parsed === null) { throw new Error("omp rpc frame must be a JSON object"); }
      if (parsed.type !== "rpc_chunk") {
        if (active !== null) { throw new Error("omp rpc_chunk sequence interrupted"); }
        return parsed;
      }

      const { chunkId, index, count, byteLength } = validateChunkHeader(parsed);
      const bytes = decodeBase64Chunk(parsed.data);

      if (active === null) {
        if (index !== 0) { throw new Error("omp rpc_chunk sequence must start at index 0"); }
        active = { chunkId, count, byteLength, nextIndex: 0, receivedBytes: 0, parts: [] };
      }
      if (
        active.chunkId !== chunkId ||
        active.count !== count ||
        active.byteLength !== byteLength ||
        active.nextIndex !== index
      ) {
        throw new Error("omp rpc_chunk sequence mismatch");
      }

      active.parts.push(bytes);
      active.receivedBytes += bytes.byteLength;
      active.nextIndex += 1;

      if (active.receivedBytes > active.byteLength) {
        throw new Error("omp rpc_chunk sequence exceeds declared byteLength");
      }
      if (active.nextIndex < active.count) { return null; }
      if (active.receivedBytes !== active.byteLength) {
        throw new Error("omp rpc_chunk sequence byteLength mismatch");
      }

      const assembled = active.parts;
      active = null;
      const text = utf8.decode(Buffer.concat(assembled));
      const reassembled = asRecord(parseJson(text));
      if (reassembled === null) { throw new Error("reassembled omp rpc frame must be a JSON object"); }
      return reassembled;
    },
  };
}
