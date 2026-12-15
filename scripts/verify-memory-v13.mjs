import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DshModel } from '../dist/server/dsh.js';
import { Bge } from '../dist/modules/character/embedding.js';
import { MemoryRepository } from '../dist/modules/character/memory.js';
import { CharacterContext } from '../dist/modules/character/context.js';

const root = resolve('output/verification/memory-v13');
mkdirSync(root, { recursive: true });
const run = mkdtempSync(join(root, 'live-'));
const model = new DshModel();
const report = { requests: [], reads: [], notes: [], stats: {} };
let time = Date.now() - 2 * 86400000,
  turnId = 0;
const open = async () => {
  const encoder = await Bge.open(resolve('models/bge-small-zh-v1.5'));
  return new CharacterContext(new MemoryRepository(join(run, 'isolated.sqlite')), undefined, () => time, {
    encoder: Promise.resolve(encoder),
    model: async (system, data, signal) => {
      const start = performance.now();
      const answer = await model.memoryDecision(system, data, signal).catch((error) => {
        report.requests.push({
          route: data.user ? 'reflect' : 'recall',
          error: error.name,
          duration: Math.round(performance.now() - start),
        });
        throw error;
      });
      report.requests.push({
        route: data.user ? 'reflect' : 'recall',
        duration: Math.round(performance.now() - start),
        answer,
      });
      return answer;
    },
  });
};
let c = await open();
async function record(text, response) {
  const t = { turnId: ++turnId, user: text, assistant: [response] };
  c.confirm(t);
  c.delivered(t, 'complete');
  await c.heard(t);
  time += 120000;
}
async function query(user) {
  const t = { turnId: ++turnId, user, assistant: [] };
  c.confirm(t);
  const context = c.snapshot([], user, t);
  await c.enrich(context, t, AbortSignal.timeout(5000));
  let reply = '';
  for await (const update of model.reply(
    { user, context, source: 'text', voiceOutput: false, signal: AbortSignal.timeout(20000) },
    'single',
  )) {
    assert.equal(update.type, 'text');
    reply += update.text;
  }
  c.supersede(t);
  report.reads.push({ user, recollection: context.recollection, reply });
  console.log(user, reply);
  return context.recollection;
}
try {
  await model.open();
  await record('我去倒杯水，马上回来。', '好呀。');
  await record('论文又被退修了，改了好多遍，我真有点撑不住了。', '歇一会儿再慢慢改。');
  time += 86400000;
  await record(
    '昨天说的那篇文章终于被录用了！这是我第一次独立完成的科研成果，对我特别重要。',
    '太棒了！这次真不容易。',
  );
  await record('嗯嗯。', '嗯。');
  report.notes = [...c.store.semantic.all(time).values()];
  report.stats.write = c.cognition.status();
  c.close();
  time += 86400000;
  c = await open();
  const related = await query('我现在觉得自己特别没用，什么都做不好。');
  const unrelated = await query('长颈鹿为什么脖子那么长？');
  const explicit = await query('你还记得我最近自己努力了很久，最后办成了什么事吗？');
  report.stats.read = c.cognition.status();
  console.log(report.stats, report.notes);
  assert.match(JSON.stringify(related ?? {}), /录用|接收|发表/);
  // Remembering a success and choosing to mention it in a vulnerable moment are separate decisions.
  report.implicitMention = /录用|文章|论文|科研|改稿|退修|稿子/.test(report.reads[0].reply);
  assert.match(JSON.stringify(explicit ?? {}), /录用|接收|发表/);
  assert.match(report.reads[2].reply, /录用|接收|发表|被收|过稿/);
  assert.match(report.reads[2].reply, /文章|论文|科研|稿子/);
  assert.doesNotMatch(report.reads[0].reply, /不是第一次这样说|上次你也这么说|你总是这么说/);
  assert.doesNotMatch(report.reads[1].reply, /论文|录用|科研|退修/);
  assert.equal(unrelated, undefined);
  assert.ok(report.notes.some((n) => n.links.length > 0));
  assert.equal(report.stats.read.failures + report.stats.write.failures, 0);
  assert.equal(report.stats.read.vector, true);
} finally {
  c.close();
  await model.close();
  writeFileSync(join(run, 'results.json'), JSON.stringify(report, null, 2));
  console.log(run);
}
