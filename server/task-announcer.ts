import { sensitive } from '../modules/character/memory-policy.js';
import type { TaskState } from '../shared/protocol.js';
import { timing } from './dialogue-policy.js';
import { spokenLinks } from './speech-composer.js';

// Acknowledge slow, confirmed work only. Detaching the voice must not
// abort the SDK operation or leave a rejected promise unobserved.
export async function needsAcknowledgement(work: Promise<unknown>, voice: AbortSignal) {
  let timer: NodeJS.Timeout | undefined;
  let detach!: () => void;
  const wait = new Promise<boolean>(resolve => {
    detach = () => resolve(false);
    if (voice.aborted) return detach();
    voice.addEventListener('abort', detach, { once: true });
    timer = setTimeout(() => resolve(true), timing.taskAcknowledgement);
  });
  try {
    return (
      (await Promise.race([
        work.then(
          () => false,
          () => false,
        ),
        wait,
      ])) && !voice.aborted
    );
  } finally {
    voice.removeEventListener('abort', detach);
    clearTimeout(timer);
  }
}

export function brief(task: TaskState) {
  if (task.state !== 'ended') return;
  if (!task.result) return task.background ? '刚才的任务中断了，执行结果还没核实。' : undefined;
  if (/部分|失败|没核实/.test(task.message)) return '刚才的任务' + task.message + '。';
  if (task.message !== '工具已返回结果') return;
  if (
    sensitive(task.result) ||
    /身份证|银行卡|隐私|住址|电话|[\w.-]+@|\d{7,}|https?:|[\\/]|凭据/u.test(task.result)
  ) {
    return '刚才的任务有结果了，详情放在对话记录里。';
  }
  const details = spokenLinks(task.result)
    .replace(/[*#\x60]/gu, '')
    .split(/[。！？\n]/u)
    .map(s =>
      s
        .trim()
        .replace(/^(?:(?:好的?|主人|收到|好的呀)(?:[，, ]+|$))+/u, '')
        .replace(/^(?:我)?(?:已经|已|刚才)?(?:读完了|读了|读取了|看了|看完了)[^：:，。]{1,48}[：:]\s*/u, ''),
    )
    .filter(
      s =>
        s &&
        !/^(?:我)?(?:已经|已|刚才)?(?:读好了|看完了|读完了|查完了|办好了|处理好了|完成了|搞定了|明白了)(?:[，,].{0,7})?$/u.test(
          s,
        ),
    );
  const detail = details.find(s => /失败|报错|没找到|未完成|无法|冲突|未通过/u.test(s)) ?? details[0];
  return detail && detail.length <= 48
    ? '刚才的结果出来了。' + detail + '。'
    : '刚才的工具返回了结果，详情放在对话记录里。';
}

export class TaskAnnouncer {
  private readonly queue = new Map<string, string>();
  private readonly settled = new Set<string>();
  private timer?: NodeJS.Timeout;
  constructor(
    private readonly idle: () => boolean,
    private readonly speak: (id: string, text: string) => void,
  ) {}
  offer(event: TaskState) {
    if (event.state === 'cancelled') this.read(event.id);
    if (this.settled.has(event.id)) return;
    const text = brief(event);
    if (!text) return;
    this.queue.set(event.id, text);
    this.activity();
  }
  read(id: string) {
    if (!this.queue.delete(id)) return;
    this.settled.add(id);
  }
  clear() {
    this.queue.clear();
    clearTimeout(this.timer);
  }
  activity() {
    clearTimeout(this.timer);
    if (!this.queue.size) return;
    this.timer = setTimeout(() => {
      if (!this.idle()) return;
      const next = this.queue.entries().next().value;
      if (!next) return;
      this.read(next[0]);
      this.speak(...next);
    }, timing.brief);
    this.timer.unref();
  }
}
