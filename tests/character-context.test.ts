import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CharacterContext, openCharacter } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import type { HeardTurn } from '../server/dialogue-policy.js';

const heard = (user: string): HeardTurn => ({ user, turnId: 1, assistant: ['好呀。'] });

function action(ctx:CharacterContext,user:string,op:string,args:Record<string,unknown>){
  const turn=heard(user);
  ctx.confirm(turn);
  return ctx.memory(turn,'memory_'+op,args);
}

test('独立的记忆库冷启动，保留称呼与作品，不读写旧档案', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-profile-'));
  const old = join(dir, 'character.sqlite');
  writeFileSync(old, '旧档案');
  const prior = process.env.FISH_DATA_DIR;
  process.env.FISH_DATA_DIR = dir;
  try {
    const first = openCharacter(dir);
    try {
      action(first,'以后叫我小涟。','save',{kind:'address',content:'小涟'});
      action(first,'记住，我的短片叫《纸鲸》','save',{kind:'project',content:'我的短片叫《纸鲸》'});
    } finally { first.close(); }
    const second = openCharacter(dir);
    try {
      const loaded = second.snapshot([], '你记得我的短片吗？').character;
      assert.equal(loaded.relationship.address, '小涟');
      assert.equal(loaded.memories.length, 1);
      assert.match(loaded.memories[0].content, /纸鲸/);
      assert.equal(loaded.memories[0].kind, 'project');
      assert.equal(readFileSync(old, 'utf8'), '旧档案');
    } finally { second.close(); }
  } finally {
    if (prior === undefined) delete process.env.FISH_DATA_DIR;
    else process.env.FISH_DATA_DIR = prior;
  }
});

test('更正和遗忘同步清理历史、凭据与检索索引，拒绝旧版本修改', t => {
  const context = new CharacterContext(new MemoryRepository(':memory:'));
  t.after(() => context.close());
  context.store.add({ kind: 'preference', label: '饮品偏好', content: '我平时喜欢红茶', evidence: '我平时喜欢红茶', origin: 'observed' }, context.revision);
  const old = heard('给我介绍一下红茶。');
  const entry = context.store.all()[0];
  context.confirm(old);
  assert.equal(context.snapshot([old], '').history.length, 1);
  action(context,'把我的饮品偏好改成白茶','correct',{target:'饮品偏好',content:'白茶'});
  assert.deepEqual(context.snapshot([old], '饮品偏好').history, []);
  assert.equal(context.store.all()[0].content, '白茶');
  assert.throws(() => context.store.revise(entry));
  assert.doesNotMatch(JSON.stringify(context.store.all()), /红茶/);
  action(context,'忘掉白茶','forget',{target:'白茶'});
  assert.deepEqual(context.snapshot([old], '白茶').character.memories, []);
  assert.equal(context.confirm(heard('如果我说记住喜欢红茶')), undefined);
});

test('自动分类必须逐字对应原话，不得覆盖旧偏好或改称呼', async t => {
  const context = new CharacterContext(new MemoryRepository(':memory:'), async user =>
    ({ kind: user.includes('花茶') ? 'address' : 'preference', label: '饮品偏好', evidence: user.includes('红茶') ? '用户没说过的内容' : user }));
  t.after(() => context.close());
  for (const user of ['我平时喜欢红茶', '我喜欢花茶', '我平时喜欢白茶', '我更喜欢绿茶']) {
    const turn = heard(user);
    context.confirm(turn);
    await context.heard(turn);
  }
  const rows = context.store.all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, '我平时喜欢白茶');
  assert.equal(rows[0].origin, 'observed');
});
