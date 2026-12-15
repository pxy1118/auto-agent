import { SPEECH_RATE } from '../shared/protocol.js';
import type { SpeechPose } from '../shared/avatar.js';

const hz = 60;
const step = SPEECH_RATE / hz;
const dt = 1 / hz;
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const blend = (from: number, to: number, amount: number) => from + (to - from) * amount;
export const silentPose: SpeechPose = { mouth: 0, energy: 0, beat: 0, bodyBeat: 0 };

/** Causal RMS and emphasis from the PCM sent to the speaker, independent of packet boundaries. */
export class SpeechEnvelope {
  private readonly window = new Float64Array(Math.round(0.03 * SPEECH_RATE));
  private readonly frames = [{ mouth: 0, energy: 0, beat: 0 }];
  private samples = 0;
  private power = 0;
  private reference = .06;
  private lastBeat = -1;

  append(samples: Float32Array) {
    for (const sample of samples) {
      const index = this.samples % this.window.length;
      const next = sample * sample;
      this.power += next - this.window[index];
      this.window[index] = next;
      this.samples++;
      if (this.samples % step === 0) this.pushFrame();
    }
  }

  private pushFrame() {
    const previous = this.frames[this.frames.length - 1];
    const rms = Math.sqrt(Math.max(0, this.power) / Math.min(this.samples, this.window.length));
    this.reference = Math.max(.04, this.reference * .997, rms * .9);
    const target = clamp((rms - .006) / (this.reference - .006));
    const energy = blend(previous.energy, target, 1 - Math.exp(-dt / .14));
    const time = this.samples / SPEECH_RATE;
    let beat = previous.beat;
    if (target > Math.max(.3, previous.energy + .17) && time - this.lastBeat >= .55) {
      beat = target;
      this.lastBeat = time;
    }
    const open = .85 * target ** .65;
    const mouth = blend(previous.mouth, open, 1 - Math.exp(-dt / (open > previous.mouth ? .025 : .055)));
    this.frames.push({ energy, mouth, beat: beat * Math.exp(-dt / .15) });
  }

  at(samples: number): SpeechPose {
    const position = Math.max(0, samples) / step;
    const index = Math.min(this.frames.length - 1, Math.floor(position));
    const before = this.frames[index];
    const next = this.frames[index + 1] ?? before;
    const fraction = position - Math.floor(position);
    const bodyIndex = Math.max(0, index - Math.round(.09 * hz));
    return { mouth: blend(before.mouth, next.mouth, fraction), energy: blend(before.energy, next.energy, fraction),
      beat: blend(before.beat, next.beat, fraction), bodyBeat: this.frames[bodyIndex].beat };
  }
}
