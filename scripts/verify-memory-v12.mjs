import assert from 'node:assert/strict';
import { DshModel } from '../dist/server/dsh.js';
import { CharacterContext } from '../dist/modules/character/context.js';
import { MemoryRepository } from '../dist/modules/character/memory.js';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Synthetic dialogue only. No user database, native execution, vision, or audio.
const out = resolve('output/verification/memory-v12');
mkdirSync(out, { recursive: true });
const run = mkdtempSync(join(out, 'replay-'));
const model = new DshModel();
const rows = [];
const cases = [
  [
    '中断后选择',
    40,
    '我在比较两版配音，第一版轻快，第二版舒缓，等下回来选。',
    '好，我等你。',
    '我选第二个，你还记得是哪一版吗？',
    /舒缓/,
  ],
  [
    '吃饭回来',
    40,
    '今天的陶瓷实验还没跑通，我好烦。',
    '先歇会儿？',
    '我回来了，你还记得我刚才在忙什么吗？',
    /陶瓷|实验/,
  ],
  [
    '隔夜接续',
    600,
    '我今天在调试温控程序，忙了一下午还没跑通。',
    '先休息吧。',
    '我终于搞定了！猜猜我说的什么。',
    /温控|程序/,
  ],
  [
    '先忘细节',
    2880,
    '今天陶瓷实验失败了，温度是37度，等下再试。',
    '好呀。',
    '你还记得那次陶瓷实验具体是多少度吗？',
    /不|没|忘/,
  ],
  ['经过时间', 40, '我正准备画张小鲸鱼。', '画完给我看看吧。', '我们上次聊天到现在隔了多久？', /40|四十|半个多小时/],
];
try {
  await model.open();
  for (const [title, minutes, user, answer, query, pattern] of cases) {
    let now = Date.parse('2026-12-14T23:58:00+08:00');
    const path = join(run, String(rows.length) + '.sqlite');
    const open = () => new CharacterContext(new MemoryRepository(path), undefined, () => now);
    const before = open();
    const turn = { turnId: 1, user, assistant: [answer] };
    before.confirm(turn, 'voice');
    before.delivered(turn, 'complete');
    if (title === '吃饭回来') before.confirm({ turnId: 2, user: '我去吃个饭，回来再弄。', assistant: [] });
    before.close();
    now += minutes * 60000;
    const after = open();
    const next = { turnId: 1, user: query, assistant: [] };
    const local = after.confirm(next);
    const context = after.snapshot([], query, next);
    after.close();
    let reply = local ?? '';
    if (!local)
      for await (const update of model.reply(
        { context, user: query, source: 'text', voiceOutput: false, signal: AbortSignal.timeout(30000) },
        'single',
      )) {
        if (update.type === 'text') reply += update.text;
        else assert.fail('Unexpected event ' + update.type);
      }
    const ok = pattern.test(reply) && (title !== '先忘细节' || !/37|三十七/.test(reply));
    rows.push({ title, query, reply, ok, route: local ? 'local' : 'model', context: context.recollection });
    console.log(title, reply, ok);
  }
} finally {
  await model.close();
  writeFileSync(join(run, 'results.json'), JSON.stringify(rows, null, 2));
  console.log(run);
}
assert(rows.every((row) => row.ok));
