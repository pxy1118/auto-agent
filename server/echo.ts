import { MIC_RATE } from '../shared/protocol.js';

// The browser already runs the device AEC. This additional check suppresses
// residual frames that closely match the actual assistant playback reference.
export class PlaybackEcho {
  private readonly ring = new Float32Array(MIC_RATE);
  private readonly near = new Float32Array(MIC_RATE);
  private cursor = 0;
  private lastReference = -MIC_RATE;
  private delay = 0;
  private path?: { first: number; second: number; gain: number; reflectedGain: number; until: number };

  reset() {
    this.cursor = 0;
    this.lastReference = -MIC_RATE;
    this.delay = 0;
    this.path = undefined;
    this.ring.fill(0);
    this.near.fill(0);
  }

  filter(mic: Float32Array, reference?: Int16Array) {
    const start = this.cursor;
    const size = this.ring.length;
    for (let i = 0; i < mic.length; i++) {
      const sample = (reference?.[i] ?? 0) / 32768;
      this.near[this.cursor % size] = mic[i];
      this.ring[this.cursor++ % size] = sample;
      if (Math.abs(sample) > 0.007) this.lastReference = this.cursor;
    }
    if (this.cursor - this.lastReference > MIC_RATE * 0.36) return false;
    const beginning = Math.max(0, this.cursor - 1600);
    const length = this.cursor - beginning;
    let micEnergy = 0, frameEnergy = 0;
    for (let i = 0; i < length; i += 4) micEnergy += this.near[(beginning + i) % size] ** 2;
    for (let i = 0; i < mic.length; i += 4) frameEnergy += mic[i] ** 2;
    if (frameEnergy < 0.002) return false;
    let best = 0, gain = 0;
    const measure = (lag: number) => {
      if (beginning < lag) return;
      const offset = (beginning - lag) % size;
      let product = 0, refEnergy = 0;
      for (let i = 0; i < length; i += 4) {
        const sample = this.ring[(offset + i) % size];
        product += this.near[(beginning + i) % size] * sample;
        refEnergy += sample * sample;
      }
      if (refEnergy < 0.028) return;
      const correlation = Math.abs(product) / Math.sqrt(micEnergy * refEnergy);
      if (correlation > best) {
        best = correlation;
        gain = product / refEnergy;
        this.delay = lag;
      }
    };
    const delay = this.delay;
    for (let lag = Math.max(0, delay - 16); lag <= delay + 16; lag++) measure(lag);
    if (best < 0.61) {
      for (let lag = 0; lag <= MIC_RATE * 0.34; lag += 8) measure(lag);
      const coarse = this.delay;
      for (let lag = Math.max(0, coarse - 7); lag <= coarse + 7; lag++) measure(lag);
    }
    if (best >= 0.53 && Math.abs(gain) <= 2.5) {
      const first = this.delay;
      let fit = { first, second: first, gain, reflectedGain: 0, until: this.cursor + MIC_RATE };
      let quality = best ** 2;
      const minimumImprovement = Math.max(0.001, (1 - quality) * 0.12);
      // Fit a second, short room reflection. Calibrate on the downsampled
      // search window, then apply the estimated path to the original samples.
      for (const shift of [-8, -4, -2, -1, 1, 2, 4, 8]) {
        const second = first + shift;
        if (second < 0 || beginning < second) continue;
        const a = (beginning - first) % size, b = (beginning - second) % size;
        let aa = 0, bb = 0, ab = 0, ax = 0, bx = 0;
        for (let i = 0; i < length; i += 4) {
          const x = this.ring[(a + i) % size], y = this.ring[(b + i) % size];
          const actual = this.near[(beginning + i) % size];
          aa += x * x;
          bb += y * y;
          ab += x * y;
          ax += x * actual;
          bx += y * actual;
        }
        const determinant = aa * bb - ab * ab;
        if (determinant < aa * bb * 0.04 || determinant < 1e-6) continue;
        const main = (bb * ax - ab * bx) / determinant;
        const reflection = (aa * bx - ab * ax) / determinant;
        const explained = (main * ax + reflection * bx) / micEnergy;
        if (explained <= quality + minimumImprovement || Math.abs(main) + Math.abs(reflection) > 2.5) continue;
        quality = explained;
        fit = { ...fit, second, gain: main, reflectedGain: reflection };
      }
      if (quality >= 0.50) this.path = fit;
      if (quality >= 0.50 || !this.path || this.cursor >= this.path.until) {
        return this.subtract(mic, start, fit, frameEnergy);
      }
    }
    if (this.path && this.cursor < this.path.until) {
      const { first, second, gain, reflectedGain } = this.path;
      const a = (start - first) % size, b = (start - second) % size;
      let product = 0, energy = 0;
      for (let i = 0; i < mic.length; i += 4) {
        const reference = this.ring[(a + i) % size] * gain + this.ring[(b + i) % size] * reflectedGain;
        product += reference * mic[i];
        energy += reference * reference;
      }
      // Keep the learned echo path during double talk if the reference still
      // explains energy in this frame. Independent mic speech passes through.
      if (energy > 0.002 && product > 0.47 * energy) {
        return this.subtract(mic, start, this.path, frameEnergy);
      }
    }
    return false;
  }

  private subtract(mic: Float32Array, start: number, path: NonNullable<PlaybackEcho['path']>, energy: number) {
    const size = this.ring.length;
    const first = (start - path.first) % size;
    const second = (start - path.second) % size;
    let residual = 0;
    for (let i = 0; i < mic.length; i++) {
      mic[i] -= this.ring[(first + i) % size] * path.gain + this.ring[(second + i) % size] * path.reflectedGain;
      if (i % 4 === 0) residual += mic[i] ** 2;
    }
    // A strong residual after fitting both paths is evidence of double talk,
    // even when the speaker is much louder than the nearby voice.
    const echoDominant = residual <= energy * 0.17 &&
      (residual <= (mic.length / 4) * 0.009 ** 2 || residual <= energy * 0.035);
    // Tiny, correlated playback remnants can still look like short words to
    // the recognizer. Leave stronger independent speech in the cleaned frame.
    if (echoDominant && residual <= (mic.length / 4) * 0.008 ** 2) mic.fill(0);
    return echoDominant;
  }
}
