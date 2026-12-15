import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import type { HeardTurn } from '../server/dialogue-policy.js';
import { forbidsSearch, needsSearch } from '../server/web-search.js';

const heard = (user: string): HeardTurn => ({ turnId: 1, user, assistant: ['好。'] });

test('文件操作、叫外卖和叫醒请求不写档案。删除记忆要求明确对象', t => {
  const ctx = new CharacterContext(new MemoryRepository(':memory:'));
  t.after(() => ctx.close());
  ctx.confirm(heard('记住，我的短片叫纸鲸。'));
  const before = ctx.store.all();
  for (const text of ['帮我删除临时文件 demo.txt', '请删除报告草稿', '删除周报模板文件', '删掉纸鲸.md',
    '删除纸鲸', '把纸鲸删掉', '删除记忆.md', '我叫了份外卖', '叫我起床', '我叫了一辆车', '以后叫我起床',
    '我叫什么', '如果我说记住我叫小岛', '你不要忘记纸鲸']) {
    assert.equal(ctx.confirm(heard(text)), undefined, text);
    assert.deepEqual(ctx.store.all(), before);
  }
  assert.match(ctx.confirm(heard('删除关于纸鲸的记忆'))!, /忘掉/);
  assert.equal(ctx.store.all().length, 0);
});

test('含多个请求只保存记忆子句，保留后续工作。重复指令幂等，不猜测删除对象', t => {
  const ctx = new CharacterContext(new MemoryRepository(':memory:'));
  t.after(() => ctx.close());
  const turn = heard('记住，我的短片叫纸鲸，然后帮我写个大纲');
  ctx.confirm(turn);
  assert.equal(turn.continuation, '帮我写个大纲');
  ctx.confirm(heard('记住我的短片叫纸鲸。'));
  assert.equal(ctx.store.all().length, 1);
  assert.equal(ctx.store.all()[0].content, '我的短片叫纸鲸');
  assert.doesNotMatch(ctx.store.all()[0].evidence, /大纲/);
  ctx.confirm(heard('记住，我正在给纸鲸配乐'));
  assert.match(ctx.confirm(heard('忘掉纸鲸'))!, /唯一/);
  assert.equal(ctx.store.all().length, 2);
});

test('召回允许零结果，跟进才延续主题，过滤敏感内容并识别共享数据库外部更正', t => {
  const db = join(mkdtempSync(join(tmpdir(), 'fish-index-')), 'test.sqlite');
  const ctx = new CharacterContext(new MemoryRepository(db));
  const other = new MemoryRepository(db);
  t.after(() => { other.close(); ctx.close(); });
  const recall = (text: string, old: HeardTurn[] = []) => ctx.snapshot(old, text).character.memories.map(m => m.content);
  const topic = heard('记住，我的短片叫纸鲸');
  ctx.confirm(topic);
  ctx.confirm(heard('记住，我养了一只橘猫'));
  assert.deepEqual(recall('二乘三等于几', [topic]), []);
  assert.deepEqual(recall('那它叫什么？', [topic]), ['我的短片叫纸鲸']);
  assert.deepEqual(recall('我之前的短片叫什么名字？'), ['我的短片叫纸鲸']);
  const row = other.all().find(m => m.content.includes('纸鲸'))!;
  other.revise(row, { kind: 'project', label: '新片名', content: '短片叫月球', evidence: '短片叫月球', origin: 'explicit' });
  assert.deepEqual(recall('短片'), ['短片叫月球']);
  assert.deepEqual(recall('纸鲸'), []);
  assert.match(ctx.confirm(heard('记住，我的密码是测试内容'))!, /没把/);
  assert.throws(() => other.add({ kind: 'fact', label: '密码', content: '密码示例', evidence: '测试', origin: 'explicit' }, other.revision));
  assert.deepEqual(recall('密码'), []);
});

test('重要经历保留原话，临时情绪跳过，迟到的分类结果不能恢复已忘记的内容', async t => {
  let count = 0;
  const ctx = new CharacterContext(new MemoryRepository(':memory:'), async user => {
    count++;
    return { kind: 'episode', label: '小工具跑通', evidence: user };
  });
  t.after(() => ctx.close());
  const say = (text: string) => {
    const turn = heard(text);
    ctx.confirm(turn);
    return ctx.heard(turn);
  };
  await say('我今天有点不开心');
  await say('我喜欢喝红茶，别记下来');
  assert.equal(count, 0);
  const story = '我终于把卡了三天的小工具跑通了';
  await say(story);
  assert.deepEqual(ctx.snapshot([], '上次那个小工具').character.memories.map(m => m.content), [story]);
  const late = say(story);
  ctx.confirm(heard('忘掉小工具'));
  await late;
  assert.equal(ctx.store.all().length, 0);
});

test('区分天气分享、预报问题与明确禁止联网', () => {
  for (const text of ['今天下雨，我回来的路上鞋子全湿透了。', '我今天在看天气之子', '今天下雨了，真倒霉', '不要上网查，只陪我聊聊今天的天气']) {
    assert.equal(needsSearch(text), false, text);
  }
  assert.equal(forbidsSearch('先别上网查，讲讲你的看法'), true);
  for (const text of ['明天要带伞吗？', '明天会不会下雨', '现在天气怎么样？', '杭州明天天气']) assert.ok(needsSearch(text), text);
});
