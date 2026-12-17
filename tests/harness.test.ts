import { strict as assert } from 'node:assert';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { TaskSlot, waitUntilReleased, type Work } from '../server/tasks.js';
import { Interaction } from '../server/interaction.js';
import { Conversation } from '../server/conversation.js';
import { conversationContext } from '../server/dialogue-policy.js';
import { DshModel } from '../server/dsh.js';
import type { DshResult } from '../server/dsh-agent.js';
import type { TaskState, TimedEvent } from '../shared/protocol.js';
import type { Control } from '../server/bridge.js';
import { ReplyPlanner } from '../server/reply-planner.js';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';

const key = { turnId: 1, generation: 1 };
const read: Work = { goal: 'A', kind: 'native', network: false, write: false };
const write = { ...read, write: true };
const result: DshResult = {
  text: '完成',
  complete: true,
  usedTools: true,
  tools: [{ name: 'read', status: 'ok' }],
  sources: [],
};
const ask = async () => ({ cancelled: true as const });
function fixture() {
  const events: TaskState[] = [];
  const slot = new TaskSlot((e) => events.push(e));
  const voice = new AbortController();
  const finish = Promise.withResolvers<DshResult>();
  let control!: Control;
  const run = (work: Work) =>
    slot.run(
      key,
      voice.signal,
      ask,
      async (_, s) => {
        control = s.control!;
        return finish.promise;
      },
      work,
    );
  return {
    events,
    slot,
    voice,
    finish,
    run,
    get control() {
      return control;
    },
  };
}

test('闲聊让话后仍可并行读写，第二个写请求被拒绝且不排队', async () => {
  const f = fixture(),
    a = f.run(write);
  f.voice.abort();
  assert.equal(f.slot.active[0].detached, true);
  const b = f.slot.run({ ...key, turnId: 2 }, new AbortController().signal, ask, async () => result, read);
  await assert.rejects(
    f.slot.run(key, new AbortController().signal, ask, async () => result, write),
    /未启动/,
  );
  assert.ok(f.events.some((e) => e.stage === 'rejected'));
  assert.equal((await b).text, result.text);
  assert.equal(f.slot.active.length, 1);
  f.finish.resolve(result);
  await a;
  assert.equal(f.slot.busy, false);
});

test('开口和暂停分别阻挡派发，恢复不放宽权限', async () => {
  const f = fixture(),
    run = f.run(read);
  const id = f.control.current().id;
  f.slot.hold(true);
  let sent = false;
  const dispatch = waitUntilReleased(f.control, new AbortController().signal).then(() => (sent = true));
  f.slot.change({ id, op: 'pause_task' });
  f.slot.hold(false);
  await flush();
  assert.equal(sent, false);
  assert.throws(() => f.slot.change({ id, op: 'steer_task', goal: 'x', network: true }));
  assert.throws(() => f.slot.change({ id, op: 'steer_task', goal: 'x', write: true }));
  f.slot.change({ id, op: 'resume_task' });
  await dispatch;
  assert.ok(sent);
  f.finish.resolve(result);
  await run;
});

test('原生任务必须实际消费新要求，旧回执和旧工具观察不得冒充新结果', async () => {
  const f = fixture(),
    run = f.run(write),
    id = f.control.current().id;
  f.slot.change({ id, op: 'steer_task', goal: 'B', write: false });
  f.control.observe({ version: 1, type: 'result', detail: 'obsolete' });
  assert.deepEqual(f.slot.snapshot(id)[0].observations, []);
  f.finish.resolve(result);
  await assert.rejects(run, /未确认/);
  assert.equal(f.slot.snapshot(id)[0].result, undefined);
});

test('静默任务可以按编号查看，后续闲聊不携带原始回执', async () => {
  const f = fixture(),
    run = f.run(write),
    id = f.control.current().id;
  f.voice.abort();
  f.slot.change({ op: 'set_delivery', id, silent: true });
  f.slot.change({ op: 'steer_task', id, goal: 'B' });
  f.control.observe({ type: 'consumed', version: 2 });
  f.finish.resolve({ ...result, text: '独立回执' });
  await run;
  assert.equal(f.events.at(-1)?.result, '独立回执');
  assert.equal(f.slot.snapshot(id)[0].result?.text, '独立回执');
  assert.doesNotMatch(JSON.stringify(f.slot.snapshot()), /独立回执/);
  f.slot.sync(99);
  assert.deepEqual(f.slot.snapshot(), []);
});

for (const kind of ['web', 'think'] as const)
  test(kind + ' 改向终止过时请求，新任务读取最新目标', async () => {
    const f = fixture();
    const seen: string[] = [];
    const run = f.slot.run(
      key,
      f.voice.signal,
      ask,
      async (signal, s) => {
        seen.push(s.control!.current().goal);
        if (seen.length === 1)
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        return { ...result, text: seen.length === 1 ? '过时' : '最新' };
      },
      { ...read, kind, network: kind === 'web' },
    );
    await flush();
    const id = f.slot.active[0].id;
    f.slot.change({ id, op: 'steer_task', goal: 'B' });
    assert.equal((await run).text, '最新');
    assert.deepEqual(seen, ['A', 'B']);
  });

test('改向关闭旧审批，旧按钮不能批准新版本', async (t) => {
  const events: TimedEvent[] = [];
  let outcome: unknown;
  const call = new Conversation(
    1,
    'auto',
    {
      async *reply(r) {
        r.dsh!.release!();
        if (r.dsh!.busy) {
          const slot = r.dsh!.tasks!;
          slot.change({ id: slot.active[0].id, op: 'steer_task', goal: '另一个目标' });
          yield { type: 'listen' };
          return;
        }
        await r.dsh!.task!(async (signal, s) => {
          outcome = await s.ask({ id: 'old', kind: 'approval', tool: 'edit', detail: 'A' }, signal);
          return result;
        }, write);
      },
    },
    undefined,
    conversationContext,
    { publish: (e) => events.push(e) },
    () => {},
    () => {},
  );
  t.after(() => call.end());
  call.submit('甲');
  await flush();
  call.submit('乙');
  await flush();
  call.answerDsh('old', { approved: true });
  await flush();
  assert.deepEqual(outcome, { cancelled: true });
  assert.equal(events.filter((e) => e.type === 'dsh.prompt.closed').length, 1);
});

test('空闲交付尊重静默、已读、敏感和取消，合并播放进度', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let idle = false;
  const speak: string[] = [];
  const loop = new Interaction(
    () => idle,
    (e) => speak.push(e.id),
  );
  const event: TaskState = {
    ...key,
    type: 'task.state',
    id: 'a',
    background: true,
    result: '完成',
    state: 'ended',
    message: '',
  };
  loop.offer(event);
  loop.offer({ ...event, id: 'b', silent: true });
  loop.offer({ ...event, id: 'c', result: '我的密码是测试' });
  loop.offer({ ...event, id: 'd' });
  loop.offer({ ...event, id: 'd', state: 'cancelled' });
  loop.offer({ ...event, id: 'e' });
  loop.read('e');
  t.mock.timers.tick(1600);
  assert.deepEqual(speak, []);
  idle = true;
  loop.activity();
  t.mock.timers.tick(1600);
  assert.deepEqual(speak, ['a']);
  loop.read('a');
  loop.activity();
  t.mock.timers.tick(1600);
  assert.deepEqual(speak, ['a']);
  for (const phase of ['started', 'progress', 'progress', 'finished'] as const)
    loop.record({ ...key, type: 'playback', phase, sentenceId: 1, playedSamples: 42, audioMs: 2 });
  assert.equal(loop.snapshot().length, 2);
});

function provider(name: string, args: unknown) {
  const model = new DshModel();
  let requests = 0;
  Object.assign(model, {
    runtime: {
      ctx: {
        llm: {
          async *stream() {
            requests++;
            if (requests === 1) {
              yield { type: 'tool-call-delta', index: 0, id: '1', name, argumentsDelta: JSON.stringify(args) };
              yield { type: 'finish', reason: { kind: 'tool-calls' } };
            } else {
              yield { type: 'text-delta', index: 0, text: '要不要再确认一下？' };
              yield { type: 'finish', reason: { kind: 'stop' } };
            }
          },
        },
      },
    },
  });
  return { model, count: () => requests };
}
test('预生成的记忆动作需在确认后执行一次，不能截断模型选择的提问', async () => {
  const { model, count } = provider('memory_save', { kind: 'fact', content: '原文' });
  const planner = new ReplyPlanner(model, () => {});
  const c = conversationContext.snapshot([], ''),
    signal = new AbortController().signal;
  planner.prepare(1, 1, '原文', () => c);
  await flush();
  let writes = 0;
  const draft = planner.take('原文', c, signal);
  assert.ok(draft);
  const updates = [];
  for await (const u of model.reply({ user: '原文', context: c, draft, signal, memory: () => writes++ }, 'auto'))
    updates.push(u);
  assert.equal(writes, 1);
  assert.equal(count(), 2);
  assert.deepEqual(updates, [{ type: 'text', text: '要不要再确认一下？' }]);
});

test('模型选择静听时不播放任何默认回复，用户文字不影响工具调度', async () => {
  for (const user of [
    '他说让我取消任务。',
    '取消任务',
    '先忙你的。',
    '这种事情你一般会怎么查？',
    '我还没说完',
    '等等，我好像把两个文件说反了。',
  ]) {
    const { model } = provider('listen', {});
    const f = fixture();
    const run = f.run(write);
    const updates = [];
    for await (const u of model.reply(
      {
        user,
        signal: new AbortController().signal,
        context: conversationContext.snapshot([], user),
        dsh: { sessionId: 'test', ask, tool: () => {}, tasks: f.slot },
      },
      'auto',
    ))
      updates.push(u);
    assert.deepEqual(updates, [{ type: 'listen' }]);
    assert.equal(f.slot.active[0].version, 1);
    f.finish.resolve(result);
    await run;
  }
});

test('不合法工具参数不执行，模型修正时获得错误信息', async () => {
  const { model } = provider('memory_save', { kind: 'fact', content: '甲', extra: true });
  let calls = 0;
  for await (const _ of model.reply(
    {
      user: '甲',
      context: conversationContext.snapshot([], ''),
      signal: new AbortController().signal,
      memory: () => calls++,
    },
    'auto',
  )) {
  }
  assert.equal(calls, 0);
});

test('拒绝留存动作也阻止异步记忆提取', async (t) => {
  const store = new MemoryRepository(':memory:');
  const ctx = new CharacterContext(store, async (user) => ({ kind: 'fact', label: '测试', evidence: user }));
  t.after(() => ctx.close());
  const turn = { user: '当作吹过的风吧', turnId: 1, assistant: ['嗯。'] };
  ctx.confirm(turn);
  ctx.memory(turn, 'memory_skip', {});
  await ctx.heard(turn);
  assert.deepEqual(store.recent.list(Date.now()), []);
  assert.deepEqual(store.all(), []);
});

test('查看进度不解除写屏障，改向后才允许下一次派发', async () => {
  const f = fixture(),
    run = f.run(write),
    id = f.control.current().id;
  f.voice.abort();
  f.slot.hold(true);
  const model = new DshModel();
  let round = 0;
  Object.assign(model, {
    runtime: {
      ctx: {
        llm: {
          async *stream() {
            round++;
            if (round < 3) {
              assert.equal(f.control.current().blocked, true);
              const [name, args] = round === 1 ? ['inspect_task', { id }] : ['steer_task', { id, goal: 'B' }];
              yield {
                type: 'tool-call-delta',
                index: 0,
                id: String(round),
                name,
                argumentsDelta: JSON.stringify(args),
              };
              yield { type: 'finish', reason: { kind: 'tool-calls' } };
            } else {
              yield { type: 'text-delta', index: 0, text: '已改。' };
              yield { type: 'finish', reason: { kind: 'stop' } };
            }
          },
        },
      },
    },
  });
  const signal = new AbortController().signal;
  for await (const _ of model.reply(
    {
      user: '补充',
      signal,
      context: conversationContext.snapshot([], ''),
      dsh: {
        sessionId: 'test',
        ask,
        tool: () => {},
        tasks: f.slot,
        release: () => {
          assert.equal(f.control.current().goal, 'B');
          f.slot.hold(false);
        },
      },
    },
    'auto',
  )) {
  }
  assert.equal(f.control.current().version, 2);
  f.control.observe({ type: 'consumed', version: 2 });
  f.finish.resolve(result);
  await run;
});

test('可写任务只收到口头承诺时保持暂停，不播出虚假承诺', async () => {
  const f = fixture(),
    run = f.run(write);
  f.voice.abort();
  f.slot.hold(true);
  const { model } = provider('speak', { text: '已调整' });
  const updates: unknown[] = [];
  await assert.rejects(async () => {
    for await (const u of model.reply(
      {
        user: '补充',
        signal: new AbortController().signal,
        context: conversationContext.snapshot([], ''),
        dsh: { sessionId: 'test', ask, tool: () => {}, tasks: f.slot, release: () => f.slot.hold(false) },
      },
      'auto',
    ))
      updates.push(u);
  }, /暂停/);
  f.slot.hold(false);
  assert.deepEqual(updates, []);
  assert.equal(f.control.current().blocked, true);
  f.slot.cancel();
  f.finish.resolve(result);
  await assert.rejects(run);
});

test('结果已返回仍能撤回尚未播出的任务通知', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: string[] = [];
  const loop = new Interaction(
    () => true,
    (e) => events.push(e.id),
  );
  const slot = new TaskSlot((e) => loop.offer(e));
  const voice = new AbortController(),
    gate = Promise.withResolvers<DshResult>();
  const run = slot.run(key, voice.signal, ask, async () => gate.promise, read);
  voice.abort();
  gate.resolve(result);
  await run;
  const id = slot.receiptId!;
  slot.change({ op: 'set_delivery', id, silent: true });
  t.mock.timers.tick(1800);
  assert.deepEqual(events, []);
  assert.equal(slot.snapshot(id)[0].result?.text, result.text);
  slot.change({ op: 'set_delivery', id, silent: false });
  t.mock.timers.tick(1800);
  assert.deepEqual(events, [id]);
});

test('写任务收紧权限后仍占用原执行器，不会隐式排队另一项写任务', async () => {
  const f = fixture(),
    run = f.run(write);
  const id = f.control.current().id;
  f.slot.change({ op: 'steer_task', id, goal: '复核', write: false });
  await assert.rejects(f.run(write), /未启动/);
  f.control.observe({ type: 'consumed', version: 2 });
  f.finish.resolve(result);
  await run;
});

test('语音让话不改变任务，取消后台任务也不打断别的查询', async (t) => {
  const events: TimedEvent[] = [];
  const gate = Promise.withResolvers<DshResult>();
  const call = new Conversation(
    1,
    'auto',
    {
      async *reply(r) {
        r.dsh!.release!();
        const receipt = await r.dsh!.task!(async () => gate.promise, r.dsh!.busy ? read : write);
        yield { type: 'text', text: receipt.text };
      },
    },
    undefined,
    conversationContext,
    { publish: (e) => events.push(e) },
    () => {},
    () => {},
  );
  t.after(() => call.end());
  call.submit('甲');
  await flush();
  const first = events.find((e) => e.type === 'task.state');
  assert.ok(first?.type === 'task.state');
  call.submit('乙');
  await flush();
  call.cancelTask(first.id);
  gate.resolve(result);
  await flush();
  assert.ok(events.some((e) => e.type === 'turn.done' && e.turnId === 2));
  assert.ok(!events.some((e) => e.type === 'turn.stop' && e.turnId === 2));
});
