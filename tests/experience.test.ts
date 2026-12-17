import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import { strength, type MemoryReader } from '../modules/character/experience.js';
import { Conversation } from '../server/conversation.js';
import type { DialogueContext } from '../server/dialogue-policy.js';

const hour = 3600_000,
  day = 24 * hour;
const initial = Date.parse('2026-12-14T23:58:00+08:00');
const dir = () => {
  const root = mkdtempSync(join(tmpdir(), 'fish-v12-'));
  return {
    path: join(root, 'test.sqlite'),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 2 }),
  };
};
function sample(t: TestContext) {
  let now = initial,
    id = 0;
  const store = new MemoryRepository(':memory:');
  const ctx = new CharacterContext(store, undefined, () => now);
  t.after(() => ctx.close());
  function say(user: string, reply = '好呀。') {
    const turn = { user, assistant: [reply], turnId: ++id };
    ctx.confirm(turn);
    ctx.delivered(turn, 'complete');
    return turn;
  }
  function assess(phase:'noted'|'open'|'closed',hours=96,prior=0,reinforce=false,shared=false){
    const rows=store.recent.list(now);
    const continuation=prior?rows[prior].id:undefined;
    assert.ok(store.assess(rows[0].id,ctx.revision,now,{phase,hours,continuation,reinforce,shared,
      links:continuation?[continuation]:[],importance:0.5,cues:'',summary:rows[0].gist,impression:''}));
  }
  return {
    assess,
    picked:()=>store.recent.recall('',now,new Set(),store.recent.list(now).map(e=>e.id)),
    ctx,
    store,
    say,
    pass: (ms: number) => {
      now += ms;
      store.maintain(now);
    },
    list: () => store.recent.list(now),
    read: (s: string) => ctx.snapshot([], s).recollection,
  };
}

test('V10 独立进程未调用 close 仍能恢复已播部分，跨午夜不误算成一天', (t) => {
  const { path, cleanup } = dir();
  const mod = new URL('../modules/character/context.js', import.meta.url);
  const repo = new URL('../modules/character/memory.js', import.meta.url);
  const script = [
    'import {CharacterContext} from ' + JSON.stringify(mod.href),
    'import {MemoryRepository} from ' + JSON.stringify(repo.href),
    'const c=new CharacterContext(new MemoryRepository(process.argv[1]),undefined,()=>' + initial + ')',
    'const turn={turnId:1,user:"配音第一版轻快，第二版舒缓，等下回来选。",assistant:[]}',
    'c.confirm(turn,"voice")',
    'turn.assistant.push("我喜欢第二版。")',
    'turn.interrupted={sentenceId:2,playedMs:760,prefix:"因为开头"}',
    'c.delivered(turn,"interrupted")',
    'turn.assistant.push("这句从未播出。")',
    'process.exit(0)',
  ].join(';\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', script, path]);
  const c = new CharacterContext(new MemoryRepository(path), undefined, () => initial + 600000);
  t.after(() => {
    c.close();
    cleanup();
  });
  const r = c.snapshot([], '第二个').recollection!;
  assert.equal(r.gap, '10分钟');
  assert.match(r.now, /2026-12-15/);
  assert.match(r.lastInteraction, /2026-12-14/);
  assert.equal(r.events[0].source, 'voice');
  assert.equal(r.events[0].delivery, 'interrupted');
  assert.equal(r.events[0].assistant, '我喜欢第二版。因为开头');
  assert.doesNotMatch(JSON.stringify(r), /从未播出/);
});

test('从旧版 v2 库升级两次，保留原称呼、旧经历、索引、版本和用户指定的内容', (t) => {
  const { path, cleanup } = dir();
  const old = new DatabaseSync(path);
  old.exec(`
    PRAGMA user_version=2;
    CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,version INTEGER,kind TEXT,label TEXT,content TEXT,fingerprint TEXT,evidence TEXT,origin TEXT,updated TEXT);
    CREATE TABLE terms(term TEXT,entry INTEGER REFERENCES entries(id) ON DELETE CASCADE,weight INTEGER,PRIMARY KEY(term,entry));
    CREATE TABLE state(id INTEGER PRIMARY KEY,revision INTEGER);
    INSERT INTO state VALUES(1,12);
    INSERT INTO entries VALUES(1,3,'address','称呼','小海','小海','叫我小海','explicit','2024-01-01');
    INSERT INTO entries VALUES(2,4,'episode','画展','我完成了画展','我完成了画展','我完成了画展','observed','2024-01-01');
    INSERT INTO terms VALUES('画展',2,4);`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const store = new MemoryRepository(path);
    store.maintain(initial);
    assert.equal(store.revision, 12);
    assert.equal(store.address?.content, '小海');
    assert.equal(store.recall('画展')[0].version, 4);
    store.close();
  }
  const check = new DatabaseSync(path);
  assert.equal(check.prepare('PRAGMA user_version').get()!.user_version, 3);
  assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
  check.close();
  cleanup();
});

test('一次性选择不会晋升为习惯，已识别的任务信息不进入近期或长期记忆', async (t) => {
  const store = new MemoryRepository(':memory:');
  const ctx = new CharacterContext(
    store,
    async () => ({}),
    () => initial,
  );
  t.after(() => ctx.close());
  const choice = { turnId: 1, user: '我更喜欢第二版', assistant: ['选舒缓这版啦。'] };
  ctx.confirm(choice);
  await ctx.heard(choice);
  const task = { turnId: 2, user: '我喜欢这首歌', assistant: ['工具返回了详情。'] };
  ctx.confirm(task);
  ctx.excludeResult(task);
  ctx.delivered(task, 'complete');
  await ctx.heard(task);
  assert.equal(store.all().length, 0);
  assert.deepEqual(
    store.recent.list(initial).map((r) => r.user),
    [choice.user],
  );
});

test('V10 先保存确认输入，待回复时崩溃也不会伪造助手话语', (t) => {
  const { ctx, list, read, pass,assess,picked } = sample(t);
  const turn = { turnId: 1, user: '我准备重做插图', assistant: ['尚未发布的草稿'] };
  ctx.confirm(turn);
  ctx.confirm(turn);
  assert.equal(list().length, 1);
  pass(40 * 60000);
  ctx.beginSession();
  assert.equal(read('插图')!.events[0].delivery, 'pending');
  assert.equal(read('插图')!.events[0].assistant, undefined);
  assert.equal(read('上次聊到哪了')!.gap, '40分钟');
  assert.equal(read('现在帮我讲一下月亮的形成')?.events.length, 0);
  assert.equal(read('换个话题')?.events.length, 0);
  pass(-hour);
  assert.match(read('接着说')!.gap, /未知/);
});

test('V10 实际 Conversation 重连能接上选择，不重复注入当前轮，不伪造用户输入', async (t) => {
  const { ctx, list, pass,assess } = sample(t);
  const seen: DialogueContext[] = [];
  async function run(user: string) {
    await new Promise<void>((resolve, reject) => {
      const c = new Conversation(
        1,
        'auto',
        {
          async *reply(req) {
            seen.push(req.context);
            yield { type: 'text', text: '好，我等你的选择。' };
          },
        },
        undefined,
        ctx,
        {
          publish(e) {
            if (e.type === 'turn.done') {
              c.end();
              resolve();
            }
            if (e.type === 'error') reject(Error(e.message));
          },
        },
        () => {},
        () => {},
      );
      c.start();
      c.submit(user);
    });
  }
  await run('我在比较两版配音，第一版轻快，第二版舒缓，等下告诉你。');
  pass(15 * 60000);
  await run('我回来了。我选第二个，你还记得是哪一版吗？');
  assess('closed',48,1);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].recollection, undefined);
  assert.deepEqual(seen[1].history, []);
  assert.match(JSON.stringify(seen[1].recollection), /舒缓/);
  assert.doesNotMatch(JSON.stringify(seen[1].recollection), /我选第二个/);
  assert.equal(list()[0].phase, 'closed');
  assert.equal(list()[0].topic, list()[1].topic);
  assert.equal(list()[0].delivery, 'complete');
});

test('未评估的记录不得自行判定进度，验证后的评估可更新状态', (t) => {
  const { say, list,assess } = sample(t);
  for (const text of ['我选第几个？', '如果我选第二个，你觉得怎么样？', '我选第二个吗？']) {
    say(text);
    assert.equal(list()[0].phase, 'noted', text);
  }
  for (const text of ['我选第二个，你还记得是哪版吗？', '我选第二个你记得是哪一版吗']) {
    say(text);
    assess('closed');
    assert.equal(list()[0].phase, 'closed', text);
  }
});

test('V11 细节先失效，清理后库中只剩概要，过期不可召回且不改变长期版本', (t) => {
  const { path, cleanup } = dir();
  let now = initial;
  const store = new MemoryRepository(path);
  const ctx = new CharacterContext(store, undefined, () => now);
  const check = new DatabaseSync(path, { readOnly: true });
  t.after(() => {
    check.close();
    ctx.close();
    cleanup();
  });
  const turn = { turnId: 1, user: '今天实验失败了，温度调到37℃，还没跑通。', assistant: ['明天再试。'] };
  ctx.confirm(turn);
  ctx.delivered(turn, 'complete');
  const before = ctx.revision;
  now += 2 * day;
  const read = () => ctx.snapshot([], '实验后来怎么样了').recollection;
  assert.match(read()!.events[0].gist!, /实验/);
  assert.doesNotMatch(JSON.stringify(read()), /37℃|明天再试/);
  store.maintain(now);
  assert.doesNotMatch(JSON.stringify(check.prepare('SELECT * FROM experiences').all()), /37℃|明天再试/);
  now += 20 * day;
  assert.equal(read(), undefined);
  store.maintain(now);
  assert.equal(check.prepare('SELECT count(*) AS n FROM experiences').get()!.n, 0);
  assert.equal(ctx.revision, before);
});

test('V11 唤起不续期，跨天主动提及会强化，琐事早于重要事件消退', (t) => {
  const { ctx, say, pass, list, read,assess,picked } = sample(t);
  say('我去倒杯水');assess('noted',2);
  say('这次画展对我很重要');assess('noted',720);
  const [before, water] = list();
  assert.ok(before.halfLife > water.halfLife);
  pass(day);
  const compacted = list();
  assert.equal(compacted.length, 1);
  assert.equal(compacted[0].user, '');
  assert.equal(compacted[0].expires, before.expires);
  for (let i = 0; i < 10; i++) {
    ctx.beginSession();
    read('还记得画展吗');
  }
  assert.deepEqual(list(), compacted);
  assert.ok(strength(before, initial + day) < 1);
  say('我又去看画展了');assess('noted',720,1,true);
  assert.equal(list()[0].topic, before.topic);
  assert.ok(list()[1].expires > before.expires);
  assert.equal(list()[1].mentions, 2);
  pass(125 * day);
  assert.ok(read('画展'));
  pass(140 * day);
  assert.equal(read('画展')?.events.length??0,0);
});

test('V12 昨天的困难与今天的结果串联，待办结束，不把计划和失败当成完成', (t) => {
  const { ctx, say, pass, list, read,assess,picked } = sample(t);
  say('我的陶瓷实验还没跑通，好烦。');assess('open');
  assert.equal(list()[0].phase, 'open');
  pass(10 * hour);
  ctx.beginSession();
  const next=picked()!;
  assert.match(next.events[0].user!, /陶瓷/);
  say('我终于搞定了！');assess('closed',96,1);
  const timeline = read('陶瓷实验')!;
  assert.equal(timeline.events.length, 2);
  assert.equal(timeline.events[0].state, 'closed');
  assert.equal(timeline.events[1].user, '我终于搞定了！');
  assert.equal(read('你还记得我那只鹦鹉吗')?.events.length,0);
  assert.equal(read('今天的天气怎么样')?.events.length,0);
});

test('V12 先确认有歧义的指代，不把两件事合并或误判结束', (t) => {
  const { say, list, read, ctx,assess,picked } = sample(t);
  say('我的绘图比赛还没完成');assess('open');
  say('明天要准备面试');assess('open');
  ctx.beginSession();
  assert.notEqual(list()[0].topic, list()[1].topic);
  assert.equal(picked()?.ambiguous, true);
  assert.equal(read('面试')!.events.length, 1);
  assert.equal(read('比赛')!.events[0].state, 'open');
});

test('近期删除有并发保护，长期更正清除引用，其他主题不受影响', (t) => {
  const { say, list, read, ctx, store,assess,picked } = sample(t);
  ctx.memory(say('记住，我的短片叫纸鲸'),'memory_save',{kind:'project',content:'我的短片叫纸鲸'});
  say('正在给纸鲸配乐', '纸鲸可以用钢琴。');
  say('今天尝试烤饼干');
  const old = list()[0];
  say('饼干烤好了');assess('closed',96,1);
  assert.equal(store.forgetRecent(old.topic, old.id, initial), false);
  const name = store.all()[0];
  store.revise(name, { ...name, content: '我的短片叫月光', label: '新片名', evidence: '月光' });
  assert.doesNotMatch(JSON.stringify(list()), /纸鲸/);
  assert.ok(read('烤饼干'));
  ctx.memory(say('忘掉饼干'),'memory_forget',{target:'饼干烤好了'});
  assert.equal(list().length, 0);
});

test('临时会话、敏感输入、拒存、播放草稿都不进入跨会话记忆', async (t) => {
  const { ctx, say, read, list, store,assess,picked } = sample(t);
  ctx.memory(say('以后叫我小河'),'memory_save',{kind:'address',content:'小河'});
  say('准备做一只猫咪玩偶');
  const before = list();
  say('密码是星星');
  say('我的手机号是测试内容');
  ctx.memory(say('我今天迟到了，不要记录'),'memory_skip',{});
  ctx.beginSession(true);
  assert.equal(read('猫咪玩偶'), undefined);
  assert.doesNotMatch(JSON.stringify(ctx.snapshot([], '怎么称呼我')), /小河/);
  const turn = say('我平时喜欢乌龙茶');
  await ctx.heard(turn);
  assert.throws(()=>ctx.memory(say('记住我的短片叫海盐'),'memory_save',{kind:'project',content:'我的短片叫海盐'}));
  assert.deepEqual(list(), before);
  assert.equal(store.all().length, 1);
  ctx.beginSession();
  assert.ok(read('猫咪玩偶'));
});

test('多模态预留输入有隔离、时限和撤回，不写数据库或提升为事实', (t) => {
  const { store, list,assess,picked } = sample(t);
  const input = store.recent,
    reader: MemoryReader = input;
  const event = {
    id: 's1',
    scope: 'share-a',
    at: initial,
    expires: initial + 1000,
    source: 'screen',
    status: 'inferred',
    description: '可能在比较封面',
  } as const;
  input.observe(event, initial);
  assert.equal(reader.observations(initial).length, 1);
  input.release('share-a');
  assert.deepEqual(reader.observations(initial), []);
  input.observe(event, initial);
  assert.deepEqual(reader.observations(initial + 1001), []);
  assert.equal(reader.recall('比较封面', initial), undefined);
  assert.deepEqual(list(), []);
});

test('吃饭只是插曲，重启可接原话题，但重要结果不会给吃饭的细节续期', (t) => {
  const { ctx, say, list, read, pass,assess,picked } = sample(t);
  say('我今天在调试温控程序，忙了一下午还没跑通。');assess('open');
  say('我去吃个饭，回来再弄。');assess('noted',2,1);
  pass(40 * 60000);
  ctx.beginSession();
  const welcome=picked()!;
  assert.equal(welcome.events.length, 2);
  assert.equal(welcome.events[0].state, 'open');
  assert.equal(welcome.gap, '40分钟');
  say('我终于搞定了！');assess('closed',96,2);
  pass(9 * hour);
  assert.doesNotMatch(JSON.stringify(list()), /吃个饭/);
  assert.equal(read('温控程序')!.events.at(-1)?.state, 'closed');
});

test('共同经历与强调延长保留，启动和临时会话都不改变上次见面时间', (t) => {
  const { ctx, say, read, list, pass,assess,picked } = sample(t);
  say('这幅海报画的是小鲸鱼');
  const old = list()[0];
  say('这件事对我很重要');assess('noted',720,1,true);
  assert.ok(list()[1].expires > old.expires);
  say('咱们一起想出了海报的标题');assess('closed',720,1,false,true);
  assert.equal(read('海报')!.events.at(-1)?.significance, 'shared');
  pass(hour);
  ctx.beginSession(true);
  say('临时对话里的闲聊');
  pass(hour);
  ctx.beginSession();
  assert.equal(read('隔了多久')!.gap, '2小时');
  assert.equal(
    ctx.confirm({ user: '我们上次聊天到现在隔了多久？', turnId: 1, assistant: [] }),
    undefined,
  );
});

test('自动提取与近期经历联动删除，明确要求长期记住后不会被衰减清除', async (t) => {
  let now = initial;
  const store = new MemoryRepository(':memory:');
  const ctx = new CharacterContext(
    store,
    async (user) => ({ kind: 'episode', label: '作品进展', evidence: user }),
    () => now,
  );
  t.after(() => ctx.close());
  const done = async (user: string) => {
    const turn = { user, turnId: 1, assistant: ['好棒！'] };
    ctx.confirm(turn);
    await ctx.heard(turn);
    return store.recent.list(now)[0];
  };
  const one = await done('我终于把纸鲸发布了');
  const two = await done('我终于把海盐发布了');
  assert.notEqual(one.topic, two.topic);
  assert.ok(store.forgetRecent(two.topic, two.id, now));
  assert.deepEqual(
    store.all().map((e) => e.content),
    [one.user],
  );
  const remember={ user: '记住，' + one.user, turnId: 2, assistant: [] };
  ctx.confirm(remember);
  ctx.memory(remember,'memory_save',{kind:'episode',content:one.user});
  assert.equal(store.all()[0].origin, 'explicit');
  await done('我终于把夏夜发布了');
  now += 130 * day;
  store.maintain(now);
  assert.deepEqual(
    store.all().map((e) => e.content),
    [one.user],
  );
});

test('真实播放回执路径只保留播完的句子，中断未播片段不入库', async (t) => {
  const { ctx, read,assess,picked } = sample(t);
  let finish!: () => void, fail!: (e: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const call = new Conversation(
    1,
    'auto',
    {
      async *reply() {
        yield { type: 'text', text: '第一句话已经播完了。\n' };
        yield { type: 'text', text: '未播完的内容不能留下。' };
      },
    },
    {
      async *speech() {
        yield Buffer.alloc(4800);
      },
    },
    ctx,
    {
      publish(e) {
        if (e.type === 'audio.end')
          setImmediate(() => {
            call.receipt({
              ...e,
              type: 'playback',
              phase: e.sentenceId === 1 ? 'finished' : 'stopped',
              playedSamples: e.sentenceId === 1 ? e.totalSamples : 300,
            });
            if (e.sentenceId === 2) {
              call.end();
              finish();
            }
          });
        if (e.type === 'error') fail(Error(e.message));
      },
    },
    () => {},
    () => {},
  );
  call.start();
  call.submit('我在设计一座海底城');
  await done;
  ctx.beginSession();
  assert.equal(read('海底城')?.events[0].assistant, '第一句话已经播完了。');
  assert.equal(read('海底城')?.events[0].delivery, 'interrupted');
});
