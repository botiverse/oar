import { expect, test } from "vitest";
import { pcm16WavDataBytes } from "../../packages/oar/src/runtimes/dsh/wav.js";
import pcm16Wav from "../fixtures/wav.js";

test("a complete 16 kHz mono PCM16 WAV reports its data size", () => {
  expect(pcm16WavDataBytes(pcm16Wav(20))).toBe(20);
});

test.each([
  { name: "not RIFF", offset: 0, value: 0 },
  { name: "stereo", offset: 22, value: 2 },
  { name: "wrong sample rate", offset: 24, value: 8000 },
  { name: "wrong byte rate", offset: 28, value: 16_000 },
  { name: "wrong block alignment", offset: 32, value: 4 },
  { name: "8-bit samples", offset: 34, value: 8 },
])("invalid audio is rejected before native transcription: $name", ({ offset, value }) => {
  const wav = pcm16Wav();
  new DataView(wav.buffer).setUint16(offset, value, true);
  expect(pcm16WavDataBytes(wav)).toBeNull();
});

test("a truncated RIFF recording is rejected", () => {
  expect(pcm16WavDataBytes(pcm16Wav().subarray(0, 50))).toBeNull();
});

test("a data chunk before its format is rejected", () => {
  const wav = pcm16Wav();
  wav.set([100, 97, 116, 97], 12);
  expect(pcm16WavDataBytes(wav)).toBeNull();
});

test("an extended fmt chunk is not canonical WAV", () => {
  const wav = pcm16Wav();
  new DataView(wav.buffer).setUint32(16, 18, true);
  expect(pcm16WavDataBytes(wav)).toBeNull();
});

test("an extra chunk before data is not canonical WAV", () => {
  const source = pcm16Wav();
  const wav = new Uint8Array(source.length + 8);
  wav.set(source.subarray(0, 36), 0);
  wav.set([74, 85, 78, 75, 0, 0, 0, 0], 36);
  wav.set(source.subarray(36), 44);
  new DataView(wav.buffer).setUint32(4, source.length + 8 - 8, true);
  expect(pcm16WavDataBytes(wav)).toBeNull();
});

test("a non-Uint8Array JavaScript value is invalid audio", () => {
  expect(pcm16WavDataBytes(pcm16Wav().buffer)).toBeNull();
});
