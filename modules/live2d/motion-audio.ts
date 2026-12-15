import { SpeechEnvelope } from '../../client/speech-envelope.js';
import { SPEECH_RATE } from '../../shared/protocol.js';

const size = 1024;
const boundaries = [1, 3, 6, 12, 24, 48, 96, 192, 512];
const zero = Array<number>(12).fill(0);

// The upstream continuous head consumes the eight log spectrum bands in speech/features.py.
function bands(samples: readonly number[]) {
  const real = new Float64Array(size);
  const imaginary = new Float64Array(size);
  for (let i = 0, j = 0; i < size; i++) {
    if (i < samples.length && samples.length > 1) {
      real[j] = samples[i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (samples.length - 1)));
    }
    let bit = size >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j ^= bit;
  }
  for (let length = 2; length <= size; length *= 2) {
    const half = length / 2;
    for (let index = 0; index < half; index++) {
      const angle = -2 * Math.PI * index / length;
      const cosine = Math.cos(angle), sine = Math.sin(angle);
      for (let left = index; left < size; left += length) {
        const right = left + half;
        const re = real[right] * cosine - imaginary[right] * sine;
        const im = real[right] * sine + imaginary[right] * cosine;
        real[right] = real[left] - re;
        imaginary[right] = imaginary[left] - im;
        real[left] += re;
        imaginary[left] += im;
      }
    }
  }
  return boundaries.slice(0, -1).map((start, i) => {
    const end = boundaries[i + 1];
    let sum = 0;
    for (let bin = start; bin < end; bin++) sum += Math.hypot(real[bin], imaginary[bin]);
    return Math.log1p(sum / (end - start)) / 4;
  });
}

export class MotionAudio {
  private readonly samples: number[] = [];
  private readonly envelope = new SpeechEnvelope();
  private readonly features = new Map<number, number[]>();

  append(pcm: Buffer) {
    const waveform = new Float32Array(pcm.length / 2);
    for (let i = 0; i < waveform.length; i++) waveform[i] = pcm.readInt16LE(i * 2) / 32768;
    this.samples.push(...waveform);
    this.envelope.append(waveform);
  }

  window(fromMs: number) {
    const audio: number[][] = [], audio_mask: number[] = [];
    for (let i = 0; i < 24; i++) {
      const frame = Math.floor((fromMs + i * 50) / 50);
      const at = frame * SPEECH_RATE / 20;
      const available = at >= 0 && at <= this.samples.length;
      audio_mask.push(available ? 1 : 0);
      audio.push(available ? this.feature(frame, at) : zero);
    }
    return { audio, audio_mask };
  }

  private feature(frame: number, at: number) {
    const cached = this.features.get(frame);
    if (cached) return cached;
    const recent = this.samples.slice(Math.max(0, at - .04 * SPEECH_RATE), at);
    const powerWindow = recent.slice(-.03 * SPEECH_RATE);
    const rms = Math.sqrt(powerWindow.reduce((sum, sample) => sum + sample ** 2, 0) / Math.max(1, powerWindow.length));
    const { energy, beat, mouth } = this.envelope.at(at);
    const value = [...bands(recent), energy, beat, Number(mouth > .85 * .1 ** .65), rms];
    this.features.set(frame, value);
    return value;
  }
}
