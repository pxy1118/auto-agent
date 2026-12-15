import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import FFT from 'fft.js';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import { MIC_RATE, MIC_FRAME_MS } from '../shared/protocol.js';

// FunASR speech_fsmn_vad_zh-cn-16k-common-onnx, WavFrontendOnline.
// Kaldi log filterbanks: 25 ms Hamming, 10 ms stride, no dither.
const hop = 160, width = 400, fftSize = 512, bands = 80;
const hamming = Float32Array.from({ length: width }, (_, i) => 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (width - 1)));
const mel = (hz: number) => 1127 * Math.log1p(hz / 700);
const melStep = (mel(8000) - mel(20)) / (bands + 1);
const filters = Array.from({ length: bands }, (_, band) => {
  const bins: [number, number][] = [];
  for (let k = 1; k < fftSize / 2; k++) {
    const pos = (mel(k * MIC_RATE / fftSize) - mel(20)) / melStep;
    const weight = 1 - Math.abs(pos - band - 1);
    if (weight > 0) bins.push([k, weight]);
  }
  return bins;
});

class Frontend {
  private fft = new FFT(fftSize);
  private input = new Float32Array(fftSize);
  private spectrum = new Float32Array(fftSize * 2);
  private power = new Float32Array(fftSize / 2);
  private pcm = new Float32Array(0);
  private history: Float32Array[] = [];
  private shift: Float32Array;
  private scale: Float32Array;

  constructor(path: string) {
    const cmvn = readFileSync(path, 'utf8');
    const vector = (tag: string) => {
      const raw = new RegExp('<' + tag + '>[^[]*\\[([^\\]]+)\\]').exec(cmvn);
      const data = Float32Array.from(raw?.[1].trim().split(/\s+/) ?? [], Number);
      if (data.length !== 400 || !data.every(Number.isFinite)) throw Error('FSMN-VAD am.mvn 格式错误');
      return data;
    };
    this.shift = vector('AddShift');
    this.scale = vector('Rescale');
  }

  reset() {
    this.pcm = new Float32Array(0);
    this.history = [];
  }

  private bank(pcm: Float32Array) {
    let sum = 0;
    for (const value of pcm) sum += value;
    const mean = sum / width;
    for (let i = 0; i < width; i++) {
      const prev = pcm[Math.max(0, i - 1)] - mean;
      this.input[i] = (pcm[i] - mean - 0.97 * prev) * 32768 * hamming[i];
    }
    this.fft.realTransform(this.spectrum, this.input);
    for (let i = 0; i < this.power.length; i++)
      this.power[i] = this.spectrum[2 * i] ** 2 + this.spectrum[2 * i + 1] ** 2;
    return Float32Array.from(filters, bins => {
      let energy = 0;
      for (const [k, weight] of bins) energy += weight * this.power[k];
      return Math.log(Math.max(2 ** -23, energy));
    });
  }

  push(samples: Float32Array) {
    if (MIC_RATE !== 16000 || MIC_FRAME_MS !== 20 || samples.length !== 2 * hop)
      throw Error('FSMN-VAD 需要 16 kHz、20 ms 单声道输入');
    const pcm = new Float32Array(this.pcm.length + samples.length);
    pcm.set(this.pcm);
    pcm.set(samples, this.pcm.length);
    let offset = 0;
    for (; offset + width <= pcm.length; offset += hop) {
      const bank = this.bank(pcm.subarray(offset, offset + width));
      if (!this.history.length) this.history.push(bank, bank);
      this.history.push(bank);
    }
    this.pcm = pcm.slice(offset);
    // Stack two left and two right context frames. After a 40 ms warmup
    // exactly two feature vectors are available for each microphone packet.
    if (this.history.length < 6) return;
    const data = new Float32Array(800);
    for (let t = 0; t < 2; t++) {
      for (let j = 0; j < 400; j++)
        data[t * 400 + j] = (this.history[t + Math.floor(j / bands)][j % bands] + this.shift[j]) * this.scale[j];
    }
    this.history.splice(0, 2);
    return data;
  }
}

export class FsmnVad {
  private window: number[] = [];
  private speaking = false;
  private cache: Record<string, Tensor> = {};
  private constructor(private model: InferenceSession, private frontend: Frontend) {
    this.reset();
  }

  static async open(path: string) {
    const frontend = new Frontend(join(dirname(path), 'am.mvn'));
    const model = await InferenceSession.create(path, { intraOpNumThreads: 1, interOpNumThreads: 1 });
    if (!model.inputNames.includes('in_cache3') || !model.outputNames.includes('logits'))
      throw Error('需要 FunASR FSMN-VAD 流式 ONNX 权重');
    return new FsmnVad(model, frontend);
  }

  reset() {
    this.window = [];
    this.speaking = false;
    this.frontend.reset();
    for (let i = 0; i < 4; i++)
      this.cache['in_cache' + i] = new Tensor('float32', new Float32Array(128 * 19), [1, 128, 19, 1]);
  }

  async accept(samples: Float32Array) {
    const data = this.frontend.push(samples);
    if (!data) return;
    const result = await this.model.run({ ...this.cache, speech: new Tensor('float32', data, [1, 2, 400]) });
    for (let i = 0; i < 4; i++) this.cache['in_cache' + i] = result['out_cache' + i];
    const scores = result.logits.data as Float32Array;
    // Class 0 is silence. Require a stronger onset than FunASR's default
    // margin of 0.6, then keep its normal sensitivity for quieter syllables.
    const limit = this.speaking ? 0.2 : 0.075;
    const votes = Number(scores[0] <= limit) + Number(scores[248] <= limit);
    // Require 150 ms of speech in 200 ms to start, 150 ms of non-speech
    // to release. Dialogue policy separately decides when to end the turn.
    this.window.push(votes);
    if (this.window.length > 10) this.window.shift();
    const total = this.window.reduce((a, b) => a + b, 0);
    this.speaking = this.speaking ? total > 5 : total >= 15;
    return { speaking: this.speaking, votes };
  }
}
