import { SPEECH_RATE } from '../shared/protocol.js';

const frameBytes = SPEECH_RATE / 100 * 2; // 10 ms, mono PCM16
const fadeSamples = SPEECH_RATE * 0.003;

function quiet(frame: Buffer) {
  let power = 0;
  for (let i = 0; i < frame.length; i += 2) power += frame.readInt16LE(i) ** 2;
  return power < 104 ** 2 * (frame.length / 2); // -50 dBFS RMS
}

function fade(pcm: Buffer, end: boolean) {
  const count = Math.min(fadeSamples, pcm.length / 2);
  for (let i = 0; i < count; i++) {
    const offset = end ? pcm.length - 2 * (i + 1) : 2 * i;
    pcm.writeInt16LE(Math.round(pcm.readInt16LE(offset) * i / count), offset);
  }
}

/** One instance per utterance. Never gate silence inside a spoken phrase. */
export class SpeechPacing {
  private readonly minimum: number;
  private readonly maximum: number;
  private tailMs = 0;

  constructor(text: string) {
    const clause = /[，,、：:；;]$/u.test(text.trimEnd());
    this.minimum = clause ? 90 : /[？！?!]$/u.test(text.trimEnd()) ? 230 : 190;
    this.maximum = clause ? 150 : 270;
  }

  // Reserve only the missing time on the player's clock, outside the heard
  // samples. A late next sentence or a new turn needs no extra silence.
  get pauseMs() {
    return Math.max(0, this.minimum - this.tailMs);
  }

  async *stream(source: AsyncIterable<Buffer>) {
    let partial = Buffer.alloc(0);
    let started = false;
    let held: Buffer[] = [];
    let last = Buffer.alloc(0);
    for await (const chunk of source) {
      const data = partial.length ? Buffer.concat([partial, chunk]) : chunk;
      const length = data.length - data.length % frameBytes;
      partial = data.subarray(length);
      const first = !started;
      const ready: Buffer[] = [];
      for (let i = 0; i < length; i += frameBytes) {
        const frame = data.subarray(i, i + frameBytes);
        if (quiet(frame)) {
          this.tailMs += 10;
          if (!started || this.tailMs > this.maximum) {
            held.push(frame);
            continue;
          }
        } else {
          // Keep 60 ms before onset for soft consonants. If speech returns
          // after a long pause, restore every withheld internal frame.
          if (held.length) {
            ready.push(...(started ? held : held.slice(-6)));
            held = [];
          }
          started = true;
          this.tailMs = 0;
        }
        ready.push(frame);
      }
      if (!ready.length) continue;
      const pcm = Buffer.concat([last, ...ready]);
      if (first) fade(pcm, false);
      // Retain just the final frame for a de-click fade at end of stream.
      last = pcm.subarray(-frameBytes);
      for (let i = 0; i < pcm.length - frameBytes; i += 8 * frameBytes)
        yield pcm.subarray(i, Math.min(i + 8 * frameBytes, pcm.length - frameBytes));
    }
    const voicedEnd = partial.length && !quiet(partial);
    const end = Buffer.concat([last, ...(!started || voicedEnd ? held : []), partial]);
    if (voicedEnd) this.tailMs = 0;
    if (started) fade(end, true);
    if (end.length) yield end;
  }
}
