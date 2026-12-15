import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness, type HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import type { ApprovalRequestResult, SdkUserQuestionRequest, SdkUserQuestionResult } from '@deepseek-ai/dsh-sdk-protocol';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import { fetchMetaFromResult, searchMetaFromResult } from '@deepseek-ai/dsh-tool-web';
import type { DshAnswer, DshPrompt } from '../shared/dsh.js';
import type { WebSource } from '../shared/protocol.js';
import { searchHits } from './web-search.js';

export const nativeCapabilities = '你可以通过 DSH 在当前工作区查找、读写文件，运行 PowerShell 命令、处理数据、写代码和验证结果，也能检索网页、读取链接、组合多步操作。技能、插件、MCP 和子任务以当前 SDK 环境实际提供的为准。';
export const dshAgentTool: ToolSchema = {
  name: 'dsh_agent',
  description: nativeCapabilities + '用户委托实际任务时调用，原话和近期上下文会自动转交。即使没点名 DSH，也可以用已有工具组合完成，或先检查可行性。' +
    '只想聊天、问能力、问原理或听建议时直接回答。普通联网查天气和单次搜索用 web_search。不要用它操作角色。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
};

export type DshScope = {
  busy?: boolean;
  sessionId: string;
  tool: (name: string) => void;
  ask: (prompt: DshPrompt, signal: AbortSignal) => Promise<DshAnswer>;
  task?: (execute: (signal: AbortSignal, scope: DshScope) => Promise<DshResult>) => Promise<DshResult>;
};
export type DshResult = {
  text: string; complete: boolean; usedTools: boolean; sources: WebSource[];
  tools: { name: string; status: 'ok' | 'error' | 'unknown' }[];
};
export function hasEvidence(result?: DshResult) {
  return !!result?.complete && result.usedTools && result.tools.length > 0 && result.tools.every(tool => tool.status === 'ok');
}
type Run = { scope?: DshScope; signal: AbortSignal; calls: Map<string, string>; sessionIds: Set<string> };
type Worker = { harness: DeepSeekHarness; sessions: Set<string> };

const patch = fileURLToPath(new URL('../../server/dsh-agent.patch.yml', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));

// The SDK route and the planner use the same decision. Mentioning DSH in a
// quote, report or capability question is not a request to launch it.
export function nativeIntent(text: string): 'request' | 'discussion' | 'auto' {
  const value = text.normalize('NFKC').trim();
  const question = value.replace(/\s/gu, '').replace(/^(?:大肥鱼)?(?:你|DSH)?(?:现在|到底)?/iu, '');
  const skill = question.replace(/^(?:能不能|可不可以|可以|能|会不会|会)(?:直接|自己)?(?:(?:通过|使用|用)DSH)?(?:直接|帮我)?/iu, '');
  if (skill !== question &&
      /^(?:打开|访问|查看|看|读写|读|读取|写|修改|编辑|操作|运行|执行|控制)(?:本地|电脑上|工作区|我的)?的?(?:文件|目录|命令|程序|电脑|浏览器|代码|脚本|终端)(?:吗|么|嘛|呢)?[。?]*$/u.test(skill)) return 'discussion';
  const named = /\b(?:DSH|ask_user_question|plugin_manager|mcp__[\w-]+)\b/iu;
  if (!named.test(value)) return 'auto';
  const before = value.slice(0, value.search(named)).trim();
  if (/(?:不用|不要|不必|无需|禁止|不允许|不需要|不想|别|不许|没用|没让|不通过|不调用|不使用|不让|不交给)[^。！？!?]{0,24}(?:DSH|ask_user_question|plugin_manager|mcp__)/iu.test(value) ||
      /(?:如果|假如|假设|要是|比如|举例|例子|引用|台词|怎么|如何|为什么|[“「『"'‘])/u.test(before) ||
      /(?:这句话|什么意思|意味着什么|会怎样|会怎么样|有什么好处|有什么区别|有什么作用|是做什么|能做什么|只是问|只想了解)/u.test(value) ||
      /(?:^|[，,。！？!?\s])(?:我|他|她|我们|他们)(?:刚才|之前|以前|已经|曾经|昨天|今天|正在|刚|在)?(?:使用|调用|用|让|通过|交给)(?:原生的?)?$/u.test(before) ||
      /DSH\s*(?:都|还)?(?:能|可以|会)?(?:做什么|做哪些|干什么|干嘛|干啥|有(?:哪些|什么)(?:能力|功能|工具))/iu.test(value) ||
      /DSH\s*(?:可以吗|吗|么|呢|有什么用|是(?:什么|谁)|需要什么|[？?])[\s。？?]*$/iu.test(value) ||
      /(?:只|直接)(?:要|用)?(?:聊天|回答|解释|讲解)|不要执行|别执行|不要动手|别用|不用了/u.test(value)) return 'discussion';
  if (/(?:使用|调用|用|让|交给|通过)\s*(?:原生的?\s*)?DSH\b/iu.test(value) ||
      /^(?:请)?DSH\s*[,:]?\s*(?:能不能|可以|可不可以|能)?(?:请|帮我|替我|给我|查一下|查看|读取|打开|执行|运行|检查|列出)/iu.test(value) ||
      /(?:使用|调用|用|运行|执行).{0,16}\b(?:ask_user_question|plugin_manager|mcp__[\w-]+)\b/iu.test(value)) return 'request';
  return 'discussion';
}

export class DshAgent {
  private worker?: Worker;
  private active?: Run;
  private tail = Promise.resolve();
  private readonly persisted = new Set<string>();

  constructor(private readonly provider: string, private readonly model: string) {}

  run(input: string, signal: AbortSignal, scope?: DshScope) {
    const current = this.tail.then(() => this.runTurn(input, signal, scope));
    this.tail = current.then(() => {}, () => {});
    return current;
  }

  async close() {
    const worker = this.worker;
    this.worker = undefined;
    await worker?.harness.close();
  }

  private startWorker() {
    if (this.worker) return this.worker;
    const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
    const workspace = resolve(process.env.AUTO_AGENT_DSH_WORKSPACE || appRoot);
    const primary = join(home, 'dsh-runtimes', 'dsh-primary-runtime');
    const harness = new DeepSeekHarness({
      profile: 'sdk', patches: [patch], dshHome: process.env.AUTO_AGENT_DSH_AGENT_HOME || home,
      cwd: workspace, processCwd: workspace, provider: this.provider, model: this.model,
      initializeTimeoutMs: 25_000, approvalRequests: true,
      env: { ...process.env,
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
    this.worker = { harness, sessions: new Set() };
    return this.worker;
  }

  private async runTurn(input: string, signal: AbortSignal, scope?: DshScope): Promise<DshResult> {
    signal.throwIfAborted();
    const worker = this.startWorker();
    const id = scope?.sessionId ?? randomUUID();
    const active: Run = { scope, signal, calls: new Map(), sessionIds: new Set([id]) };
    this.active = active;
    let closing: Promise<void> | undefined;
    const stop = () => { closing = this.close().catch(error => console.warn('[原生 DSH 取消]', String(error))); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      let session = worker.harness.session(id);
      if (this.persisted.has(id) && !worker.sessions.has(id)) session = await worker.harness.resumeSession(id);
      signal.throwIfAborted();
      const result = await session.run(input, { onNotification: notification => this.observe(id, worker, active, notification) });
      signal.throwIfAborted();
      const raw = result.finalResponse.trim();
      const text = raw.length > 14_000 ? raw.slice(0, 11_900) + '\n…（中间内容已截断）…\n' + raw.slice(-2000) : raw;
      const names = new Map(result.events.filter(event => event.type === 'tool/call').map(event => [event.data.callId, event.data.name]));
      const results = new Map(result.events.filter(event => event.type === 'tool/result')
        .map(event => [event.data.message.toolCallId, event.data.message.isError ? 'error' as const : 'ok' as const]));
      const tools = [...names].map(([id, name]) => ({ name, status: results.get(id) ?? 'unknown' as const }));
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
    active.scope?.tool(event.data.name);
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
