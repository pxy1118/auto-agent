import type { Observation } from './asr-worker.js';
import { candidateText, clean, endpointMs, isEcho, nearVoiceMs, timing } from './dialogue-policy.js';
import { repetitive } from './speech-segmenter.js';
import type { Listening } from '../shared/protocol.js';

type Ignore = 'empty' | 'echo';
type Candidate = {
  id: number;
  revision: number;
  ending: boolean;
  bargeIn: boolean;
  question: boolean;
  text: string;
  reference: string;
  echoAt?: number;
  pause: number;
  previousSilence: number;
  lastVoice: number;
};
export type InputState = { question: boolean; reference: string; audible: boolean; active: boolean };
type Action = 'duck' | 'hold' | 'resume' | 'cancel';
export class BargeInController {
  private stage: 'speaking' | 'duck' | 'hold' = 'speaking';

  reset() {
    this.stage = 'speaking';
  }
  evaluate(o: Observation, echo: boolean, final: boolean, accept: boolean, takeover: boolean): Action | undefined {
    if (final && accept) {
      this.reset();
      return 'cancel';
    }
    if (echo || final) {
      const recover = this.stage !== 'speaking';
      this.reset();
      return recover ? 'resume' : undefined;
    }
    // Keep a short stop cue reversible until the final transcript. A long
    // independent utterance may cancel earlier to free synthesis capacity.
    const ms = o.independentMs ?? nearVoiceMs(o);
    if (takeover && ms >= 420 && clean(o.text).length >= 5 && o.stableMs >= 100 && !o.unreliable) {
      this.reset();
      return 'cancel';
    }
    if (ms >= timing.hold) {
      if (this.stage !== 'hold') {
        this.stage = 'hold';
        return 'hold';
      }
    } else if (ms >= timing.duck && this.stage === 'speaking') {
      this.stage = 'duck';
      return 'duck';
    }
  }
}

export class TurnController {
  private candidate?: Candidate;
  private readonly pauses: number[] = [];
  private readonly barge = new BargeInController();
  private nodAt = -Infinity;
  private state: Listening = 'idle';
  get active() {
    return !!this.candidate;
  }
  reset() {
    this.candidate = undefined;
    this.barge.reset();
    this.state = 'idle';
  }
  resume(id: number) {
    if (this.candidate?.id === id) this.candidate.ending = false;
  }
  private adjustment() {
    if (this.pauses.length < 3) return 0;
    const sorted = this.pauses.slice().sort((a, b) => a - b);
    return Math.max(-250, Math.min(250, sorted[Math.floor(sorted.length * 0.7)] - 160));
  }

  observe(o: Observation, input: InputState) {
    const final = o.type === 'final';
    const started = this.candidate?.id !== o.segment;
    if (started && final) return;
    if (started)
      this.candidate = {
        id: o.segment,
        revision: 0,
        ending: false,
        bargeIn: input.active,
        question: false,
        text: '',
        reference: input.reference,
        previousSilence: 0,
        pause: 0,
        lastVoice: o.lastVoiceAt,
      };
    const c = this.candidate!;
    const resumed = o.lastVoiceAt > c.lastVoice;
    if (resumed) {
      c.pause = Math.max(c.pause, c.previousSilence);
      c.lastVoice = o.lastVoiceAt;
    }
    c.previousSilence = o.silenceMs;
    c.question ||= input.question;
    if (input.reference) c.reference = input.reference;
    const text = o.text.trim();
    const value = clean(text);
    const changed = text !== c.text;
    const revised = changed && candidateText(text) !== candidateText(c.text);
    if (revised || resumed) c.revision++;
    c.text = text;
    const ratio = o.recentEcho ?? o.echoRatio;
    const matched = isEcho({ text, echoRatio: ratio }, c.reference, c.question);
    if (matched && value.length >= 4) c.echoAt = nearVoiceMs(o);
    if (
      !matched &&
      c.echoAt !== undefined &&
      value.length >= 4 &&
      nearVoiceMs(o) - c.echoAt >= 420 &&
      ratio < 0.35
    ) {
      c.echoAt = undefined;
    }
    const quietTail = o.independentMs !== undefined && o.independentMs < 60 && o.echoRatio * o.voicedMs >= 100;
    const echo = quietTail || matched || c.echoAt !== undefined;
    const invalid = o.unreliable || repetitive(text);
    const ignore: Ignore | undefined = echo || (invalid && ratio > 0.35) ? 'echo' : !value ? 'empty' : undefined;
    const action = input.active ? this.barge.evaluate(o, echo, final, !ignore, !invalid && !ignore) : undefined;
    // A short takeover often precedes the actual question. Yield immediately,
    // but allow a breath before committing the new turn, even after playback stops.
    const continuation = c.bargeIn && !ignore && o.voicedMs <= 2200 ? 1450 : 0;
    const ending = Math.max(endpointMs(o, c.question, this.adjustment()), o.rolling ? 1000 : 0, continuation);
    const finish = !final && !c.ending && o.silenceMs >= ending;
    if (finish) c.ending = true;
    const nod =
      !final &&
      !echo &&
      !input.active &&
      o.elapsedMs >= 4000 &&
      o.silenceMs >= 160 &&
      o.at - this.nodAt >= timing.nod;
    if (nod) this.nodAt = o.at;
    const state: Listening = echo
      ? 'idle'
      : final
        ? ignore
          ? 'idle'
          : 'thinking'
        : o.silenceMs >= 240
          ? 'hesitating'
          : 'listening';
    const notify = nod || state !== this.state;
    this.state = state;
    if (final) {
      if (!ignore && !invalid) {
        this.pauses.push(c.pause);
        if (this.pauses.length > 10) this.pauses.shift();
      }
      this.reset();
    }
    return {
      started,
      changed,
      id: c.id,
      revision: c.revision,
      text,
      final,
      ignore,
      action,
      nod,
      state,
      notify,
      partial: changed && !invalid && !echo ? text : undefined,
      finish: finish ? ending : undefined,
      recheckShortAudio: input.audible && !echo && !invalid && o.voicedMs < 900 && !text,
      speculative:
        !invalid &&
        !ignore &&
        !input.active &&
        !o.rolling &&
        !resumed &&
        // A stable display can still be waiting for the last few words to decode.
        (o.pendingVoiceMs ?? 0) <= timing.maxPendingVoice &&
        o.stableMs >= timing.stable &&
        o.silenceMs >= 100 &&
        o.silenceMs < ending,
      obsolete: revised || resumed || echo || invalid,
      invalid,
    };
  }
}
