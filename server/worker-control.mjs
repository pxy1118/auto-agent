// Loaded inside the native SDK profile. Keep stdout exclusively for the SDK.
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

export const inject = ['tools', 'agents'];
const read = new Set(['read', 'glob', 'grep', 'ask_user_question']);
const web = new Set(['web_search', 'web_fetch']);
const file = new Set(['write', 'edit', 'apply_patch']);
export function denial(p, name, version) {
  if (!p || p.version !== version) return 'Expired task step. Replan from the latest user instruction.';
  if(process.env.FISH_DESKTOP==='1') {
    if(name==='ask_user_question'||(name==='cua'&&p.write&&version===1))return;
    return 'Desktop task only. Use cua on the approved application. A changed task requires a new approval.';
  }
  if(name==='cua_run_code'||name==='cua')return 'Desktop approval required';
  if (read.has(name)) return;
  if (web.has(name)) return p.network ? undefined : 'Network disabled';
  if (file.has(name)) return p.write ? undefined : 'Read only';
  if (!p.write || !p.network) return 'Tool unavailable under current restrictions';
}
export function apply(ctx) {
  const socket = connect(process.env.FISH_PIPE);
  const send = (message) => socket.write(JSON.stringify(message) + '\n');
  const token = process.env.FISH_PIPE_TOKEN;
  delete process.env.FISH_PIPE_TOKEN;
  delete process.env.FISH_PIPE;
  const permits = new Map(),
    revisions = new Map(),
    steps = new WeakMap(),
    calls = new WeakMap();
  let policy,
    initialVersion,
    deferred,
    sequence = 0;
  const reset = () => {
    policy = undefined;
    deferred = undefined;
    for (const finish of permits.values()) finish(false);
    permits.clear();
    revisions.clear();
  };
  socket.on('error', () => socket.destroy());
  socket.on('close', reset);
  ctx.on('dispose', () => {
    reset();
    socket.destroy();
  });
  createInterface({ input: socket }).on('line', (line) => {
    try {
      const m = JSON.parse(line);
      if (m.type === 'permit') return permits.get(m.seq)?.(m.allowed);
      if (m.type === 'clear') return reset();
      if (m.type !== 'policy') return;
      const previous = policy;
      policy = m;
      if (previous?.id !== m.id) {
        initialVersion = m.version;
        return;
      }
      if (m.version === previous.version) return;
      const agent = ctx.agents.list().find((a) => a.session.id === m.session);

      const message = createUserMessage({
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text:
              '任务修订，替换冲突的旧要求。遵守新范围，核对已完成的步骤，不重复副作用。' +
              JSON.stringify({ goal: m.goal, write: m.write, network: m.network }),
          },
        ],
      });
      revisions.set(message.id, m.version);
      if (!agent || agent.status === 'idle') deferred = message;
      else {
        deferred = undefined;
        agent.steer(message);
      }
    } catch {
      socket.destroy();
    }
  });
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const initial = policy;
    if (deferred && initial?.session === agent.session.id) {
      agent.steer(deferred);
      deferred = undefined;
    }
    const decision = await next();
    if (decision.kind !== 'enter' || !initial) return decision;
    const previous = steps.get(agent);
    let version = previous?.id === initial.id ? previous.version : initialVersion;
    if (agent.session.id === initial.session) {
      for (const message of messages)
        if (revisions.has(message.id)) {
          version = revisions.get(message.id);
          revisions.delete(message.id);
          send({ type: 'consumed', id: initial.id, version });
        }
    }
    if (previous?.id !== initial.id && agent.session.id === initial.session) {
      if (initialVersion > 1) send({ type: 'consumed', id: initial.id, version: initialVersion });
      const tools = ctx.tools
        .getAll(agent)
        .filter((t) => !denial(initial, t.name, initial.version))
        .map((t) => ({ name: t.name, description: String(t.description ?? '').slice(0, 240) }));
      send({ type: 'catalog', id: initial.id, version, tools });
    }
    steps.set(agent, { id: initial.id, version });
    return decision;
  });
  const check = (exec) => {
    const step = steps.get(exec.agent);
    if (!policy || step?.id !== policy.id || socket.destroyed) return 'No active task binding';
    return denial(policy, exec.name, step.version);
  };
  const reportStale = (exec) => {
    const step = steps.get(exec.agent);
    if (step && policy && step.id === policy.id && step.version !== policy.version)
      send({ type: 'withheld', ...step, name: exec.name, callId: exec.callId });
  };
  ctx.tools.guard((exec) => {
    reportStale(exec);
    return check(exec);
  });
  ctx.on('tools/execute', async (exec, next) => {
    const step = steps.get(exec.agent);
    const seq = ++sequence;
    const allowed =
      !check(exec) &&
      !exec.signal.aborted &&
      (await new Promise((resolve) => {
        const abort = () => finish(false);
        const finish = (value) => {
          permits.delete(seq);
          exec.signal.removeEventListener('abort', abort);
          resolve(value);
        };
        permits.set(seq, finish);
        exec.signal.addEventListener('abort', abort, { once: true });
        send({ type: 'permit', seq, ...step });
      }));
    if (!allowed || check(exec) || policy.blocked || exec.signal.aborted) {
      reportStale(exec);
      return { isError: true, content: [{ type: 'text', text: 'Operation withheld. Recheck current task.' }] };
    }
    const meta = { ...step, name: exec.name, callId: exec.callId };
    calls.set(exec.token, meta);
    send({ type: 'dispatch', ...meta, detail: JSON.stringify(exec.arguments)?.slice(0, 300) });
    return next();
  });
  ctx.on('tools/result', (exec, result) => {
    const meta = calls.get(exec.token);
    if (meta)
      send({
        type: 'result',
        ...meta,
        ok: !result.isError,
        detail: result.content
          ?.filter((x) => x.type === 'text')
          .map((x) => x.text)
          .join(' ')
          .slice(0, 460),
      });
  });
  send({ token });
}
