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
  snapshot() {
    return {heard:this.history.assistant, interrupted:this.history.interrupted,
      pending:this.lines.filter(l=>!l.finished).map(l=>({text:l.text,started:l.started,stopped:l.stopped,playedMs:Math.round(l.played/24)}))};
  }
}
