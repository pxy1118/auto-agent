import type { Observation } from './asr-worker.js';
import {
  announcesTopic,
  candidateText,
  clean,
  discardUtterance,
  endpointMs,
  explicitInterruption,
  isEcho,
  isStop,
  looksUnfinished,
  nearVoiceMs,
  operation,
  revisedBackchannel,
  shouldTakeOver,
  timing,
  withdrawn,
} from './dialogue-policy.js';
import { parseMemory } from '../modules/character/memory-policy.js';
import { repetitive } from './speech-segmenter.js';
import { taskControl } from './tasks.js';
import type { Listening } from '../shared/protocol.js';

type Ignore = 'empty' | 'echo' | 'backchannel' | 'uncertain';
type Candidate = {
  id: number;
  revision: number;
  ending: boolean;
  question: boolean;
  text: string;
  reference: string;
  echoAt?: number;
  stopEvidence?: number;
  acknowledged: boolean;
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
    if (ms >= timing.hold || (explicitInterruption(o.text) && ms >= 90)) {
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
        question: false,
        text: '',
        reference: input.reference,
        acknowledged: false,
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
    const cue = explicitInterruption(text);
    const matched = isEcho({ text, echoRatio: ratio }, c.reference, c.question);
    if (matched && value.length >= 4) c.echoAt = nearVoiceMs(o);
    if (!matched && c.echoAt !== undefined && value.length >= 4 && nearVoiceMs(o) - c.echoAt >= 420 && ratio < 0.35) {
      c.echoAt = undefined;
      c.acknowledged = false;
    }
    const quietTail = o.independentMs !== undefined && o.independentMs < 60 && o.echoRatio * o.voicedMs >= 100;
    const echo = quietTail || matched || (c.echoAt !== undefined && !cue);
    // In double talk Nano sometimes rewrites a stable “停一下” as a
    // homophone. Never promote an isolated "提一下" or a later assent.
    if (echo || !/^[停听提挺]一下$/u.test(value)) c.stopEvidence = undefined;
    else if (input.audible && !o.unreliable && /^[停听]一下$/u.test(value) && o.stableMs >= 120)
      c.stopEvidence = o.lastVoiceAt;
    const stop =
      isStop(text) ||
      announcesTopic(text) ||
      (input.audible &&
        !echo &&
        !o.unreliable &&
        c.stopEvidence !== undefined &&
        // Silence and decoder latency cannot invalidate evidence from the
        // same voice span. A new phrase clears it above.
        o.lastVoiceAt - c.stopEvidence <= 900 &&
        /^(提|挺)一下$/u.test(value));
    const filler = discardUtterance(text, c.question);
    if (input.audible && !echo && filler === 'backchannel') c.acknowledged = true;
    const weak = c.acknowledged && revisedBackchannel(o, c.question);
    const takeover = !weak && shouldTakeOver(o, c.question, c.reference);
    const uncertain =
      input.audible &&
      !c.question &&
      !stop &&
      !cue &&
      !takeover &&
      ((value.length === 1 && value !== '不') || (value.length < 4 && (c.acknowledged || ratio >= 0.3)));
    const invalid = o.unreliable || repetitive(text);
    const ignore: Ignore | undefined = echo
      ? 'echo'
      : weak
        ? 'backchannel'
        : invalid
          ? ratio > 0.35
            ? 'echo'
            : undefined
          : (filler ?? (uncertain ? 'uncertain' : undefined));
    const action = input.active ? this.barge.evaluate(o, echo, final, !ignore, takeover) : undefined;
    const op = operation(text) || !!parseMemory(text);
    const base = endpointMs(o, c.question, this.adjustment());
    const ending = Math.max(base, o.rolling ? 1000 : 0) + (op ? timing.extraAction : 0);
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
        ? ignore || stop
          ? 'idle'
          : 'thinking'
        : o.silenceMs >= 240
          ? 'hesitating'
          : 'listening';
    const notify = nod || state !== this.state;
    this.state = state;
    if (final) {
      if (!ignore && !invalid && !stop) {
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
      checkStop: input.audible && !echo && !invalid && /^[提挺]一下$/u.test(value),
      speculative:
        !op &&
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
      stop,
      clarification: invalid
        ? '刚才有一段没听清，能把最后的要求再说一下吗？'
        : op && !withdrawn(text) && taskControl(text) !== 'cancel' &&
              (looksUnfinished(value) ||
                /(?:帮我|把|改成|删除|打开|写到|执行|运行|先|再|叫我|记住|DSH|那个|这个|改一下|保存到|发给|发送给|我还在想|等我想想|给我一点时间)$/iu.test(
                  value,
                ))
            ? '后面还有什么要求？我先不动。'
            : undefined,
    };
  }
}
