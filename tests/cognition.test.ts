import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import { reflectPrompt, type CognitionOptions } from '../modules/character/cognition.js';
import { tokenize } from '../modules/character/embedding.js';
import type { DialogueContext } from '../server/dialogue-policy.js';

const h = 3600000;
const note = (quote: string, extra = {}) => ({
  keep: true,
  quote,
  summary: quote,
  importance: 0.5,
  hours: 8,
  phase: 'noted',
  cues: ['换个角度想'],
  links: [],
  ...extra,
});
function setup(t: TestContext, options: CognitionOptions) {
  let now = Date.now(),
    turnId = 0;
  const store = new MemoryRepository(':memory:');
  const ctx = new CharacterContext(store, undefined, () => now, options);
  t.after(() => ctx.close());
  const say = (user: string) => {
    const turn = { turnId: ++turnId, user, assistant: ['好呀'] };
    ctx.confirm(turn);
    ctx.delivered(turn, 'complete');
    return turn;
  };
  const ask = async (user: string, signal = new AbortController().signal) => {
    const turn = { turnId: ++turnId, user, assistant: [] };
    ctx.confirm(turn);
    const view: DialogueContext = ctx.snapshot([], user, turn);
    try {
      await ctx.enrich(view, turn, signal);
      return view;
    } finally {
      ctx.supersede(turn);
    }
  };
  return {
    ctx,
    store,
    say,
    ask,
    write: (s: string) => ctx.heard(say(s)),
    list: () => store.recent.list(now),
    notes: () => store.semantic.all(now),
    advance: (n: number) => {
      now += n * h;
      store.maintain(now);
    },
  };
}

test('V13 lets the model discard chatter and reinforce real progress, never a mere lookup', async (t) => {
  const responses: unknown[] = [
    { keep: false },
    note('素坯', { phase: 'open', hours: 2 }),
    note('出窑', {
      hours: 96,
      importance: 0.89,
      phase: 'closed',
      links: ['e2'],
      continuation: 'e2',
      reinforce: true,
      impression: '可能重视手工',
    }),
  ];
  const f = setup(t, { model: async (system) => (system === reflectPrompt ? responses.shift() : { use: ['e3'] }) });
  await f.write('嗯嗯');
  assert.equal(f.list().length, 0);
  await f.write('素坯有点歪了');
  f.advance(1);
  await f.write('终于出窑了！');
  const [last, first] = f.list();
  assert.equal(last.topic, first.topic);
  assert.equal(last.mentions, 2);
  assert.ok(first.halfLife > 2 * h);
  assert.equal(last.halfLife, 96 * h);
  assert.equal(f.store.all().length, 0);
  f.ctx.beginSession();
  f.advance(26);
  const a = await f.ask('感觉今天像场梦');
  const event = a.recollection?.events[0];
  assert.equal(event?.impression, '可能重视手工');
  assert.equal(event?.user, undefined);
  assert.equal(event?.significance, 'milestone');
  assert.equal(f.list()[0].expires, last.expires);
  f.advance(400);
  assert.equal(f.list().length, 0);
  assert.equal(f.notes().size, 0);
});

test('V13 semantic second search finds an old event outside the first shortlist, without a shared term', async (t) => {
  const calls: string[][] = [];
  const f = setup(t, {
    encoder: Promise.resolve({ encode: async (s) => Float32Array.from(/初次登台|面对恐惧/.test(s) ? [1, 0] : [0, 1]) }),
    model: async (system, input) => {
      const data = input as { user: string; candidates: { key: string }[] };
      if (system === reflectPrompt) return note(data.user);
      calls.push(data.candidates.map((c) => c.key));
      return calls.length === 1 ? { search: '面对恐惧' } : { use: ['e1'] };
    },
  });
  await f.write('初次登台');
  for (let i = 0; i < 9; i++) await f.write('一束花' + i);
  f.ctx.beginSession();
  const a = await f.ask('明天我怕会搞砸');
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].includes('e1'));
  assert.ok(calls[1].includes('e1'));
  assert.equal(a.recollection?.events[0].user, '初次登台');
});

test('V13 correction retracts a hypothesis, deleting its source clears derived notes and vectors across multiple hops', async (t) => {
  const f = setup(t, {
    model: async (_, data) => {
      const s = (data as { user: string }).user;
      return note(
        s,
        s === '甲'
          ? {}
          : s === '乙'
            ? { links: ['e1'], impression: '可能喜欢海边' }
            : { links: ['e2'], revise: 'e2', impression: '其实可能更喜欢山' },
      );
    },
  });
  await f.write('甲');
  await f.write('乙');
  assert.ok(f.notes().get(2)?.impression);
  await f.write('丙');
  assert.equal(f.notes().get(2)?.impression, '');
  f.store.semantic.index('e3', 'test', new Float32Array([1, 2]));
  assert.equal(f.store.semantic.vector('e3', 'test')?.[1], 2);
  const first = f.list()[2];
  assert.ok(f.store.forgetRecent(first.topic, first.id, Date.now()));
  assert.equal(f.notes().size, 0);
  assert.equal(f.list().length, 2);
  assert.equal(f.store.semantic.vector('e3', 'test'), undefined);
});

test('V13 temporary, private, interrupted and tool turns do not enter model assessment', async (t) => {
  let calls = 0;
  const f = setup(t, {
    model: async () => {
      calls++;
      return { keep: false };
    },
  });
  const skip=f.say('这句不要记住');
  f.ctx.memory(skip,'memory_skip',{});
  await f.ctx.heard(skip);
  await f.write('我的密码是 12345678');
  const tool = f.say('运行一段程序');
  f.ctx.excludeResult(tool);
  await f.ctx.heard(tool);
  const cut = f.say('看起来有点累');
  Object.assign(cut, { interrupted: { sentenceId: 1, playedMs: 100 } });
  await f.ctx.heard(cut);
  f.ctx.beginSession(true);
  await f.write('临时的话题');
  await f.ask('刚才呢');
  assert.equal(calls, 0);
  assert.equal(f.store.all().length, 0);
});

test('V13 rejects fabricated evidence, invalid links and stale background writes', async (t) => {
  const responses = [note('没说过'), note('橙色', { links: ['e99'] })];
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((accept) => {
    resolve = accept;
  });
  let ready!: () => void;
  const started = new Promise<void>((accept) => {
    ready = accept;
  });
  const f = setup(t, {
    model: async () => {
      if (responses.length) return responses.shift();
      ready();
      return promise;
    },
  });
  await f.write('喜欢蓝天');
  await f.write('橙色的布');
  assert.equal(f.notes().size, 0);
  assert.equal(f.ctx.cognition?.status().failures, 2);
  const job = f.write('我平时喜欢白茶');
  await started;
  const last = f.list()[0];
  f.store.forgetRecent(last.topic, last.id, Date.now());
  resolve(note(last.user, { profile: { kind: 'preference', label: '饮品', evidence: last.user } }));
  await job;
  assert.equal(f.store.all().length, 0);
  assert.equal(f.notes().size, 0);
});

test('V13 profile requires original evidence and is isolated from tool messages', async (t) => {
  const text = '我平时都爱喝乌龙茶。';
  const f = setup(t, {
    model: async (system, data) => {
      if (system !== reflectPrompt) return { use: ['p1'] };
      const user = (data as { user: string }).user;
      return note(user, { profile: { kind: 'preference', label: '饮品', evidence: text } });
    },
  });
  await f.write('今天喝点热的');
  assert.equal(f.store.all().length, 0);
  await f.write(text);
  assert.equal(f.store.all().length, 1);
  f.ctx.beginSession();
  const a = await f.ask('给我推荐一杯饮料');
  assert.deepEqual(a.character?.memories, []);
  assert.equal(a.speechMemories?.[0].content, text);
  f.store.revise(f.store.all()[0]);
  assert.ok(!f.list().some((e) => e.user === text));
});

test('V13 model rejection overrides local matches, timeout falls back and cancellation aborts', async (t) => {
  let tries = 0;
  const f = setup(t, {
    deadline: 30,
    model: async (system) =>
      system === reflectPrompt ? note('海蓝色的花瓶') : ++tries === 1 ? { use: [] } : delay(250, { use: ['e1'] }),
  });
  await f.write('海蓝色的花瓶');
  f.ctx.beginSession();
  const q = '上次聊到海蓝色的花瓶';
  assert.ok(f.ctx.snapshot([], q).recollection);
  assert.equal((await f.ask(q)).recollection, undefined);
  assert.ok((await f.ask(q)).recollection);
  assert.equal(f.ctx.cognition?.status().failures, 1);
  const stop = new AbortController();
  const read = f.ask(q, stop.signal);
  stop.abort();
  await assert.rejects(read, { name: 'AbortError' });
});

test('V13 editing a durable memory removes a semantic reference even after original text fades', async (t) => {
  const f = setup(t, {
    model: async (system, data) =>
      system === reflectPrompt ? note((data as { user: string }).user, { hours: 300 }) : { use: ['p1'] },
  });
  f.ctx.memory(f.say('记住，我平时喜欢乌龙茶'),'memory_save',{kind:'preference',content:'我平时喜欢乌龙茶'});
  const saved = f.store.all()[0];
  assert.ok(saved);
  f.ctx.beginSession();
  const turn = { turnId: 32, user: '周末点心配什么好', assistant: ['可以配上次那杯。'] };
  f.ctx.confirm(turn);
  const snapshot: DialogueContext = f.ctx.snapshot([], turn.user, turn);
  await f.ctx.enrich(snapshot, turn, new AbortController().signal);
  assert.ok(snapshot.speechMemories?.length);
  f.ctx.delivered(turn, 'complete');
  await f.ctx.heard(turn);
  f.advance(30);
  assert.equal(f.list().length, 1);
  f.store.revise(saved, {
    kind: saved.kind,
    label: '饮品',
    origin: 'explicit',
    content: '我现在喜欢喝水',
    evidence: '我现在喜欢喝水',
  });
  assert.equal(f.list().length, 0);
  assert.equal(f.notes().size, 0);
});

test('V13 expired evidence invalidates a linked hypothesis without deleting a later independent event', async (t) => {
  const f = setup(t, {
    model: async (_, data) => {
      const user = (data as { user: string }).user;
      return note(user, user === '短暂' ? { hours: 1 } : { hours: 100, links: ['e1'], impression: '可能喜欢' });
    },
  });
  await f.write('短暂');
  await f.write('留下的事');
  assert.ok(f.notes().get(2)?.impression);
  f.advance(5);
  assert.equal(f.notes().size, 0);
  assert.equal(f.list()[0].user, '留下的事');
});

test('V13 recovers one failed background request, without duplicating records', async (t) => {
  let calls = 0;
  const f = setup(t, {
    model: async () => {
      if (!calls++) throw new SyntaxError('Incomplete JSON');
      return note('明天去爬山');
    },
  });
  await f.write('明天去爬山');
  assert.equal(f.ctx.cognition?.status().retries, 1);
  assert.equal(f.ctx.cognition?.status().failures, 0);
  assert.equal(f.notes().size, 1);
  assert.equal(f.list().length, 1);
});

test('BGE WordPiece handles unknown words and reserves room for the closing separator', () => {
  const vocab = new Map(['[CLS]', '[SEP]', '[UNK]', '鱼', 'F', '##ish'].map((k, i) => [k, i]));
  assert.deepEqual(tokenize('鱼 Fish foo', vocab), [0, 3, 4, 5, 2, 1]);
  const long = tokenize('鱼'.repeat(300), vocab);
  assert.equal(long.length, 160);
  assert.equal(long.at(-1), 1);
});
