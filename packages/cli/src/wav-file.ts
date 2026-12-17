interface WavReader {
  read(buffer: Buffer, offset?: number, length?: number): Promise<{ bytesRead: number }>;
}

export async function readWavBytes(file: WavReader, size: number): Promise<Buffer | null> {
  const audio = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    // oxlint-disable-next-line no-await-in-loop -- Continue short reads at the exact unread offset.
    const { bytesRead } = await file.read(audio, offset, size - offset);
    if (bytesRead === 0) { return null; }
    offset += bytesRead;
  }
  return audio;
}
