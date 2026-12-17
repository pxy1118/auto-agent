import { setTimeout as sleep } from 'node:timers/promises';
import {
  SPEECH_RATE,
  type ConversationEvent,
  type PlaybackReceipt,
  type SentenceKey,
  type TurnKey,
} from '../shared/protocol.js';
import type { Synthesizer } from './breeze.js';
import { SpeechPacing } from './speech-pacing.js';
import { PlaybackLedger, type Clip as Line } from './playback-ledger.js';
import type { HeardTurn } from './dialogue-policy.js';
import type { ActingSample } from '../shared/acting.js';
import type { ActingTurn } from '../modules/live2d/performance.js';

export type Publish = (event: ConversationEvent) => void;
export type SendPcm = (line: SentenceKey, seq: number, pcm: Buffer) => void;

export class Presentation {
  readonly ledger: PlaybackLedger;
  private get lines() {
    return this.ledger.lines;
  }
  private paused = false;
  hold(value: boolean) {
    this.paused = value;
    this.lastProgress = performance.now();
  }
  private lastProgress = performance.now();

  constructor(
    private readonly key: TurnKey,
    history: HeardTurn,
    private readonly synth: Synthesizer,
    private readonly signal: AbortSignal,
    private readonly publish: Publish,
    private readonly sendPcm: SendPcm,
    private readonly acting?: ActingTurn,
    decode?: ConstructorParameters<typeof PlaybackLedger>[2],
  ) {
    this.ledger = new PlaybackLedger(key, history, decode);
  }

  get audible() {
    return this.lines.some(line => line.started || line.played > 0);
  }
  get reference() {
    return this.ledger.reference;
  }
  get questionInProgress() {
    const line = this.lines.findLast(l => l.started && !l.stopped);
    return line?.started && line.audioDone && line.played >= line.sent * 0.72 ? line.text : '';
  }
  get awaitsStop() {
    return this.lines.some(line => line.sent > 0 && !line.finished && !line.stopped);
  }

  receipt(receipt: PlaybackReceipt) {
    const line = this.lines[receipt.sentenceId - 1];
    if (!line || line.finished || line.stopped) return;
    const { phase } = receipt;
    const heard = Math.min(receipt.playedSamples, line.sent);
    if (heard > line.played) this.lastProgress = performance.now();
    line.played = Math.max(line.played, heard);
    if (phase === 'started' || line.played > 0) line.started = true;
    const complete = line.audioDone && line.sent > 0 && line.played === line.sent;
    if (phase === 'finished' && !complete) return;
    if ((complete && phase === 'finished') || phase === 'stopped') this.ledger.finish(line, complete);
    if (line.finished || line.stopped) this.acting?.finish(line.sentenceId);
    this.publish({
      ...this.key,
      sentenceId: line.sentenceId,
      type: 'playback',
      phase,
      playedSamples: line.played,
      audioMs: this.milliseconds(line),
    });
  }

  private milliseconds(line: Line) {
    return Math.round((line.played * 1000) / SPEECH_RATE);
  }

  act(sample: ActingSample) {
    const line = this.lines[sample.sentenceId - 1];
    if (!line?.started || line.finished || line.stopped || sample.audioMs > (1000 * line.sent) / SPEECH_RATE + 80)
      return;
    this.acting?.sample(sample);
  }

  private async waitWhile(check: () => boolean) {
    while (check()) {
      if (!this.paused && performance.now() - this.lastProgress > 8000)
        throw Error('浏览器播放没有继续，请检查音频输出。');
      await sleep(35, undefined, { signal: this.signal });
    }
    this.signal.throwIfAborted();
  }

  async canWrite() {
    await this.waitWhile(() => {
      if (this.paused) return true;
      const queued = this.lines.filter(line => !line.finished&&!line.stopped);
      if (queued.length >= 2) return true;
      const next = queued[0];
      if (!next) return false;
      const estimate = next.audioDone ? 0 : next.text.length / 4.4;
      const remaining = Math.max(estimate, next.sent / SPEECH_RATE) - next.played / SPEECH_RATE;
      return !next.started || remaining > 1.05;
    });
  }

  async say(text: string, kind: 'setup' | 'answer' | 'direct') {
    await this.canWrite();
    const line: Line = {
      ...this.key,
      sentenceId: this.lines.length + 1,
      text,
      chunks: [],
      sent: 0,
      played: 0,
      audioDone: false,
      started: false,
      finished: false,
      stopped: false,
    };
    const key = { ...this.key, sentenceId: line.sentenceId };
    this.lines.push(line);
    this.lastProgress = performance.now();
    this.publish({ ...key, type: 'sentence.ready', text, kind });
    const acting = this.acting?.prepare(key, text);
    let seq = 0;
    const pacing = new SpeechPacing(text);
    for await (const pcm of pacing.stream(this.synth.speech(text, this.signal))) {
      if (!seq && acting) await Promise.race([acting.ready, sleep(160, undefined, { signal: this.signal })]);
      this.signal.throwIfAborted();
      if (!seq) this.publish({ ...key, type: 'audio.first' });
      if (line.sent < 192000) line.chunks.push(pcm);
      line.sent += pcm.length / 2;
      acting?.audio.append(pcm);
      this.sendPcm(key, seq++, pcm);
    }
    if (!line.sent) throw Error('Breeze 返回了空音频。');
    line.audioDone = true;
    this.publish({ ...key, type: 'audio.end', totalSamples: line.sent, pauseMs: pacing.pauseMs });
  }

  async retract() {
    if(!this.awaitsStop)return;
    this.publish({...this.key,type:'speech.retract'});
    // The client reports the actual position at which its audio clock stopped.
    await this.waitWhile(()=>this.awaitsStop);
  }

  drain() {
    return this.waitWhile(() => this.lines.some(line => !line.finished&&!line.stopped));
  }
}
