import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import { Conversation } from '../server/conversation.js';
import { DshModel, type SpeechRequest } from '../server/dsh.js';
import type { DshResult } from '../server/dsh-agent.js';
import { taskControl, taskSummary, TaskSlot } from '../server/tasks.js';
import type { TimedEvent } from '../shared/protocol.js';

async function collect<T>(source: AsyncIterable<T>) {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

const result: DshResult = { text: '编号是 BLUE-5847', complete: true, usedTools: true, sources: [], tools: [{ name: 'read', status: 'ok' }] };

function setup(outcome: DshResult = result) {
  const events: TimedEvent[] = [];
  const inputs: SpeechRequest[] = [];
  const signals: AbortSignal[] = [];
  const releases: (() => void)[] = [];
  const memory = new CharacterContext(new MemoryRepository(':memory:'));
  const call = new Conversation(1, 'auto', {
    async *reply(request) {
      inputs.push(request);
      if (request.user === '执行任务') {
        const receipt = await request.dsh!.task!(async (signal, scope) => {
          signals.push(signal);
          scope.tool('read');
          await new Promise<void>(resolve => releases.push(resolve));
          return outcome;
        });
        yield { type: 'text', text: receipt.text };
      } else if (request.user === '等待审批') {
        await request.dsh!.task!(async (signal, scope) => {
          signals.push(signal);
          const answer = await scope.ask({ id: 'approve', kind: 'approval', tool: 'test', detail: '测试' }, signal);
          return { ...result, text: JSON.stringify(answer) };
        });
        yield { type: 'text', text: '已回复' };
      } else yield { type: 'text', text: '今天好呀' };
    },
  }, undefined, memory, { publish: event => events.push(event) }, () => {}, () => {});
  const say = async (text: string) => { call.submit(text); await flush(); };
  const reply = (id: number) => events.flatMap(e => e.type === 'reply.delta' && e.turnId === id ? [e.text] : []).join('');
  return { call, events, signals, inputs, releases, say, reply, close: () => { call.end(); memory.close(); } };
}

test('进度与闲聊不会取消执行，旧任务只交付一次且不抢回发言权', async t => {
  const h = setup();
  t.after(h.close);
  await h.say('执行任务');
  await h.say('你做到哪一步了？');
  assert.match(h.reply(2), /read/);
  await h.say('我叫了份外卖');
  assert.ok(h.inputs[0].signal.aborted);
  assert.equal(h.signals[0].aborted, false);
  assert.equal(h.inputs[1].dsh?.busy, true);
  assert.match(h.reply(3), /今天/);
  h.releases[0]();
  await flush();
  assert.equal(h.reply(1), '');
  assert.deepEqual(h.events.flatMap(e => e.type === 'task.state' && e.result ? [e.result] : []), [result.text]);
  await h.say('刚才的结果是什么？');
  assert.equal(h.reply(4), result.text);
  assert.equal(h.signals.length, 1);
  assert.equal(h.call.working, false);
});

test('任务审批跨话轮保持有效，显式拒绝不会被附和替代', async t => {
  const h = setup();
  t.after(h.close);
  await h.say('等待审批');
  await h.say('嗯嗯');
  assert.equal(h.signals[0].aborted, false);
  assert.ok(!h.events.some(e => e.type === 'dsh.prompt.closed'));
  h.call.answerDsh('approve', { approved: false });
  await flush();
  assert.ok(h.events.some(e => e.type === 'task.state' && e.result === '{"approved":false}'));
  assert.equal(h.call.working, false);
});

test('取消、旧任务按钮、结束通话分别作用于正确的任务，迟到结果不回流', async t => {
  const h = setup();
  t.after(h.close);
  await h.say('执行任务');
  const old = h.events.find(e => e.type === 'task.state');
  assert.ok(old && old.type === 'task.state');
  await h.say('取消刚才的任务');
  assert.ok(h.signals[0].aborted);
  await h.say('执行任务');
  h.call.cancelTask(old.id);
  assert.ok(!h.signals[1].aborted);
  h.call.end();
  assert.ok(h.signals[1].aborted);
  h.releases.forEach(release => release());
  await flush();
  assert.ok(!h.events.some(e => e.type === 'task.state' && e.result));
});

test('混合意图保留本轮新事实，遗忘后更换 DSH 会话且不重放旧上下文', async t => {
  const h = setup();
  t.after(h.close);
  await h.say('记住，我的短片叫纸鲸，然后帮我写一句宣传语。');
  assert.equal(h.inputs[0].user, '帮我写一句宣传语。');
  assert.equal(h.inputs[0].context.confirmedFact, '我的短片叫纸鲸');
  await h.say('我的短片叫什么名字？');
  assert.equal(h.reply(2), '叫「纸鲸」。');
  await h.say('把我的短片名改成海盐');
  await h.say('我的短片叫什么名字？');
  assert.equal(h.reply(4), '叫「海盐」。');
  await h.say('我之前让你记住的短片叫什么名了？');
  assert.equal(h.reply(5), '叫「海盐」。');
  await h.say('你好吗');
  assert.notEqual(h.inputs[0].dsh?.sessionId, h.inputs[1].dsh?.sessionId);
  assert.doesNotMatch(JSON.stringify(h.inputs[1].context), /纸鲸/);
  await h.say('忘掉海盐');
  await h.say('你好吗');
  assert.notEqual(h.inputs[1].dsh?.sessionId, h.inputs[2].dsh?.sessionId);
  assert.doesNotMatch(JSON.stringify(h.inputs[2].context), /纸鲸|海盐/);
});

test('工具失败、部分失败和无回执区分显示', () => {
  const error = { name: 'read', status: 'error' as const };
  assert.match(taskSummary({ ...result, tools: [error] }), /失败/);
  assert.match(taskSummary({ ...result, tools: [...result.tools, error] }), /部分/);
  assert.match(taskSummary({ ...result, tools: [{ name: 'read', status: 'unknown' }] }), /没核实/);
});

test('被插话的长结果只供明确追问，失败原因与来源留在当前对话，更正后失效', async t => {
  const outcome: DshResult = {
    ...result, text: 'output/report.txt\n缺少第 3 行。', tools: [{ name: 'read', status: 'error' }],
    sources: [{ title: '资料', url: 'https://example.org/report' }],
  };
  const h = setup(outcome);
  t.after(h.close);
  await h.say('记住，我的短片叫纸鲸');
  await h.say('执行任务');
  await h.say('刚才的结果是什么');
  assert.match(h.reply(3), /还在处理/);
  h.releases[0]();
  await flush();
  await h.say('我刚吃完饭');
  assert.equal(h.inputs.at(-1)!.review, undefined);
  assert.doesNotMatch(JSON.stringify(h.inputs.at(-1)!.context), /report.txt/);
  await h.say('刚才的任务为什么失败了？');
  assert.deepEqual(h.inputs.at(-1)!.review, { kind: 'explain', receipt: outcome });
  const model = new DshModel();
  // No SDK, model, or network is opened for replaying the original text or links.
  await h.say('刚才的结果是什么？');
  const output = await collect(model.reply(h.inputs.at(-1)!, 'native'));
  assert.deepEqual(output[0], { type: 'reply.sources', sources: outcome.sources });
  assert.deepEqual(output[1], { type: 'text', text: '工具执行失败。\n' + outcome.text });
  await h.say('任务结果的来源呢？');
  const sources = await collect(model.reply(h.inputs.at(-1)!, 'auto'));
  assert.deepEqual(sources[0], output[0]);
  assert.equal(h.signals.length, 1);
  await h.say('忘掉纸鲸');
  await h.say('解释一下刚才的结果');
  assert.equal(h.inputs.at(-1)!.review, undefined);
});

test('原生闲聊被打断不会覆盖上一次工具结果，新工作不能被误判为只读追问', async () => {
  const slot = new TaskSlot(() => {});
  const key = { turnId: 1, generation: 1 };
  const speech = new AbortController();
  const ask = async () => ({ cancelled: true as const });
  await slot.run(key, speech.signal, ask, async () => result);
  await slot.run({ ...key, turnId: 2 }, speech.signal, ask, async () => {
    speech.abort();
    return { ...result, tools: [], usedTools: false, text: '晚上好' };
  });
  assert.equal(slot.control('刚才的结果呢'), result.text);
  assert.deepEqual(slot.control('解释一下刚才的结果'), { kind: 'explain', receipt: result });
  for (const text of ['重新执行刚才的任务', '重新查一下结果', '用 DSH 修复刚才的报错', '把结果写到文件里', '解释一下刚才的结果，然后修改项目']) {
    assert.equal(taskControl(text), undefined, text);
  }
});
