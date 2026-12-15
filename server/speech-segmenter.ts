import { clean } from './dialogue-policy.js';
import { MIC_FRAME_MS, MIC_RATE } from '../shared/protocol.js';

const frames = 8000 / MIC_FRAME_MS;
const overlap = 1000 / MIC_FRAME_MS;
const width = (MIC_FRAME_MS * MIC_RATE) / 1000;
export type Window = { from: number; through: number; seal: boolean; retry: boolean };

export function repetitive(text: string) {
  return /(.{3,32})\1{3,}|(.)\2{7,}/u.test(clean(text));
}

// Nano can revise the first few syllables (especially at a rolling cut).
// Keep the shrink guard and compare the whole shared span before rejecting it.
function conflicts(previous: string, current: string) {
  if (previous.length < 8) return false;
  if (current.length < previous.length * 0.67) return true;
  const common = new Uint16Array(previous.length + 1);
  for (const ch of current) {
    let diagonal = 0;
    for (let j = 1; j <= previous.length; j++) {
      const up = common[j];
      common[j] = previous[j - 1] === ch ? diagonal + 1 : Math.max(common[j - 1], up);
      diagonal = up;
    }
  }
  return common[previous.length] < previous.length * 0.65;
}

// Keep offsets in the original transcript. Compare only a short region shared
// by adjacent audio windows; identical phrases elsewhere are intentional.
export function stitch(left: string, right: string) {
  if (!left) return { text: right, aligned: true };
  const a = clean(left).slice(-18);
  const b = clean(right).slice(0, 18);
  let match = 0,
    at = 0;
  for (let i = 0; i <= Math.min(a.length, 3); i++) {
    for (let j = 0; j <= Math.min(b.length, 3); j++) {
      for (let n = Math.min(a.length - i, b.length - j); n > match; n--) {
        if (a.slice(a.length - i - n, a.length - i) === b.slice(j, j + n) && (n >= 2 || (!i && !j))) {
          match = n;
          at = j + n;
          break;
        }
      }
    }
  }
  if (!match) return { text: left + right, aligned: false };
  let cut = 0;
  while (cut < right.length && clean(right.slice(0, cut)).length < at) cut++;
  const rest = right.slice(cut);
  return { text: left + (/[，,。！!？?]$/u.test(left) ? rest.replace(/^[，,。！!？?]+/u, '') : rest), aligned: true };
}

// Frame indices are absolute within one microphone session. An ASR window
// can be sealed many times without ever issuing a conversation final.
export class SpeechSegmenter {
  private audio: Float32Array[];
  private prefix = '';
  private last = '';
  private boundary = 0;
  private retry?: Window;
  private bad = false;
  private lost = false;
  private reason?: string;
  private terminal?: string;
  get diagnostics() {
    return this.terminal ?? this.reason;
  }
  through: number;
  text = '';
  revision = 0;
  constructor(
    private from: number,
    lead: Float32Array[],
  ) {
    this.audio = lead;
    this.through = from - 1;
  }

  get unreliable() {
    return this.lost || this.bad;
  }
  get rolling() {
    return !!this.prefix;
  }

  // Keep 60 ms before the first audible frame and drop the VAD's trailing hangover. This
  // read-only second pass must not move the streaming window or its prefix.
  shortClip(lastContentFrame: number) {
    const count = lastContentFrame - this.from + 1;
    if (this.rolling || this.unreliable || count < 5 || count > 2000 / MIC_FRAME_MS || count > this.audio.length)
      return;
    let first = 0;
    while (first < count && this.audio[first].reduce((sum, x) => sum + x * x, 0) < width * 0.006 ** 2) first++;
    if (first === count) return;
    const start = Math.max(0, first - 3);
    const pcm = new Float32Array((count - start) * width);
    for (let i = start; i < count; i++) pcm.set(this.audio[i], (i - start) * width);
    return pcm;
  }

  append(frame: number, samples: Float32Array, quietFrames: number) {
    this.audio.push(samples);
    if (quietFrames === 7 && frame - this.from >= 240 && frame - this.from < frames && frame > this.through) {
      this.boundary = frame;
    }
    // An overloaded decoder must not retain unlimited microphone data.
    if (this.audio.length > frames * 3) {
      this.lost = true;
      this.terminal = 'audio-overflow';
      this.audio.splice(0, frames);
      this.from += frames;
      this.through = this.from - 1;
      this.retry = undefined;
      this.boundary = 0;
    }
  }

  next(head: number, refresh: boolean) {
    let window = this.retry;
    this.retry = undefined;
    if (!window) {
      if (head <= this.through) return;
      const end = this.boundary > this.through ? this.boundary : this.from + frames - 1;
      if (!refresh && head < end) return;
      window = { from: this.from, through: Math.min(head, end), seal: head >= end, retry: false };
    }
    const count = window.through - window.from + 1;
    // A second pass shifts the left context and supplies a clean tail.
    const offset = window.retry && count > 100 ? 4 : 0;
    const samples = new Float32Array((count + (window.retry && !offset ? Math.min(4, frames - count) : 0)) * width);
    for (let i = offset; i < count; i++) samples.set(this.audio[i], (i - offset) * width);
    return { window, samples };
  }

  accept(window: Window, raw: string) {
    if (window.from !== this.from) return;
    const next = raw.trim();
    const a = clean(this.last),
      b = clean(next);
    const length = window.through - window.from + 1;
    const merged = stitch(this.prefix, next);
    const tooLong = b.length > length * 0.42 + 15;
    const conflict = !tooLong && conflicts(a, b);
    const invalid =
      tooLong ||
      repetitive(next) ||
      (length > 90 && !b) ||
      conflict ||
      (!!this.prefix && !merged.aligned && length > overlap);
    if (invalid && !window.retry) {
      this.retry = { ...window, retry: true };
      return;
    }
    this.through = window.through;
    this.bad = invalid;
    this.reason = invalid
      ? [
          window.from,
          window.through,
          a.length,
          b.length,
          conflict ? 'revision' : !merged.aligned ? 'overlap' : 'length',
        ].join('/')
      : undefined;
    if (!invalid && (merged.aligned || !this.prefix)) {
      if (this.text !== merged.text) this.revision++;
      this.last = next;
      this.text = merged.text;
    }
    if (!window.seal) return;
    this.lost ||= invalid;
    if (invalid) this.terminal = this.reason;
    this.prefix = this.text;
    this.last = '';
    this.boundary = 0;
    this.audio.splice(0, length - overlap);
    this.from = this.through + 1 - overlap;
    if (this.prefix.length > 4000) {
      this.lost = true;
      this.prefix = this.text = this.prefix.slice(0, 4000);
    }
  }
}
