import {
  AUDIO_HEADER_BYTES,
  SPEECH_RATE,
  type PlaybackReceipt,
  type SentenceKey,
  type TurnKey,
} from '../shared/protocol.js';
import type { AvatarFrame } from '../shared/avatar.js';
import { SpeechEnvelope, silentPose } from './speech-envelope.js';

type Span = { start: number; end: number; offset: number; samples: number };
type Line = SentenceKey & {
  buffers: { start: number; buffer: AudioBuffer }[];
  spans: Span[];
  sources: Set<AudioBufferSourceNode>;
  envelope: SpeechEnvelope;
  received: number;
  played: number;
  checked: number;
  lastReport: number;
  seq: number;
  done: boolean;
  pauseMs: number;
  started: boolean;
  stalled: boolean;
};

export class Player {
  readonly reference: GainNode;
  private key?: TurnKey;
  private readonly lines = new Map<number, Line>();
  private readonly stopping: { line: Line; stopAt: number; deadline: number }[] = [];
  private cursor = 0;
  private held = false;
  private audible = 0;
  private readonly timer = window.setInterval(() => this.tick(), 16);

  constructor(
    private readonly audio: AudioContext,
    private readonly send: (event: PlaybackReceipt) => void,
  ) {
    this.reference = audio.createGain();
    this.reference.connect(audio.destination);
  }

  select(key: TurnKey) {
    if (this.key) this.stop(this.key);
    this.key = key;
  }

  private isCurrent(key: TurnKey) {
    return key.generation === this.key?.generation && key.turnId === this.key.turnId;
  }

  prepare(key: SentenceKey) {
    if (!this.isCurrent(key) || this.lines.has(key.sentenceId)) return;
    this.lines.set(key.sentenceId, {
      turnId: key.turnId,
      generation: key.generation,
      sentenceId: key.sentenceId,
      spans: [],
      buffers: [],
      sources: new Set(),
      envelope: new SpeechEnvelope(),
      received: 0,
      played: 0,
      checked: 0,
      lastReport: 0,
      seq: 0,
      done: false,
      pauseMs: 0,
      started: false,
      stalled: false,
    });
  }

  append(frame: ArrayBuffer) {
    if (frame.byteLength <= AUDIO_HEADER_BYTES || frame.byteLength % 2 !== 0) return;
    const header = new DataView(frame);
    const key = { turnId: header.getUint32(0, true), generation: header.getUint32(4, true) };
    if (!this.isCurrent(key)) return;
    const line = this.lines.get(header.getUint32(8, true));
    if (!line || line.seq !== header.getUint32(12, true) || line.done) return;
    const pcm = new Int16Array(frame, AUDIO_HEADER_BYTES);
    const buffer = this.audio.createBuffer(1, pcm.length, SPEECH_RATE);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm[i] / 32768;
    line.envelope.append(samples);
    const offset = line.received;
    line.buffers.push({ start: offset, buffer });
    line.received += pcm.length;
    line.seq++;
    if (!this.held) this.schedule(line, buffer, offset, 0);
  }

  private schedule(line: Line, buffer: AudioBuffer, offset: number, skip: number) {
    const start = this.cursor > this.audio.currentTime + 0.008 ? this.cursor : this.audio.currentTime + 0.034;
    const samples = buffer.length - skip;
    this.cursor = start + samples / SPEECH_RATE;
    line.spans.push({ start, end: this.cursor, offset: offset + skip, samples });
    line.stalled = false;
    const source = this.audio.createBufferSource();
    source.buffer = buffer;
    source.connect(this.reference);
    line.sources.add(source);
    source.onended = () => {
      line.sources.delete(source);
      source.disconnect();
    };
    source.start(start, skip / SPEECH_RATE);
  }

  control(key: TurnKey, action: 'speech.duck' | 'speech.hold' | 'speech.resume') {
    if (!this.isCurrent(key)) return;
    const now = this.audio.currentTime;
    const gain = this.reference.gain;
    gain.cancelScheduledValues(now);
    gain.setTargetAtTime(action === 'speech.duck' ? 0.2 : 1, now, 0.012);
    if (action === 'speech.hold' && !this.held) {
      this.held = true;
      for (const line of this.lines.values()) {
        // Stop at the render cursor. Suspending the AudioContext would also
        // suspend the microphone and prevent detection of the next words.
        for (const source of line.sources) source.stop(now);
        line.played = this.position(line, now);
        line.spans = [];
        line.checked = 0;
        this.report(line, 'held', line.played);
      }
      this.cursor = 0;
    } else if (action === 'speech.resume' && this.held) {
      this.held = false;
      for (const line of this.lines.values()) {
        for (const { start, buffer } of line.buffers) {
          if (start + buffer.length > line.played)
            this.schedule(line, buffer, start, Math.max(0, line.played - start));
        }
        if (line.played < line.received) this.cursor += line.pauseMs / 1000;
        this.report(line, 'resumed', line.played);
      }
    }
  }

  complete(key: SentenceKey, totalSamples: number, pauseMs = 0) {
    if (!this.isCurrent(key)) return;
    const line = this.lines.get(key.sentenceId);
    if (!line || line.done || totalSamples !== line.received) return;
    line.done = true;
    line.pauseMs = pauseMs;
    if (!this.held) this.cursor += pauseMs / 1000;
  }

  private report(line: Line, phase: PlaybackReceipt['phase'], samples: number) {
    this.send({
      type: 'playback',
      phase,
      turnId: line.turnId,
      generation: line.generation,
      sentenceId: line.sentenceId,
      playedSamples: samples,
    });
  }

  private outputTime() {
    if (this.audio.state !== 'running') return this.audible;
    const stamp = this.audio.getOutputTimestamp?.();
    const age = stamp?.performanceTime ? performance.now() - stamp.performanceTime : Infinity;
    const measured =
      stamp?.contextTime && age >= -2 && age < 90
        ? stamp.contextTime + Math.max(0, age) / 1000
        : this.audio.currentTime - (this.audio.baseLatency + (this.audio.outputLatency || 0.025));
    this.audible = Math.max(this.audible, Math.min(measured, this.audio.currentTime));
    return this.audible;
  }

  private position(line: Line, at: number) {
    while (line.checked < line.spans.length && line.spans[line.checked].end <= at) {
      const span = line.spans[line.checked++];
      line.played = span.offset + span.samples;
    }
    const span = line.spans[line.checked];
    return span && span.start <= at
      ? span.offset + Math.min(span.samples, Math.floor((at - span.start) * SPEECH_RATE))
      : line.played;
  }

  avatarFrame(): AvatarFrame | undefined {
    const at = this.outputTime();
    for (const { line, stopAt } of this.stopping) {
      if (at < stopAt) {
        const frame = this.frameAt(line, at);
        if (frame?.phase === 'playing') return frame;
      }
    }
    let waiting: AvatarFrame | undefined;
    for (const line of this.lines.values()) {
      const frame = this.frameAt(line, at);
      if (frame?.phase === 'playing') return frame;
      waiting ??= frame;
    }
    return waiting;
  }

  private frameAt(line: Line, at: number): AvatarFrame | undefined {
    const played = this.position(line, at);
    const span = line.spans[line.checked];
    const playing = span !== undefined && span.start <= at;
    if (!playing && (!line.started || (line.done && played >= line.received))) return;
    return {
      turnId: line.turnId,
      generation: line.generation,
      sentenceId: line.sentenceId,
      audioMs: (played * 1000) / SPEECH_RATE,
      phase: playing ? 'playing' : 'buffering',
      ...(playing ? line.envelope.at(played) : silentPose),
    };
  }

  private tick() {
    const output = this.outputTime();
    const now = performance.now();
    for (const line of this.lines.values()) {
      if (this.held) continue;
      const samples = this.position(line, output);
      if (samples && !line.started) {
        line.started = true;
        this.report(line, 'started', samples);
        line.lastReport = now;
      }
      if (line.done && line.received && samples === line.received) {
        this.report(line, 'finished', samples);
        this.lines.delete(line.sentenceId);
      } else if (line.started && samples === line.received && !line.stalled && now - line.lastReport > 90) {
        line.stalled = true;
        this.report(line, 'underrun', samples);
      } else if (line.started && now - line.lastReport >= 90) {
        line.lastReport = now;
        this.report(line, 'progress', samples);
      }
    }
    for (let index = this.stopping.length - 1; index >= 0; index--) {
      const { line, stopAt, deadline } = this.stopping[index];
      if (output + 0.006 < stopAt && now < deadline) continue;
      this.report(line, 'stopped', this.position(line, Math.min(stopAt, output)));
      this.stopping.splice(index, 1);
    }
  }

  stop(key: TurnKey) {
    if (!this.isCurrent(key)) return;
    const stopAt = this.audio.currentTime;
    this.held = false;
    this.reference.gain.cancelScheduledValues(stopAt);
    this.reference.gain.setValueAtTime(1, stopAt);
    for (const line of this.lines.values()) {
      for (const source of line.sources) source.stop(stopAt);
      this.stopping.push({ line, stopAt, deadline: performance.now() + 200 });
    }
    this.lines.clear();
    this.key = undefined;
    this.cursor = 0;
    this.tick();
  }

  close() {
    if (this.key) this.stop(this.key);
    clearInterval(this.timer);
    this.reference.disconnect();
  }
}
