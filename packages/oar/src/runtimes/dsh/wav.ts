function ascii(wav: Uint8Array, offset: number): string {
  return String.fromCodePoint(...wav.subarray(offset, offset + 4));
}

export function pcm16WavDataBytes(wav: unknown): number | null {
  if (!(wav instanceof Uint8Array) || wav.byteLength < 46 || ascii(wav, 0) !== "RIFF" || ascii(wav, 8) !== "WAVE"
    || ascii(wav, 12) !== "fmt " || ascii(wav, 36) !== "data") { return null; }
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const dataBytes = wav.byteLength - 44;
  return view.getUint32(4, true) === dataBytes + 36
    && view.getUint32(16, true) === 16
    && view.getUint16(20, true) === 1
    && view.getUint16(22, true) === 1
    && view.getUint32(24, true) === 16_000
    && view.getUint32(28, true) === 32_000
    && view.getUint16(32, true) === 2
    && view.getUint16(34, true) === 16
    && view.getUint32(40, true) === dataBytes
    && dataBytes % 2 === 0 ? dataBytes : null;
}
