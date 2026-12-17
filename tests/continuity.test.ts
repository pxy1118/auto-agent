import { strict as assert } from 'node:assert';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import { type HeardTurn } from '../server/dialogue-policy.js';

function say(ctx: CharacterContext, user: string) {
  const turn: HeardTurn = { turnId: 1, user, assistant: ['听到了。'] };
  ctx.confirm(turn);
  return turn;
}

test('同名经历即使分类乱序也按用户说话时间串联，跨会话追问只关联唯一作品', async t => {
  const path = join(mkdtempSync(join(tmpdir(), 'fish-timeline-')), 'test.sqlite');
  let time = Date.parse('2026-12-11T10:00:00Z');
  let finish!: () => void;
  const first = new CharacterContext(new MemoryRepository(path), async user => {
    if (user.includes('第一版')) await new Promise<void>(resolve => { finish = resolve; });
    return { kind: 'episode', label: '作品进展', evidence: user };
  }, () => time++);
  const title = '我的短片叫《纸鲸》';
  const draft = '我终于把纸鲸的第一版做完了';
  const published = '今天我们终于把纸鲸发布了';
  first.memory(say(first, '记住，' + title),'memory_save',{kind:'project',content:title});
  const pending = first.heard(say(first, draft));
  await first.heard(say(first, published));
  finish();
  await pending;
  await first.heard(say(first, published + '！'));
  await first.heard(say(first, '我终于把海盐发布了'));
  assert.equal(first.store.all().length, 4);
  first.close();

  const ctx = new CharacterContext(new MemoryRepository(path), undefined, () => time);
  t.after(() => ctx.close());
  time += 86_400_000;
  const read = (query: string, history: HeardTurn[] = []) => ctx.snapshot(history, query).character.memories.map(m => m.content);
  assert.deepEqual(read('我的短片后来怎么样了？'), [title]);
  assert.deepEqual(read('纸鲸后来呢？'), [title, draft, published]);
  const recap = ctx.confirm({ turnId: 10, user: '你还记得我的短片后来怎么样了吗？', assistant: [] });
  assert.equal(recap, undefined);
  assert.equal(ctx.confirm({ turnId: 11, user: '纸鲸后来怎么样了，帮我写一份介绍', assistant: [] }), undefined);
  assert.match(ctx.snapshot([], '纸鲸进展如何？').system, /2026-12-12/);
  const entries=ctx.memory(say(ctx,'上次我们忙到哪了？'),'memory_recall',{query:'',kind:'episode'}).entries!;
  assert.deepEqual(new Set(entries.map(x=>x.content)),new Set([draft,published,'我终于把海盐发布了']));
  const turns = [say(ctx, '我的短片叫什么？'), say(ctx, '然后呢？')];
  assert.deepEqual(read('纸鲸', turns), [title, draft, published]);
  assert.deepEqual(read('今晚吃什么？', turns), []);
  const entry = ctx.store.all().find(row => row.content === published)!;
  ctx.store.revise(entry);
  assert.deepEqual(read('纸鲸后来怎么样了？'), [title, draft]);
  assert.deepEqual(read('那后来怎么样了？', turns), []);
  ctx.memory(say(ctx,'现在我的短片叫月光'),'memory_correct',{target:title,content:'我的短片叫月光'});
  assert.deepEqual(read('我的短片后来怎么样了？'), ['我的短片叫月光']);
});

test('分类中的经历可以与新偏好并存，未落库前的遗忘指令仍拦截迟到结果', async t => {
  const ctx = new CharacterContext(new MemoryRepository(':memory:'), async user =>
    ({ kind: 'episode', label: '经历', evidence: user }));
  t.after(() => ctx.close());
  const first = ctx.heard(say(ctx, '我终于把纸鲸发布了'));
  ctx.memory(say(ctx,'记住，以后你说话简洁点'),'memory_save',{kind:'preference',content:'以后你说话简洁点'});
  assert.deepEqual(ctx.snapshot([], '').preferences,['以后你说话简洁点']);
  await first;
  assert.equal(ctx.store.all().length, 2);
  const pending = ctx.heard(say(ctx, '我终于把海盐发布了'));
  assert.throws(()=>ctx.memory(say(ctx,'忘掉海盐'),'memory_forget',{target:'海盐'}));
  await pending;
  assert.equal(ctx.store.all().length, 2);
  assert.deepEqual(ctx.store.recall('海盐'), []);
});
