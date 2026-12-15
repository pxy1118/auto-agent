import type { ConversationEvent } from '../shared/protocol.js';
import { sensitive, parseMemory } from '../modules/character/memory-policy.js';
import {
  candidateText,
  clean,
  looksUnfinished,
  operation,
  withdrawn,
  type DialogueContext,
} from './dialogue-policy.js';
import { mentionsDirection } from '../modules/live2d/director.js';
import { needsSearch, asksForSource } from './web-search.js';
import { taskControl } from './tasks.js';
import type { DialogueModel } from './dsh.js';
import { speechBoundary } from './speech-composer.js';

const privateDetails = (value: string) =>
  /身份证|银行卡|电话号|手机号|卡号|病历|病情|诊断|确诊|处方|住址|家庭地址|联系方式|工资|薪资|病史|患者|[\w.-]+@[\w.-]+\.|[零一二三四五六七八九〇]{7,}/u.test(
    value,
  );
export function plainChat(text: string) {
  if (
    text.length > 86 ||
    sensitive(text) ||
    privateDetails(text) ||
    operation(text) ||
    withdrawn(text) ||
    looksUnfinished(text) ||
    parseMemory(text) ||
    mentionsDirection(text) ||
    needsSearch(text) ||
    asksForSource(text) ||
    taskControl(text) ||
    /[0-9@#\\/:=]|地址|住址|电话|手机号码|身份证|隐私|银行卡|私事|秘密|邮件|账号|姓名|我叫|记忆|记得|帮|查|搜|写|计划|价格|钱|几折|计算|多少|加上|减去|开个|提醒|定时|分析|调用|工具|执行|思考|推理|代码|拍照|截图|发给|联网|播放|运行|访问|工作区|记下|回答完|先别|别说|接着说|继续说|今天几号|最新|新闻|天气预报|结果|但是$|然后$/iu.test(
      text,
    )
  )
    return false;
  const value = clean(text);
  if (
    /请你|麻烦|替我|答应|以后|约定|不要|搜索|看看|打开|帮忙|整理|叫我|同步|备份|取消|承诺|数据|隐私|计算|天气|预报|调研|多少钱|价格|照片|密码|密钥|姓名|生日|病历|医院|银行卡|家住|联系方式|住在|我姓|身份证|运算|翻译/iu.test(
      text,
    )
  )
    return false;
  return (
    /^(?:大肥鱼)?(?:你好|嗨|哈喽|在吗|你在吗|早[啊呀安]|晚安|你好吗|你怎么样|晚上好|早上好)[呀啊呢嘛]?$|^(?:等等)?(?:我换个问题)?你会说[\p{Script=Han}]{1,6}吗$|^什么是[\p{L}]{2,10}$|^(?:请)?(?:给我)?讲(?:个|一个).{0,16}故事(?:多讲几句|吧)?$|^我就想吐槽$/u.test(
      value,
    ) ||
    /^(?:我(?:今天|刚才|现在|这两天|最近|下班|回来|有点|好累|做完|刚吃|刚刚)|今天(?:我|好|真|太|下雨)).{0,32}(?:累|开心|难过|舒服|委屈|烦|好困|辛苦|高兴|失落|好冷|好热|好饿|回来了|跑通了|做完了|吃完了|下雨了|在做一个[\p{L}]{2,16})[了呀啊呢啦]?$|^我好累$/u.test(
      value,
    )
  );
}

type Ticket = {
  utteranceId: number;
  revision: number;
  user: string;
  fingerprint: string;
  abort: AbortController;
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
    if (!this.model.preview || key === this.attempted || !plainChat(user)) return;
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
    const stream = this.model.preview(context, user, abort.signal);
    const t: Ticket = { utteranceId, revision, user, fingerprint, abort, stream, head: Promise.resolve('') };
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
      !plainChat(user)
    ) {
      this.discard();
      return;
    }
    this.ticket = undefined;
    const planner = this;
    return (async function* () {
      const cancel = () => t.abort.abort();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const head = await t.head;
        signal.throwIfAborted();
        if (!head.trim()) {
          planner.mark(t, 'failed');
          return;
        }
        planner.mark(t, 'reused');
        yield head;
        yield* t.stream;
      } finally {
        signal.removeEventListener('abort', cancel);
        cancel();
        await t.stream.return(undefined).catch(() => {});
      }
    })();
  }
}
