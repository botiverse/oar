/* oxlint-disable eslint/max-statements -- A WAV header writes each required field explicitly. */
export default function pcm16Wav(dataBytes = 20): Uint8Array {
  const wav = new Uint8Array(44 + dataBytes).fill(42);
  const view = new DataView(wav.buffer);
  wav.set([82, 73, 70, 70], 0);
  view.setUint32(4, 36 + dataBytes, true);
  wav.set([87, 65, 86, 69], 8);
  wav.set([102, 109, 116, 32], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  wav.set([100, 97, 116, 97], 36);
  view.setUint32(40, dataBytes, true);
  return wav;
}
