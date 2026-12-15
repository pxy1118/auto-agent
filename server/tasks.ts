import { randomUUID } from 'node:crypto';
import type { DshResult, DshScope } from './dsh-agent.js';
import type { TaskState, TurnKey } from '../shared/protocol.js';

export type TaskReview = { kind: 'result' | 'explain' | 'sources'; receipt: DshResult };

type Job = {
  id: string;
  key: TurnKey;
  controller: AbortController;
  tool?: string;
  waiting: number;
  detached: boolean;
  reported: boolean;
};

export function taskSummary(result: DshResult) {
  const errors = result.tools.filter(tool => tool.status === 'error');
  const ok = result.tools.filter(tool => tool.status === 'ok');
  if (!result.complete || result.tools.some(tool => tool.status === 'unknown')) return '执行结果还没核实';
  if (errors.length) return ok.length ? '部分工具报错，请查看结果' : '工具执行失败';
  return ok.length ? '工具已返回结果' : 'DSH 已回复，没有工具回执';
}

export function taskControl(text: string) {
  const input = text.trim().replace(/[，。！？!?,\s]/gu, '');
  if (input.length > 80) return;
  if (/^(?:大肥鱼)?(?:请你?|帮我|你)?(?:先)?(?:取消|停止|中止|终止|停掉)(?:执行)?(?:刚才的?|当前的?|后台的?|那个|这个|这项|上一个)?(?:dsh)?(?:任务|工作|操作)(?:吧|了)?$/iu.test(input) ||
      /^(?:等等|等一下|停一下|大肥鱼)?(?:请你?|你)?(?:先|暂时)?(?:停止执行|取消执行|取消任务|(?:别|不要|不用|不必)(?:再|继续|帮我|给我)?(?:动手|做|改|修改|写|写入|删|删除|发|发送|提交|保存|运行|执行|操作|继续)(?:了|啦)?(?:吧|啊)?)$/u.test(input)) return 'cancel';
  if (/^(?:那|你|刚才的?|这个|那个|后台的?|任务的?|工作的?|最后的?|DSH)*(?:结果是什么|结果呢|结果怎么样|查到了什么|查到什么了|读到了什么|读到什么了|改了什么)$/iu.test(input)) return 'result';
  if (/^(?:那|你|请|帮我|给我|能不能|可以|再|把|说说|讲讲|解释下|解释一下|解释|总结一下|总结|概括一下|详细说说)*(?:刚才的?|之前的?|上一个|那个|这个|后台的?|这次的?)?(?:DSH)?(?:任务的?|工作的?|操作的?)?(?:结果|报错|失败原因|错误信息)(?:是啥|是什么|怎么样了|什么意思|说明了什么|怎么回事|怎么理解|能说明什么|说一下|讲一下|解释一下|总结一下|呢|吗|呀)?$/iu.test(input) ||
      /^(?:那|你|刚才的?|这个|那个|任务|工作|DSH)*(?:为什么失败了?|哪里出错了?|哪一步失败了?|怎么失败的|改了哪些文件|改的是哪个文件|读的是哪个文件|文件在哪儿?)$/iu.test(input)) return 'explain';
  if (/^(?:那|刚才的?|之前的?|这次的?|那个|这个|上一个|后台的?)*(?:DSH)?(?:任务|结果|任务结果)的?(?:来源|出处|参考链接)(?:呢|在哪|是什么)?$/iu.test(input)) return 'sources';
  if (/^(?:大肥鱼)?(?:你|现在|那|刚才的?|那个|这个|后台的?|当前的?|dsh|任务|工作|帮我|看看|查一下)*(?:做到哪(?:了|一步了?)|进度(?:怎么样|如何|呢)?|有结果了吗|做完了吗|做得怎么样了?|查到哪(?:了|一步了?)|查完了吗|执行到哪了|跑完了吗|做得咋样了?)(?:啊|呀|呢)?$/iu.test(input)) return 'status';
}

// A conversation owns one SDK execution slot. Interrupting its presentation only
// detaches the listener. Explicit cancellation or session end owns the job signal.
export class TaskSlot {
  private active?: Job;
  private last?: string;
  private receipt?: DshResult;
  private deliveredId?: string;
  get receiptId() {return this.receipt ? this.deliveredId : undefined;}
  private sessionId = randomUUID();
  private revision?: number;
  constructor(private readonly publish: (event: TaskState) => void) {}

  get busy() { return !!this.active; }
  get session() { return this.sessionId; }
  owns(id: string) { return this.active?.id === id && !this.active.controller.signal.aborted; }

  sync(revision?: number) {
    if (revision === this.revision) return;
    this.revision = revision;
    this.cancel();
    this.sessionId = randomUUID();
    this.last = undefined;
    this.receipt = undefined;
  }

  private update(job: Job, state: TaskState['state'], message: string, result?: DshResult) {
    if (this.active !== job) return;
    job.reported = true;
    this.publish({ ...job.key, type: 'task.state', id: job.id, state, message,
      ...(job.detached && job.tool ? {background:true} : {}),
      ...(result && job.detached ? { result: result.text, sources: result.sources } : {}) });
  }

  cancel(id?: string) {
    const job = this.active;
    if (!job || (id && job.id !== id)) return false;
    this.last = '已请求停止任务，已经发生的更改可能仍然保留。';
    this.receipt = undefined;
    this.update(job, 'cancelled', this.last);
    this.active = undefined;
    this.sessionId = randomUUID();
    job.controller.abort();
    return true;
  }

  control(user: string): string | TaskReview | undefined {
    const intent = taskControl(user);
    if (!intent) return;
    if (intent === 'cancel') return this.cancel() ? this.last : '当前没有正在运行的 DSH 任务。';
    if (!this.active && !this.last && !/任务|DSH|工作/iu.test(user)) return;
    if (!this.active && this.receipt && intent !== 'status') {
      const receipt = this.receipt;
      if (intent === 'result' && receipt.complete && receipt.tools.length && !receipt.sources.length &&
          receipt.tools.every(t => t.status === 'ok') && receipt.text.length <= 120 &&
          !/https?:|[\\/\n\p{Cc}]/u.test(receipt.text)) return receipt.text;
      return { kind: intent, receipt };
    }
    if (!this.active) return this.last ?? (intent === 'status' ? '当前没有正在运行的 DSH 任务。' : '这段对话里还没有可核对的任务结果。');
    return this.active.waiting ? '正在等你在对话记录里确认。'
      : this.active.tool ? '还在处理，最近调用的是 ' + this.active.tool + '。' : '已经交给 DSH 了，还没收到工具结果。';
  }

  async run(key: TurnKey, speech: AbortSignal, ask: (id: string, ...args: Parameters<DshScope['ask']>) => ReturnType<DshScope['ask']>,
    execute: Parameters<NonNullable<DshScope['task']>>[0]) {
    speech.throwIfAborted();
    if (this.active) throw Error('已有任务在运行。');
    const job: Job = { key, id: randomUUID(), controller: new AbortController(), waiting: 0, detached: false, reported: false };
    this.active = job;
    const detach = () => {
      job.detached = true;
      this.update(job, job.waiting ? 'waiting' : 'running', job.waiting ? '等待确认' : 'DSH 在后台继续处理');
    };
    speech.addEventListener('abort', detach, { once: true });
    try {
      const result = await execute(job.controller.signal, {
        sessionId: this.sessionId,
        tool: name => {
          if (job.controller.signal.aborted) return;
          job.tool = name;
          this.update(job, job.waiting ? 'waiting' : 'running', '最近调用了 ' + name);
        },
        ask: async (prompt, signal) => {
          job.waiting++;
          this.update(job, 'waiting', '等待你确认');
          try { return await ask(job.id, prompt, signal); }
          finally {
            if (!--job.waiting) this.update(job, 'running', 'DSH 正在处理');
          }
        },
      });
      job.controller.signal.throwIfAborted();
      if (job.reported || result.usedTools) {
        // Native mode also runs casual conversation through the SDK. An interrupted
        // chat with no tool calls must not displace the previous work receipt.
        if (result.usedTools || job.tool || !this.receipt) {
          this.last = taskSummary(result) + '，详情在对话记录里。';
          this.receipt = result;
          this.deliveredId = job.id;
        }
        this.update(job, 'ended', taskSummary(result), result);
      }
      return result;
    } catch (error) {
      if (this.active === job) {
        this.receipt = undefined;
        this.last = '任务中断了，执行结果还没核实。';
        this.update(job, 'ended', this.last);
      }
      throw error;
    } finally {
      speech.removeEventListener('abort', detach);
      if (this.active === job) this.active = undefined;
    }
  }
}
