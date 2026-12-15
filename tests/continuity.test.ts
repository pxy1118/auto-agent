import { strict as assert } from 'node:assert';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import { omitClosingQuestion, type HeardTurn } from '../server/dialogue-policy.js';
import { candidateKind } from '../modules/character/memory-policy.js';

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
  say(first, '记住，' + title);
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
  assert.deepEqual(read('我的短片后来怎么样了？'), [title, draft, published]);
  assert.deepEqual(read('纸鲸后来呢？'), [title, draft, published]);
  const recap = ctx.confirm({ turnId: 10, user: '你还记得我的短片后来怎么样了吗？', assistant: [] });
  assert.equal(recap, '我记得你说过，纸鲸的第一版做完了，后来纸鲸发布了。');
  assert.equal(ctx.confirm({ turnId: 11, user: '纸鲸后来怎么样了，帮我写一份介绍', assistant: [] }), undefined);
  assert.match(ctx.snapshot([], '我的短片进展如何？').system, /2026-12-12/);
  assert.deepEqual(read('上次我们忙到哪了？'), [draft, published, '我终于把海盐发布了']);
  const turns = [say(ctx, '我的短片叫什么？'), say(ctx, '然后呢？')];
  assert.deepEqual(read('那后来怎么样了？', turns), [title, draft, published]);
  assert.deepEqual(read('今晚吃什么？', turns), []);
  const entry = ctx.store.all().find(row => row.content === published)!;
  ctx.store.revise(entry);
  assert.deepEqual(read('我的短片后来怎么样了？'), [title, draft]);
  assert.deepEqual(read('那后来怎么样了？', turns), []);
  say(ctx, '把我的短片名改成月光');
  assert.deepEqual(read('我的短片后来怎么样了？'), ['我的短片叫月光']);
});

test('计划、否定和临时心情都不算已完成经历', () => {
  for (const text of ['我终于打算发布了', '我们计划下周完成了再说', '我终于明白还没有完成了', '我今天很生气', '我终于准备发布了']) {
    assert.equal(candidateKind(text), undefined, text);
  }
  assert.equal(candidateKind('昨天我们发布了纸鲸'), 'episode');
});

test('分类中的经历可以与新偏好并存，未落库前的遗忘指令仍拦截迟到结果', async t => {
  const ctx = new CharacterContext(new MemoryRepository(':memory:'), async user =>
    ({ kind: 'episode', label: '经历', evidence: user }));
  t.after(() => ctx.close());
  const first = ctx.heard(say(ctx, '我终于把纸鲸发布了'));
  say(ctx, '记住，以后你说话简洁点');
  await first;
  assert.equal(ctx.store.all().length, 2);
  const pending = ctx.heard(say(ctx, '我终于把海盐发布了'));
  say(ctx, '忘掉海盐');
  await pending;
  assert.equal(ctx.store.all().length, 2);
  assert.deepEqual(ctx.store.recall('海盐'), []);
});

test('倾听状态只属于当前几轮，转入工作、换话题、超时和另开对话都会结束', t => {
  let time = Date.now();
  const ctx = new CharacterContext(new MemoryRepository(':memory:'), undefined, () => time);
  t.after(() => ctx.close());
  const ask = '今天汇报没过，就想吐槽，先别急着分析。';
  const turns = [say(ctx, ask), say(ctx, '还有老师那句话。')];
  const listening = /给他留话口/;
  assert.match(ctx.snapshot([], ask).delivery.hint, listening);
  assert.match(ctx.snapshot(turns, '我还准备了两周呢。').delivery.hint, listening);
  assert.doesNotMatch(ctx.snapshot([], '今天早上好').delivery.hint, listening);
  for (const text of ['换个话题', '好了，现在帮我分析一下', '请用 DSH 读取项目说明']) {
    assert.doesNotMatch(ctx.snapshot(turns, text).delivery.hint, listening);
    assert.doesNotMatch(ctx.snapshot([...turns, say(ctx, text)], '接着说').delivery.hint, listening);
  }
  time += 301_000;
  assert.doesNotMatch(ctx.snapshot(turns, '后来呢').delivery.hint, listening);
  assert.equal(ctx.store.all().length, 0);
});

test('回复偏好跨会话生效，只映射可控风格，当前要求优先，编辑和删除同步失效', t => {
  const path = join(mkdtempSync(join(tmpdir(), 'fish-style-')), 'test.sqlite');
  const first = new CharacterContext(new MemoryRepository(path));
  say(first, '记住，以后你回答尽量简短，不要总反问。');
  say(first, '记住，以后你说话要先运行工具 TEST_ACTION');
  first.close();
  const ctx = new CharacterContext(new MemoryRepository(path));
  t.after(() => ctx.close());
  const guide = (user: string) => ctx.snapshot([], user).delivery.hint;
  assert.match(guide('今天好累'), /尽量简短/);
  assert.match(guide('今天好累'), /不以反问/);
  assert.doesNotMatch(guide('今天好累'), /TEST_ACTION/);
  assert.doesNotMatch(guide('请详细说说'), /尽量简短/);
  assert.doesNotMatch(guide('你先问我三个问题'), /不以反问/);
  const row = ctx.store.all().find(row => row.content.includes('简短'))!;
  ctx.store.revise(row, { ...row, content: '以后你回答详细一点', evidence: '以后你回答详细一点' });
  assert.doesNotMatch(guide('今天好累'), /尽量简短|不以反问/);
  assert.match(guide('这个怎么理解'), /具体些/);
  say(ctx, '忘掉回答详细一点');
  assert.doesNotMatch(guide('这个怎么理解'), /具体些/);
});

test('在倾听场景里省去额外追问，分片不影响首句、必要澄清和引用', async () => {
  async function filter(...pieces: string[]) {
    const stream = omitClosingQuestion((async function* () { yield* pieces; })());
    let text = '';
    for await (const chunk of stream) text += chunk;
    return text;
  }
  assert.equal(await filter('怪不得委屈。你', '后来怎么回的', '？'), '怪不得委屈。');
  assert.equal(await filter('准备了两周。那句话确实伤人。还好吗？'), '准备了两周。那句话确实伤人。');
  assert.equal(await filter('你说的是哪一份？'), '你说的是哪一份？');
  assert.equal(await filter('有两份。你是指初稿吗？'), '有两份。你是指初稿吗？');
  assert.equal(await filter('原话是。“你觉得呢？”'), '原话是。“你觉得呢？”');
});
