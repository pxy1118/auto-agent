import { WorkerBridge, type Control } from './bridge.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness, type HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import type { ApprovalRequestResult, SdkUserQuestionRequest, SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-protocol';
import { fetchMetaFromResult, searchMetaFromResult } from '@deepseek-ai/dsh-tool-web';
import type { DshAnswer, DshPrompt } from '../shared/dsh.js';
import type { WebSource } from '../shared/protocol.js';
import { searchHits } from './web-search.js';

export const nativeCapabilities = '你可以通过 DSH 在当前工作区查找、读写文件，运行 PowerShell 命令、处理数据、写代码和验证结果，也能检索网页、读取链接、组合多步操作。技能、插件、MCP 和子任务以当前 SDK 环境实际提供的为准。';


export type DshScope = {
  control?:Control;
  tasks?:import('./tasks.js').TaskSlot;
  release?:()=>void;
  busy?: boolean;
  sessionId: string;
  tool: (name: string) => void;
  ask: (prompt: DshPrompt, signal: AbortSignal) => Promise<DshAnswer>;
  task?: (execute: (signal: AbortSignal, scope: DshScope) => Promise<DshResult>, work?:import('./tasks.js').Work) => Promise<DshResult>;
};
export type DshResult = {
  text: string; complete: boolean; usedTools: boolean; sources: WebSource[];
  tools: { name: string; status: 'ok' | 'error' | 'unknown' }[];
};
export function hasEvidence(result?: DshResult) {
  return !!result?.complete && result.usedTools && result.tools.length > 0 && result.tools.every(tool => tool.status === 'ok');
}
type Run = { scope?: DshScope; signal: AbortSignal; calls: Map<string, string>; sessionIds: Set<string> };
type Worker = { bridge:WorkerBridge; harness: DeepSeekHarness; sessions: Set<string> };

const patch = fileURLToPath(new URL('../../server/dsh-agent.patch.yml', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));

export class DshAgent {
  private worker?: Worker;
  private active?: Run;
  private tail = Promise.resolve();
  private readonly persisted = new Set<string>();

  constructor(private readonly provider: string, private readonly model: string, private readonly desktop=false) {}

  run(input: string, signal: AbortSignal, scope?: DshScope) {
    const current = this.tail.then(() => this.runTurn(input, signal, scope));
    this.tail = current.then(() => {}, () => {});
    return current;
  }

  async close() {
    const worker = this.worker;
    this.worker = undefined;
    try { await worker?.harness.close(); } finally { worker?.bridge.close(); }
  }

  private async startWorker() {
    if (this.worker) return this.worker;
    const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
    const workspace = resolve(process.env.AUTO_AGENT_DSH_WORKSPACE || appRoot);
    const primary = join(home, 'dsh-runtimes', 'dsh-primary-runtime');
    const bridge=new WorkerBridge();
    await bridge.open();
    const harness = new DeepSeekHarness({
      profile: 'sdk', patches: this.desktop?[patch,join(appRoot,'server','dsh-desktop.patch.yml')]:[patch], dshHome: process.env.AUTO_AGENT_DSH_AGENT_HOME || home,
      cwd: workspace, processCwd: workspace, provider: this.provider, model: this.model,
      initializeTimeoutMs: 25_000, approvalRequests: true,
      env: { ...process.env,
        FISH_PIPE:bridge.path, FISH_PIPE_TOKEN:bridge.token, FISH_DESKTOP:this.desktop?'1':'0',
        DSH_PERMISSION_MODE: 'workspace-write',
        DSH_MAX_TOKENS_AS_SUCCESS: 'false',
        AUTO_AGENT_DSH_CREDENTIAL_FILE: join(home, '.credentials.yaml'),
        DSH_PRIMARY_RUNTIME: process.env.DSH_PRIMARY_RUNTIME ?? (existsSync(join(primary, 'runtime.json')) ? primary : undefined),
      },
      onUserQuestion: (request, context) => this.question(request, context.signal),
    });
    harness.client.start();
    harness.client.onRequest(async (method, params) => {
      if (method !== 'approval/request') throw Error('DSH 发出了未知的客户端请求。');
      return this.approval(params);
    });
    this.worker = { bridge,harness, sessions: new Set() };
    return this.worker;
  }

  private async runTurn(input: string, signal: AbortSignal, scope?: DshScope): Promise<DshResult> {
    signal.throwIfAborted();
    const worker = await this.startWorker();
    const id = scope?.sessionId ?? randomUUID();
    const active: Run = { scope, signal, calls: new Map(), sessionIds: new Set([id]) };
    this.active = active;
    let closing: Promise<void> | undefined;
    const stop = () => { closing = this.close().catch(error => console.warn('[原生 DSH 取消]', String(error))); };
    signal.addEventListener('abort', stop, { once: true });
    let unbind: (()=>void)|undefined;
    let lost=false;
    try {
      signal.throwIfAborted();
      const fixed={id:randomUUID(),version:1,goal:input,write:true,network:true,blocked:false};
      const control=scope?.control??{current:()=>fixed,subscribe:()=>()=>{},observe:()=>{}};
      await Promise.all([worker.harness.start(),worker.bridge.wait(signal)]);
      const staleCalls=new Set<string>();
      unbind=worker.bridge.bind(id,{...control,observe:event=>{
        if(event.type==='withheld'&&event.callId){staleCalls.add(event.callId);return}
        if(event.type==='dispatch'&&event.name)scope?.tool(event.name);
        control.observe(event);
      }},()=>{lost=true;stop()});
      let session = worker.harness.session(id);
      if (this.persisted.has(id) && !worker.sessions.has(id)) session = await worker.harness.resumeSession(id);
      signal.throwIfAborted();
      const initial=control.current();
      if(initial.version>1){
        input='执行最新任务。'+JSON.stringify({goal:initial.goal,network:initial.network,write:initial.write});

      }
      const result = await session.run(input, { onNotification: notification => this.observe(id, worker, active, notification) });
      signal.throwIfAborted();
      if(lost) throw Error("DSH 控制连接中断，执行结果需要核对");
      const raw = result.finalResponse.trim();
      const text = raw.length > 14_000 ? raw.slice(0, 11_900) + '\n…（中间内容已截断）…\n' + raw.slice(-2000) : raw;
      const names = new Map(result.events.filter(event => event.type === 'tool/call').map(event => [event.data.callId, event.data.name]));
      const results = new Map(result.events.filter(event => event.type === 'tool/result')
        .map(event => [event.data.message.toolCallId, event.data.message.isError ? 'error' as const : 'ok' as const]));
      // The SDK records an intentionally withheld old proposal as a failed tool.
      // It wasn't dispatched. Keep genuine failures in the result.
      const tools = [...names].filter(([id])=>!staleCalls.has(id)).map(([id, name]) => ({ name, status: results.get(id) ?? 'unknown' as const }));
      const sources = result.events.flatMap(event => {
        if (event.type !== 'tool/result' || event.data.message.isError) return [];
        const name = names.get(event.data.message.toolCallId);
        if (name === 'web_search') return searchMetaFromResult(event.data.meta)?.sources ?? [];
        if (name !== 'web_fetch') return [];
        const page = fetchMetaFromResult(event.data.meta);
        return page && page.statusCode >= 200 && page.statusCode < 300 ? [{ url: page.url }] : [];
      });
      const evidence = searchHits({ sources, truncated: false });
      const cited = evidence.filter(source => text.includes(source.url));
      return { text: text || 'DSH 未返回结果。', complete: result.finishReason === 'completed' && !!text,
        usedTools: names.size > 0, tools,
        sources: (cited.length ? cited : evidence).slice(0, 4).map(({ title, url }) => ({ title, url })) };
    } catch (error) {
      if (!signal.aborted) await this.close().catch(failure => console.warn('[原生 DSH 关闭]', String(failure)));
      throw error;
    } finally {
      unbind?.();
      signal.removeEventListener('abort', stop);
      if (this.active === active) this.active = undefined;
      await closing;
    }
  }

  private observe(id: string, worker: Worker, active: Run, notification: HarnessNotification) {
    if (notification.method !== 'session.event' || active.signal.aborted) return;
    if (typeof notification.params.sessionId === 'string') active.sessionIds.add(notification.params.sessionId);
    const event = notification.params.event as { type?: string; data?: { name?: unknown; callId?: unknown; arguments?: unknown } } | undefined;
    if (notification.params.sessionId === id && event?.type === 'turn/start') {
      worker.sessions.add(id);
      this.persisted.add(id);
    }
    if (event?.type !== 'tool/call' || typeof event.data?.name !== 'string') return;
    if (typeof event.data.callId === 'string' && typeof event.data.arguments === 'string') {
      active.calls.set(event.data.callId, event.data.arguments);
    }
    if(!active.scope?.control)active.scope?.tool(event.data.name);
  }

  private async approval(params: Record<string, unknown>): Promise<ApprovalRequestResult> {
    const run = this.active;
    if (!run?.scope || run.signal.aborted || typeof params.toolName !== 'string' ||
        typeof params.sessionId !== 'string' || !run.sessionIds.has(params.sessionId)) return { outcome: 'cancelled' };
    const call = typeof params.callId === 'string' ? run.calls.get(params.callId) : undefined;
    const reason = typeof params.reason === 'string' ? params.reason : '';
    const answer = await run.scope.ask({ id: randomUUID(), kind: 'approval', tool: params.toolName,
      detail: [reason, call].filter(Boolean).join('\n').slice(0, 12_000) }, run.signal);
    return { outcome: 'approved' in answer ? (answer.approved ? 'allowed-once' : 'rejected') : 'cancelled' };
  }

  private async question(request: SdkUserQuestionRequest, signal: AbortSignal): Promise<SdkUserQuestionResult> {
    const run = this.active;
    if (!run?.scope || run.signal.aborted || !run.sessionIds.has(request.sessionId)) return { cancelled: true };
    const answer = await run.scope.ask({ id: request.requestId, kind: 'question', questions: request.questions.map(question => ({
      id: question.id, question: question.question, detail: question.detail, options: question.options || [],
      multiSelect: question.multiSelect ?? false, allowCustom: !question.intent,
    })) }, AbortSignal.any([run.signal, signal]));
    return 'answers' in answer ? answer : { cancelled: true };
  }
}
