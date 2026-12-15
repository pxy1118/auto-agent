export function wave(pcm, channels = 1, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function resample24k(pcm) {
  const data = Buffer.alloc(Math.floor(pcm.length / 3) * 2);
  for (let index = 0; index < data.length / 2; index++) {
    const position = index * 1.5;
    const left = Math.floor(position);
    const right = Math.min(pcm.length / 2 - 1, left + 1);
    data.writeInt16LE(Math.round(pcm.readInt16LE(left * 2) * (1 - position % 1) +
      pcm.readInt16LE(right * 2) * (position % 1)), index * 2);
  }
  return data;
}
