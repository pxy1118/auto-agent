import { DshModel } from '../dist/server/dsh.js';
import { Conversation } from '../dist/server/conversation.js';
import { conversationContext } from '../dist/server/dialogue-policy.js';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
mkdirSync('output', { recursive: true });
const dir = mkdtempSync(join(process.cwd(), 'output', 'conversation-'));
const cwd = (process.env.AUTO_AGENT_DSH_WORKSPACE = join(dir, 'work'));
process.env.AUTO_AGENT_DSH_AGENT_HOME = join(dir, 'sdk');
mkdirSync(cwd);
for (const [file, key] of [
  ['first', 'A-31'],
  ['old', 'B-22'],
  ['new', 'C-13'],
])
  writeFileSync(join(cwd, file + '.txt'), key);
const model = new DshModel();
const events = [];
let redirected = false;
const call = new Conversation(
  1,
  'auto',
  model,
  undefined,
  conversationContext,
  {
    publish(e) {
      events.push(e);
      if (['task.state', 'error', 'turn.done', 'dsh.result'].includes(e.type))
        console.log(e.type, e.version, e.turnId, e.message ?? e.text ?? '');
      if (e.type === 'dsh.prompt') call.answerDsh(e.prompt.id, { cancelled: true });
      if (
        e.type === 'task.state' &&
        e.turnId === 1 &&
        e.operation === 'dispatch' &&
        e.tool === 'read' &&
        !redirected
      ) {
        redirected = true;
        queueMicrotask(() =>
          call.submit(
            '纠正一下，后面用 new.txt 取代 old.txt，把 new.txt 的编号原文写入 result.txt，原先的 old.txt 不要再读。不要联网。',
          ),
        );
      }
    },
  },
  () => {},
  () => {},
);
console.log(dir);
try {
  await model.open();
  const original = model.runtime.ctx.llm.stream.bind(model.runtime.ctx.llm);
  model.runtime.ctx.llm.stream = async function* (o) {
    const blocks = [];
    for await (const chunk of original(o)) {
      if (chunk.type === 'tool-call-delta')
        blocks[chunk.index] = (blocks[chunk.index] ?? '') + (chunk.name ?? '') + (chunk.argumentsDelta ?? '');
      yield chunk;
    }
    console.log('calls', blocks);
  };
  call.start();
  call.submit(
    '现在用 DSH 在工作区先单独 read 读取 first.txt，读完再新开一步读 old.txt，最后只将第二个文件中的编号写到 result.txt。不要联网，不要运行终端命令。',
  );
  const deadline = performance.now() + 100000;
  while (call.working && performance.now() < deadline) await delay(100);
  const rows = events.filter((e) => e.type === 'task.state');
  const result = rows.at(-1);
  const changed = rows.find((e) => e.operation === 'steer_task');
  const dispatched = rows.filter((e) => e.operation === 'dispatch');
  const next = dispatched[1];
  const feedback = events.find((e) => e.type === 'turn.confirmed' && e.turnId === 2);
  const measurements = {
    feedbackMs: changed?.at - feedback?.at,
    nextToolMs: next?.at - feedback?.at,
    totalMs: result?.at,
    usage: model.usage,
    dispatches: dispatched.map((e) => [e.version, e.tool]),
  };
  writeFileSync(join(dir, 'metrics.json'), JSON.stringify(measurements, null, 2));
  assert.equal(next?.version, 2);
  assert.equal(next.tool, 'read');
  assert.ok(redirected && rows.some((e) => e.version === 2));
  assert.ok(rows.some((e) => e.operation === 'consumed'));
  assert.ok(result.state === 'ended' && existsSync(join(cwd, 'result.txt')));
  assert.equal(readFileSync(join(cwd, 'result.txt'), 'utf8').trim(), 'C-13');
  console.log('PASS', model.usage);
} finally {
  call.end();
  await model.close();
  writeFileSync(join(dir, 'events.json'), JSON.stringify(events, null, 2));
}
