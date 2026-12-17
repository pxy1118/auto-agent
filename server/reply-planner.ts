import { BlockAssembler } from '@deepseek-ai/dsh-llm';
import type { ConversationEvent } from '../shared/protocol.js';
import { sensitive } from '../modules/character/memory-policy.js';
import { candidateText, type DialogueContext } from './dialogue-policy.js';
import type { DialogueModel } from './dsh.js';
import { speechBoundary } from './speech-composer.js';

const privateDetails = (value: string) =>
  /身份证|银行卡|电话号|手机号|卡号|病历|病情|诊断|确诊|处方|住址|家庭地址|联系方式|工资|薪资|病史|患者|[\w.-]+@[\w.-]+\.|[零一二三四五六七八九〇]{7,}/u.test(
    value,
  );
type Ticket = {
  utteranceId: number;
  revision: number;
  user: string;
  fingerprint: string;
  abort: AbortController;
  assembled: BlockAssembler;
  stream: AsyncGenerator<string, void>;
  head: Promise<string>;
};
export class ReplyPlanner {
  private ticket?: Ticket;
  private attempted = '';
  constructor(
    private readonly model: DialogueModel,
    private readonly emit: (event: ConversationEvent) => void,
  ) {}
  private mark(t: Ticket, state: 'started' | 'discarded' | 'failed' | 'reused') {
    this.emit({ type: 'preview.state', state, utteranceId: t.utteranceId, revision: t.revision });
  }
  discard() {
    const t = this.ticket;
    this.ticket = undefined;
    if (!t) return;
    this.mark(t, 'discarded');
    t.abort.abort();
    void t.stream.return(undefined).catch(() => {});
  }
  // One planner belongs to exactly one Conversation. Even identical text
  // cannot transfer a draft between two utterances in that session.
  confirm(utteranceId: number, revision: number) {
    const t = this.ticket;
    if (t && (t.utteranceId !== utteranceId || t.revision !== revision)) this.discard();
  }
  prepare(utteranceId: number, revision: number, user: string, snapshot: () => DialogueContext) {
    const key = utteranceId + ':' + revision;
    if (!this.model.preview || key === this.attempted || sensitive(user) || privateDetails(user)) return;
    this.discard();
    this.attempted = key;
    let context: DialogueContext;
    try {
      context = snapshot();
    } catch {
      // A failed speculative lookup must never interrupt the ASR worker.
      return;
    }
    const fingerprint = JSON.stringify(context);
    if (context.recollection) return;
    const prior = JSON.stringify([context.character?.memories, context.history]);
    if (sensitive(fingerprint) || privateDetails(prior) || /\d{7,}/u.test(prior)) return;
    const abort = new AbortController();
    const assembled = new BlockAssembler();
    const stream = this.model.preview(context, user, abort.signal, assembled);
    const t: Ticket = {
      utteranceId,
      revision,
      user,
      fingerprint,
      abort,
      stream,
      assembled,
      head: Promise.resolve(''),
    };
    this.ticket = t;
    this.mark(t, 'started');
    t.head = (async () => {
      let head = '';
      while (!speechBoundary(head)) {
        const chunk = await stream.next();
        if (chunk.done) break;
        head += chunk.value;
      }
      return head;
    })().catch(() => {
      if (this.ticket === t) {
        this.ticket = undefined;
        this.mark(t, 'failed');
      }
      return '';
    });
  }
  take(user: string, context: DialogueContext, signal: AbortSignal) {
    const t = this.ticket;
    if (!t) return;
    if (
      signal.aborted ||
      candidateText(t.user) !== candidateText(user) ||
      t.fingerprint !== JSON.stringify(context) ||
      sensitive(user) ||
      privateDetails(user)
    ) {
      this.discard();
      return;
    }
    this.ticket = undefined;
    const planner = this;
    const stream = (async function* () {
      const cancel = () => t.abort.abort();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const head = await t.head;
        signal.throwIfAborted();
        if (!head.trim() && t.assembled.finish?.kind !== 'tool-calls') {
          planner.mark(t, 'failed');
          return;
        }
        planner.mark(t, 'reused');
        if (head) yield head;
        yield* t.stream;
      } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
        await t.stream.return(undefined).catch(() => {});
      }
    })();
    return Object.assign(stream, { assembled: t.assembled });
  }
}
