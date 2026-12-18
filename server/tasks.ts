import { randomUUID } from 'node:crypto';
import type { DshResult, DshScope } from './dsh-agent.js';
import type { TaskState, TurnKey } from '../shared/protocol.js';

export function taskSummary(result: DshResult) {
  const errors = result.tools.filter((tool) => tool.status === 'error');
  const ok = result.tools.filter((tool) => tool.status === 'ok');
  if (!result.complete || result.tools.some((tool) => tool.status === 'unknown')) return '执行结果还没核实';
  if (errors.length) return ok.length ? '部分工具报错，请查看结果' : '工具执行失败';
  return ok.length ? '工具已返回结果' : 'DSH 已回复，没有工具回执';
}

import type { Access, Control, Notice, Policy } from './bridge.js';
import { sensitive } from '../modules/character/memory-policy.js';

export type Work = Access & { goal: string; kind: 'native' | 'web' | 'think'; silent?: boolean; desktop?: boolean };
export type Change = {
  op: 'continue_task' | 'pause_task' | 'resume_task' | 'cancel_task' | 'steer_task' | 'set_delivery';
  id: string;
  goal?: string;
  network?: boolean;
  write?: boolean;
  silent?: boolean;
};
type Job = Work & {
  readonly writer: boolean;
  id: string;
  version: number;
  key: TurnKey;
  paused: boolean;
  detached: boolean;
  attempt: AbortController;
  waiting: number;
  tool?: string;
  result?: DshResult;
  subscribers: Set<() => void>;
  consumed: number;
  catalog?: Notice['tools'];
  observations: Notice[];
  state: TaskState['state'];
};
type Execute = (signal: AbortSignal, scope: DshScope) => Promise<DshResult>;
export class TaskSlot {
  private observers = new Set<(id: string) => void>();
  onEvidence(fn: (id: string) => void) {
    this.observers.add(fn);
    return () => {
      this.observers.delete(fn);
    };
  }
  private jobs = new Map<string, Job>();
  private revision?: number;
  private pending = false;
  private sessionId = randomUUID();
  private last?: Job;
  constructor(private readonly publish: (event: TaskState) => void) {}
  get session() {
    return this.sessionId;
  }
  get busy() {
    return this.active.length > 0;
  }
  get heldWriter() {
    return this.pending ? this.active.find((j) => j.write && !j.paused)?.id : undefined;
  }
  get receiptId() {
    return this.last?.id;
  }
  get active() {
    return [...this.jobs.values()].filter((j) => j.state === 'running' || j.state === 'waiting');
  }
  owns(id: string) {
    return this.active.some((j) => j.id === id);
  }
  sync(revision?: number) {
    if (revision === this.revision) return;
    this.cancel();
    this.jobs.clear();
    this.last = undefined;
    this.revision = revision;
    this.sessionId = randomUUID();
  }
  hold(value: boolean) {
    this.pending = value;
    for (const job of this.active) this.notify(job);
  }
  private notify(j: Job) {
    for (const fn of [...j.subscribers]) fn();
  }
  private emit(j: Job, message: string, operation?: TaskState['operation'], ok?: boolean) {
    const stage = j.state === 'cancelled' ? 'cancelled' : j.paused ? 'paused' : j.waiting ? 'approval' : j.state;
    this.publish({
      ...j.key,
      type: 'task.state',
      id: j.id,
      version: j.version,
      silent: j.silent,
      state: j.state,
      stage,
      message,
      operation,
      ok,
      tool: j.tool,
      ...(j.detached ? { background: true } : {}),
      ...(j.result && (j.detached || j.silent || j.kind === 'web')
        ? { result: j.result.text, sources: j.result.sources }
        : {}),
    });
  }
  snapshot(id?: string) {
    const jobs = id
      ? [this.jobs.get(id)]
      : [...this.active, ...[...this.jobs.values()].filter((j) => j.result).slice(-4)];
    return jobs.flatMap((j) =>
      !j
        ? []
        : [
            {
              id: j.id,
              kind: j.kind,
              version: j.version,
              goal: j.goal,
              state: j.state,
              write: j.write,
              network: j.network,
              paused: j.paused,
              silent: !!j.silent,
              waiting: j.waiting,
              tool: j.tool,
              catalog: id ? j.catalog : undefined,
              observations: id
                ? j.observations.slice(-5)
                : j.observations.slice(-3).map(({ type, name, version, ok }) => ({ type, name, version, ok })),
              result: j.result
                ? {
                    summary: taskSummary(j.result),
                    text: id ? j.result.text : undefined,
                    sources: id ? j.result.sources : [],
                  }
                : undefined,
            },
          ],
    );
  }
  cancel(id?: string) {
    const jobs = this.active.filter((j) => !id || j.id === id);
    for (const j of jobs) {
      j.state = 'cancelled';
      j.attempt.abort();
      this.notify(j);
      this.emit(j, '已请求停止，已经发生的更改仍需核对。', 'cancel_task');
    }
    if (jobs.length) this.sessionId = randomUUID();
    return !!jobs.length;
  }
  suspend(reason: string, id?: string) {
    for (const job of this.active) {
      if (id && job.id !== id) continue;
      job.paused = true;
      job.state = 'waiting';
      this.emit(job, reason);
      this.notify(job);
    }
  }
  change(change: Change) {
    const j = this.jobs.get(change.id);
    if (j?.result && change.op === 'set_delivery') {
      j.silent = change.silent;
      j.detached = true;
      this.emit(j, j.silent ? '已静默保留结果' : '已恢复结果通知', change.op);
      return this.snapshot(j.id)[0];
    }
    if (!j || !this.owns(j.id)) throw Error('没有这项运行中的任务');
    switch (change.op) {
      case 'continue_task':
        if (j.paused) throw Error('任务已暂停，需明确恢复');
        break;
      case 'cancel_task':
        this.cancel(j.id);
        break;
      case 'pause_task':
        j.paused = true;
        break;
      case 'resume_task':
        j.paused = false;
        break;
      case 'set_delivery':
        j.silent = change.silent;
        break;
      case 'steer_task':
        if (j.kind === 'web' && change.network === false) throw Error('禁止联网时请取消检索');
        if (!change.goal?.trim()) throw Error('需要完整的新目标');
        if ((change.write && !j.write) || (change.network && !j.network)) throw Error('不能在旧任务中放宽权限');
        j.goal = change.goal;
        j.version++;
        j.observations = [];
        j.tool = undefined;
        j.catalog = undefined;
        j.network = change.network ?? j.network;
        j.write = change.write ?? j.write;
        j.paused = false;
        if (j.kind !== 'native') j.attempt.abort();
        break;
    }
    if (this.owns(j.id)) {
      j.state = j.paused || j.waiting ? 'waiting' : 'running';
      this.emit(j, j.paused ? '任务已暂停' : j.silent ? '静默处理中' : '任务已更新', change.op);
      this.notify(j);
    }
    return this.snapshot(j.id)[0];
  }
  private control(j: Job): Control {
    return {
      current: (): Policy => ({
        id: j.id,
        version: j.version,
        network: j.network,
        write: j.write,
        goal: j.goal,
        blocked: this.pending || j.paused || !this.owns(j.id),
      }),
      subscribe: (fn) => {
        j.subscribers.add(fn);
        return () => j.subscribers.delete(fn);
      },
      observe: (event) => {
        if (!this.owns(j.id) || event.version !== j.version) return;
        if (event.type === 'withheld') return;
        if (event.type === 'catalog') {
          j.catalog = event.tools;
          return;
        }
        if (event.type === 'dispatch') j.tool = event.name;
        if (event.type === 'consumed') j.consumed = event.version;
        const { type, version, name, ok, callId, detail } = event;
        j.observations.push({
          type,
          version,
          name,
          ok,
          callId,
          detail: detail && !sensitive(detail) ? detail.slice(0, 460) : undefined,
        });
        if (type === 'result' && !j.silent && !j.detached && !j.paused && !this.pending)
          for (const fn of this.observers) fn(j.id);
        if (j.observations.length > 16) j.observations.shift();
        this.emit(
          j,
          type === 'consumed'
            ? '已按新要求继续'
            : (name ?? '工具') + (type === 'dispatch' ? ' 执行中' : ok ? ' 已返回' : ' 未完成'),
          type,
          ok,
        );
      },
    };
  }
  async run(
    key: TurnKey,
    speech: AbortSignal,
    ask: (id: string, ...args: Parameters<DshScope['ask']>) => ReturnType<DshScope['ask']>,
    execute: Execute,
    work: Work = { kind: 'native', goal: 'DSH', write: true, network: true },
  ) {
    speech.throwIfAborted();
    if (this.active.some((j) => work.write === j.writer)) {
      const message = work.write ? '已有可写任务，新任务未启动' : '已有只读任务，新查询未启动';
      this.publish({ ...key, type: 'task.state', id: randomUUID(), stage: 'rejected', state: 'ended', message });
      throw Error(message);
    }
    const j: Job = {
      ...work,
      writer: work.write,
      key,
      id: randomUUID().slice(0, 8),
      version: 1,
      consumed: 1,
      paused: false,
      detached: false,
      waiting: 0,
      attempt: new AbortController(),
      observations: [],
      subscribers: new Set(),
      state: 'running',
    };
    this.jobs.set(j.id, j);
    for (const old of [...this.jobs.values()].slice(0, -12)) if (!this.owns(old.id)) this.jobs.delete(old.id);
    const control = this.control(j);
    const detach = () => {
      if (this.owns(j.id)) {
        j.detached = true;
        this.emit(j, '后台处理中');
      }
    };
    speech.addEventListener('abort', detach, { once: true });
    this.emit(j, '已启动');
    const scope: DshScope = {
      control,
      sessionId: randomUUID(),
      tool: (name) => {
        if (!this.owns(j.id)) return;
        j.tool = name;
        this.emit(j, '请求调用 ' + name);
      },
      ask: async (prompt, signal) => {
        if (!this.owns(j.id) || signal.aborted || (j.kind === 'native' && j.version !== j.consumed))
          return { cancelled: true };
        j.waiting++;
        j.state = 'waiting';
        this.emit(j, '等待确认');
        try {
          return await ask(j.id, prompt, signal);
        } finally {
          j.waiting--;
          if (this.owns(j.id) && !j.waiting && !j.paused) {
            j.state = 'running';
            this.emit(j, '处理中');
          }
        }
      },
    };
    try {
      for (;;) {
        const version = j.version;
        const signal = j.attempt.signal;
        let result: DshResult | undefined;
        try {
          if (j.kind !== 'native') await waitUntilReleased(control, signal);
          result = await execute(signal, scope);
          signal.throwIfAborted();
          await waitUntilReleased(control, signal);
        } catch (error) {
          if (j.kind === 'native' || version === j.version || !this.owns(j.id)) throw error;
        }
        if (j.kind !== 'native' && version !== j.version) {
          j.attempt = new AbortController();
          continue;
        }
        if (!result || (j.kind === 'native' && j.consumed !== j.version))
          throw Error('执行器未确认新目标，已停止交付旧结果');
        j.result = result;
        j.state = 'ended';
        this.last = j;
        this.emit(j, taskSummary(result));
        return result;
      }
    } catch (error) {
      if (this.owns(j.id)) {
        j.state = 'ended';
        this.emit(j, '任务中断，执行结果未核实');
      }
      throw error;
    } finally {
      speech.removeEventListener('abort', detach);
      j.subscribers.clear();
    }
  }
}

export async function waitUntilReleased(control: Control, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!control.current().blocked) return;
  await new Promise<void>((resolve, reject) => {
    const clean = () => {
      off();
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      clean();
      reject(signal.reason);
    };
    const off = control.subscribe(() => {
      if (!control.current().blocked) {
        clean();
        resolve();
      }
    });
    signal.addEventListener('abort', abort, { once: true });
  });
}
