import { randomUUID } from 'node:crypto';
import { sensitive } from '../character/memory-policy.js';
import type { ActingSample, ActingTrack } from '../../shared/acting.js';
import type { ConversationEvent, SentenceKey, TurnKey } from '../../shared/protocol.js';
import type { HeardTurn } from '../../server/dialogue-policy.js';
import { MotionAudio } from './motion-audio.js';
import type { ActingWorker } from './worker.js';
import { readScore, type SemanticPlanner } from '../../shared/semantic-acting.js';

export type ActingLine = {
  id: SentenceKey;
  audio: MotionAudio;
  featureId?: string;
  clause: number;
  planned: boolean;
  lastMotion: number;
  planning?: AbortController;
};
type Prefill = { clauses: Array<{ clause: number; text: string; start_fraction: number; feature_id: string }>; affect_timeline: unknown };

/** Seconds on the native arm clock. Never announce a requested but rejected gesture. */
export function motionPhase(reach:ActingSample['reach'], offsetMs:number) {
  return reach && reach.elapsedMs + offsetMs < reach.durationMs
    ? [reach.elapsedMs/1000, reach.durationMs/1000, 1, offsetMs/1000]
    : [0, 3.4, 0, offsetMs/1000];
}

export class ActingTurn {
  private readonly sessionId = randomUUID().replaceAll('-', '');
  private readonly lines = new Map<number, ActingLine>();
  private context: string;
  private emotionContext: string;
  private inFlight = false;
  private playing = 0;
  private budget = 2;
  private previous = '';
  private prior?: string;

  constructor(private readonly worker: ActingWorker, private readonly turn: TurnKey, user: string, history: readonly HeardTurn[],
    private readonly signal: AbortSignal, private readonly publish: (event: ConversationEvent) => void,
    private readonly choreograph?: SemanticPlanner) {
    this.context = [...history.slice(-3).flatMap(item => [item.user, ...item.assistant]), user].join('\n').slice(-1100);
    this.emotionContext = user.slice(-360);
    const prior = history.at(-1);
    if (prior && !prior.interrupted) this.prior = [prior.user.slice(-100),prior.assistant.join('').slice(-120)].join('\n');
  }

  forgetContext() {
    this.stopPlanning();
    this.prior=undefined;
    this.context=this.emotionContext='';
  }

  stopPlanning() {
    this.budget = 0;
    for (const line of this.lines.values()) line.planning?.abort();
  }

  private async planSpeech(line:ActingLine, text:string, previous:string, task:AbortController) {
    const signal = AbortSignal.any([this.signal, task.signal, AbortSignal.timeout(2600)]);
    const current = () => !this.signal.aborted && !task.signal.aborted &&
      this.lines.get(line.id.sentenceId) === line && line.id.sentenceId >= this.playing;
    let received = false;
    try {
      const raw = await this.choreograph!({user:this.emotionContext,text,previous,context:this.prior},signal);
      signal.throwIfAborted();
      received = true;
      const beats = readScore(raw,text);
      if (current()) this.publish({...line.id,type:'avatar.score',beats});
    } catch (error) {
      // An empty result releases the browser's short hold on its local gesture.
      if (current()) this.publish({...line.id,type:'avatar.score',
        fallback:signal.aborted?'timeout':received||error instanceof SyntaxError?'invalid':'unavailable'});
    }
  }

  prepare(id: SentenceKey, text: string) {
    const line: ActingLine = { id, audio: new MotionAudio(), clause: id.sentenceId - 1, planned: false, lastMotion: -Infinity };
    this.lines.set(id.sentenceId, line);
    // Independent of prefill and PCM. Only confirmed, spoken lines reach here.
    if (sensitive(text)) this.stopPlanning();
    if (this.choreograph && this.budget > 0 && !this.signal.aborted &&
        (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 6) {
      this.budget--;
      line.planning = new AbortController();
      void this.planSpeech(line, text, this.previous, line.planning);
    }
    this.previous = text.slice(-100);
    const ready = this.worker.request<Prefill>('/stream/prefill', {
      session_id: this.sessionId, text, context: this.context, emotion_context: this.emotionContext,
      clauses: [{ clause: line.clause, text, start: 0, end: [...text].length }],
    }, this.signal).then(result => {
      const row = result.clauses?.[0];
      if (result.clauses?.length !== 1 || row?.clause !== line.clause || row.text !== text ||
          row.start_fraction !== 0 || !/^[a-f0-9]{32}$/u.test(row.feature_id) || !result.affect_timeline) {
        throw Error('情感动作模型的分句或曲线与台词不一致。');
      }
      if (!this.lines.has(id.sentenceId) || this.signal.aborted) return;
      line.featureId = row.feature_id;
      const track: ActingTrack = { ...id, type: 'avatar.track',
        text, clauses: [{ clause: row.clause, text: row.text, start_fraction: row.start_fraction }],
        timeline: result.affect_timeline, estimatedMs: Math.max(320, text.length * 225),
        ...(line.planning ? {expectScore:true} : {}) };
      this.publish(track);
    }).catch(error => this.failed(error));
    return { audio: line.audio, ready };
  }

  finish(sentenceId: number) {
    this.lines.get(sentenceId)?.planning?.abort();
    this.lines.delete(sentenceId);
  }

  sample(sample: ActingSample) {
    if (sample.turnId !== this.turn.turnId || sample.generation !== this.turn.generation || sample.sentenceId < this.playing) return;
    const line = this.lines.get(sample.sentenceId);
    if (!line?.featureId || line.clause !== sample.clause) return;
    this.playing = sample.sentenceId;
    if (this.inFlight || this.signal.aborted || line.planned && performance.now() - line.lastMotion < 400) return;
    this.inFlight = true;
    void this.update(line, sample).catch(error => this.failed(error)).finally(() => { this.inFlight = false; });
  }

  private async update(line: ActingLine, sample: ActingSample) {
    const handle = { session_id: this.sessionId, feature_id: line.featureId, clause: line.clause, affect: sample.affect };
    const current = () => !this.signal.aborted && this.playing === line.id.sentenceId && this.lines.has(line.id.sentenceId);
    if (!line.planned) {
      line.planned = true;
      const result = await this.worker.request<{ plan: unknown }>('/stream/plan', { ...handle, planner_state: sample.planner }, this.signal);
      if (!current()) return;
      this.publish({ ...line.id, type: 'avatar.plan', clause: line.clause, plan: result.plan });
    }
    if (performance.now() - line.lastMotion < 400) return;
    const startMs = Math.max(sample.motionMs + 100, sample.committedMs);
    if (startMs > sample.motionMs + 650) return;
    line.lastMotion = performance.now();
    const offset = startMs - sample.motionMs;
    const result = await this.worker.request<{ channels: string[]; values: number[][] }>('/stream/predict', {
      ...handle, state: sample.values, history: sample.history, motion_phase: motionPhase(sample.reach,offset),
      ...line.audio.window(sample.audioMs + offset),
    }, this.signal);
    if (current()) this.publish({ ...line.id, type: 'avatar.motion', startMs, channels: result.channels, values: result.values });
  }

  private failed(error: unknown) {
    if (!this.signal.aborted) console.warn('[Auto Live2D 表演]', error instanceof Error ? error.message : String(error));
  }
}
