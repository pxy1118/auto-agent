import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import { Conversation } from '../server/conversation.js';
import { DshModel, type SpeechRequest } from '../server/dsh.js';
import type { DshResult } from '../server/dsh-agent.js';
import { taskSummary, TaskSlot } from '../server/tasks.js';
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
      const jobs=request.dsh!.tasks!;
      const index=inputs.length;
      if(index===2 && jobs.busy && signals.length && releases.length && !events.some(e=>e.type==='dsh.prompt')) {
        yield {type:'text',text:jobs.snapshot()[0].tool!};return;
      }
      if(index===4&&jobs.receiptId){
        yield {type:'text',text:jobs.snapshot(jobs.receiptId)[0].result!.text!};return;
      }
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
  h.inputs[0].dsh!.tasks!.change({id:old.id,op:'cancel_task'});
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

test('工具失败、部分失败和无回执区分显示', () => {
  const error = { name: 'read', status: 'error' as const };
  assert.match(taskSummary({ ...result, tools: [error] }), /失败/);
  assert.match(taskSummary({ ...result, tools: [...result.tools, error] }), /部分/);
  assert.match(taskSummary({ ...result, tools: [{ name: 'read', status: 'unknown' }] }), /没核实/);
});
