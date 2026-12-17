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
