import type { HeardTurn } from './dialogue-policy.js';
import { clean } from './dialogue-policy.js';
import type { SentenceKey, TurnKey } from '../shared/protocol.js';

export type Clip = SentenceKey & {
  text: string;
  sent: number;
  played: number;
  started: boolean;
  stopped: boolean;
  finished: boolean;
  audioDone: boolean;
  chunks: Buffer[];
};

export const asksPosition = (user: string) => /^(?:你)?(?:刚才|刚刚)?说到哪(?:里|儿)?了$/u.test(clean(user));
export const isRecap = (user: string) =>
  /^(?:你)?(?:刚才|刚刚)?说到哪(?:里|儿)?了$|^(?:你)?(?:刚才|刚刚|上)?(?:那|这)?(?:一)?句(?:话)?再说一遍$|^(?:请)?(?:再说一遍|重复上一句)$/u.test(
    clean(user),
  );

export const isContinuation = (user: string) =>
  /^(?:你)?(?:接着说|继续说|接着讲|继续讲|继续)(?:吧|下去)?$/u.test(clean(user));
export const asksPlayback = (user: string) => isRecap(user) || isContinuation(user);

export class PlaybackLedger {
  readonly lines: Clip[] = [];
  private cut?: Clip;
  private prefix = '';
  constructor(
    readonly key: TurnKey,
    private readonly history: HeardTurn,
    private readonly decode?: (key: SentenceKey, samples: Float32Array, accept: (text: string) => void) => void,
  ) {}

  get reference() {
    return this.lines
      .filter(l => l.started && l.played > 0)
      .slice(-2)
      .map(line => {
        if (line.finished) return line.text;
        const expected = line.audioDone ? line.sent : Math.max(line.sent, line.text.length * 4800);
        return line.text.slice(0, Math.floor((line.text.length * line.played) / Math.max(1, expected)));
      })
      .join(' ')
      .trim();
  }
  finish(line: Clip, complete: boolean) {
    if (complete) {
      line.finished = true;
      // A completed clip may contain two sentences. Preserve the meaning
      // of "上一句" without committing either sentence before playback.
      this.history.assistant.push(...line.text.split(/(?<=[。！])\s*(?=[\p{L}\p{N}])/u));
    } else {
      line.stopped = true;
      if (line.played) {
        this.cut = line;
        this.history.interrupted = { sentenceId: line.sentenceId, playedMs: Math.round(line.played / 24) };
        if (this.decode && line.played >= 9600 && line.played <= 192000) {
          const raw = Buffer.concat(line.chunks, line.played * 2);
          const pcm = new Float32Array(Math.floor((line.played * 2) / 3));
          for (let i = 0; i < pcm.length; i++) pcm[i] = raw.readInt16LE(Math.floor(i * 1.5) * 2) / 32768;
          this.decode(line, pcm, text => {
            const heard = clean(text);
            if (heard.length < 2 || !clean(line.text).startsWith(heard) || heard === clean(line.text)) return;
            let end = 0;
            while (end < line.text.length && clean(line.text.slice(0, end)).length < heard.length) end++;
            this.prefix = line.text.slice(0, end);
            this.history.interrupted!.prefix = this.prefix;
          });
        }
      }
    }
    line.chunks.length = 0;
  }
  get heard() {
    return this.prefix || this.history.assistant.at(-1);
  }
  answer(user: string) {
    if (asksPosition(user)) {
      return this.heard ? '我刚才说到“' + this.heard + '”。' : '刚才那句被打断了，我没法确定你听到了哪里。';
    }
    if (isRecap(user)) {
      return this.heard || this.cut?.text;
    }
    if (isContinuation(user)) {
      return (
        this.lines
          .filter(line => !line.finished)
          .map(line =>
            line === this.cut && this.prefix
              ? line.text.slice(this.prefix.length).replace(/^[，、。,. ]+/u, '')
              : line.text,
          )
          .join('') || undefined
      );
    }
  }
}
