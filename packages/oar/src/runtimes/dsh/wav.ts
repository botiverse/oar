function ascii(wav: Uint8Array, offset: number): string {
  return String.fromCodePoint(...wav.subarray(offset, offset + 4));
}

export function pcm16WavDataBytes(wav: Uint8Array): number | null {
  if (wav.byteLength < 44 || ascii(wav, 0) !== "RIFF" || ascii(wav, 8) !== "WAVE") { return null; }
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  if (view.getUint32(4, true) + 8 !== wav.byteLength) { return null; }
  let offset = 12;
  let validFormat = false;
  while (offset + 8 <= wav.byteLength) {
    const kind = ascii(wav, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size;
    if (end > wav.byteLength) { return null; }
    if (kind === "fmt ") {
      validFormat = size >= 16
        && view.getUint16(start, true) === 1
        && view.getUint16(start + 2, true) === 1
        && view.getUint32(start + 4, true) === 16_000
        && view.getUint32(start + 8, true) === 32_000
        && view.getUint16(start + 12, true) === 2
        && view.getUint16(start + 14, true) === 16;
    }
    if (kind === "data") { return validFormat && size > 0 && size % 2 === 0 ? size : null; }
    offset = end + (size % 2);
  }
  return null;
}
