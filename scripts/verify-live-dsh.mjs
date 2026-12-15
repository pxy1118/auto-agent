// Real DSH, synthetic workspace and memory. Playback receipts use a local stub.
import { DshModel } from '../dist/server/dsh.js';
import { Conversation } from '../dist/server/conversation.js';
import { CharacterContext } from '../dist/modules/character/context.js';
import { MemoryRepository } from '../dist/modules/character/memory.js';
import { resolve } from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const root = resolve(process.env.AUTO_AGENT_REPORT_DIR ?? 'output/verification');
mkdirSync(root, { recursive: true });
const out = mkdtempSync(resolve(root, 'dsh-live-'));
const cwd = resolve(out, 'workspace');
mkdirSync(cwd);
process.env.AUTO_AGENT_DSH_WORKSPACE = cwd;
process.env.AUTO_AGENT_DSH_AGENT_HOME = resolve(out, 'dsh');
writeFileSync(resolve(cwd, 'sample.txt'), '任务编号 BLUE-5847\n总计 16 项，已完成 13 项，待处理 3 项。');
const model = new DshModel();
const ctx = new CharacterContext(new MemoryRepository(resolve(out, 'profile.sqlite')), model.tagMemory.bind(model));
const events = [];
const synth = {
  async *speech() {
    yield Buffer.alloc(24000);
  },
};
const c = new Conversation(
  1,
  'auto',
  model,
  synth,
  ctx,
  {
    publish(e) {
      events.push(e);
      if (e.type === 'dsh.prompt') setImmediate(() => c.answerDsh(e.prompt.id, { cancelled: true }));
      if (e.type === 'audio.end')
        setImmediate(() => {
          const ack = (phase, playedSamples) => c.receipt({ ...e, type: 'playback', phase, playedSamples });
          ack('started', 1);
          ack('finished', e.totalSamples);
        });
    },
  },
  () => {},
  () => {},
);
async function waitFor(test) {
  for (let i = 0; i < 2400; i++) {
    if (events.some(e => e.type === 'error')) throw Error(events.find(e => e.type === 'error').message);
    const e = events.find(test);
    if (e) return e;
    await delay(25);
  }
  throw Error('Timeout: ' + test);
}
const done = n => waitFor(e => e.type === 'turn.done' && e.turnId === n);
try {
  console.log(out);
  await model.open();
  c.start();
  c.submit('请用 DSH 的 read 工具读取当前工作区的 sample.txt，只读一次，告诉我任务编号和待处理的数量。');
  await waitFor(e => e.type === 'dsh.tool' && e.name !== 'dsh_agent');
  c.submit('你做到哪一步了？');
  await done(2);
  c.submit('我今天过得挺开心的。');
  const chat = await done(3);
  const task = await waitFor(e => e.type === 'task.state' && e.state === 'ended');
  assert.match(task.result ?? '', /BLUE-5847/iu);
  const announcement = await waitFor(e => e.type === 'task.announcement');
  assert.equal(announcement.id, task.id);
  assert.ok(announcement.at - Math.max(chat.at, task.at) >= 1485);
  await done(4);
  c.submit('刚才的结果是什么？');
  await done(5);
  await delay(1700);
  const tools = events.filter(e => e.type === 'dsh.tool').map(e => e.name);
  assert.equal(tools.filter(name => /read/iu.test(name)).length, 1);
  assert.equal(events.filter(e => e.type === 'task.announcement').length, 1);
  assert.equal(events.filter(e => e.type === 'task.state' && e.state === 'ended').length, 1);
  assert.match(
    events
      .filter(e => e.type === 'sentence.ready' && e.turnId === 5)
      .map(e => e.text)
      .join(''),
    /BLUE-5847/iu,
  );
  writeFileSync(resolve(cwd, 'cancel.txt'), '独立的取消用例。');
  c.submit('请用 DSH 的 read 工具读取工作区的 cancel.txt，读一次即可。');
  const second = await waitFor(e => e.type === 'task.state' && e.turnId === 6 && e.state === 'running');
  c.cancelTask(task.id);
  assert.ok(c.working);
  c.cancelTask(second.id);
  await waitFor(e => e.type === 'task.state' && e.id === second.id && e.state === 'cancelled');
  await delay(1800);
  assert.equal(c.working, false);
  assert.equal(events.filter(e => e.type === 'task.state' && e.id === second.id && e.state === 'ended').length, 0);
  assert.equal(events.filter(e => e.type === 'task.announcement').length, 1);
  console.log('PASS', tools, announcement.at - Math.max(chat.at, task.at), 'cancelled second job');
} finally {
  c.end();
  ctx.close();
  await model.close();
  writeFileSync(resolve(out, 'events.json'), JSON.stringify(events, null, 2));
}
