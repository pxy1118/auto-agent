import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import sharp from 'sharp';
import { ScreenCompanion, SightBudget } from '../server/sight.js';
import { Conversation } from '../server/conversation.js';
import { conversationContext } from '../server/dialogue-policy.js';
import { DshModel } from '../server/dsh.js';
import type { TimedEvent } from '../shared/protocol.js';
import type { SightStatus } from '../shared/sight.js';

const settings = { display: 'demo', auto: true, speak: true };
const jpeg = await sharp({ create: { width: 100, height: 80, channels: 3, background: 'blue' } })
  .jpeg()
  .toBuffer();
type Hooks = ConstructorParameters<typeof ScreenCompanion>[0];
async function scene(t: TestContext, overrides: Partial<Hooks> = {}, config = settings) {
  const events: string[] = [],
    said: string[] = [],
    calls: Buffer[][] = [];
  let status!: SightStatus,
    lock!: () => void,
    shots = 0,
    closed = 0;
  const sight = new ScreenCompanion(
    {
      context: () => ({}),
      idle: () => true,
      say: (s) => said.push(s),
      emit: (e) => {
        if (e.type === 'sight.status') status = e;
        else events.push(e.cue);
      },
      observe: async (_, input, pics, signal, usage) => {
        usage(23);
        calls.push(pics);
        return pics.length ? { fact: '图像内容', reply: '这个蓝色挺好看。', cue: 'smile' } : { action: 'look_screen' };
      },
      open: async (_, lost) => {
        lock = lost;
        return {
          capture: async () => {
            shots++;
            return jpeg;
          },
          close: () => {
            closed++;
          },
        };
      },
      ...overrides,
    },
    new SightBudget(),
  );
  t.after(() => sight.stop());
  assert.equal(sight.front('', {}), undefined);
  await sight.configure(config);
  const eyes = sight.front('帮我看下屏幕', {})!;
  return {
    sight,
    eyes,
    calls,
    said,
    events,
    lock,
    get shots() {
      return shots;
    },
    get closed() {
      return closed;
    },
    get state() {
      return status;
    },
    look: (name: string, args = {}) => eyes.look(name, { invited: true, ...args }, new AbortController().signal),
  };
}

test('开启和空闲都不抓帧，模型可放弃两次好奇机会，用户邀请独立计数', async (t) => {
  let n = 0;
  const s = await scene(t, {
    observe: async () => {
      n++;
      return { action: 'pass' };
    },
  });
  assert.equal(n, 0);
  await s.sight.wake();
  await s.sight.wake();
  await s.sight.wake();
  assert.equal(n, 2);
  assert.equal(s.shots, 0);
  await s.look('look_screen');
  assert.equal(s.state.manual.requests, 1);
  assert.equal(s.state.automatic.requests, 2);
  assert.equal(s.state.left.images, 12);
});

test('回看、区域裁切和比较只用实际看过的帧，最多八张，五分钟过期', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const s = await scene(t);
  assert.match(await s.look('recall_scene'), /没看到/);
  assert.match(await s.look('look_again'), /没法比较/);
  await s.look('look_screen');
  await s.look('look_again');
  await s.look('recall_scene', { frame: 1, other: 2 });
  await s.look('look_region', { frame: 1, region: [250, 0, 500, 500] });
  assert.equal(s.shots, 2);
  assert.deepEqual(
    s.calls.map((x) => x.length),
    [1, 2, 2, 1],
  );
  const m = await sharp(s.calls[3][0]).metadata();
  assert.deepEqual([m.width, m.height], [50, 40]);
  for (let i = 0; i < 7; i++) await s.look('look_screen');
  assert.equal(s.sight.front('', {})!.scenes.length, 8);
  assert.match(await s.look('recall_scene', { frame: 1 }), /过期/);
  clock += 300000;
  assert.equal(s.sight.front('', {})!.scenes.length, 0);
  assert.match(await s.look('recall_scene'), /过期/);
  assert.equal(s.shots, 9);
});
test('模型补看请求不能让回忆变成重新拍摄', async (t) => {
  const s = await scene(t, {
    observe: async (_, i) => ({
      reply: '之前的画面',
      next: (i as { method: string }).method === 'recall_scene' ? { action: 'look_again' } : undefined,
    }),
  });
  await s.look('look_screen');
  await s.look('recall_scene');
  assert.equal(s.shots, 1);
});
test('集中观察三帧合并一次，关闭后旧工具失效', async (t) => {
  const s = await scene(t);
  await s.look('focus_screen');
  assert.equal(s.shots, 3);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].length, 3);
  s.sight.stop();
  await s.look('look_screen');
  await s.sight.wake();
  assert.equal(s.shots, 3);
  assert.equal(s.closed, 1);
});
test('限额按滚动小时，补看和无图决策都计入，受邀不占用后台额度', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const b = new SightBudget();
  b.use(12, 2);
  assert.throws(() => b.use(1, 1));
  b.use(0, 10);
  assert.throws(() => b.use(0, 1));
  clock += 3600000;
  assert.deepEqual(b.left(), { images: 12, requests: 12, curious: 2 });
  const s = await scene(t);
  for (let i = 0; i < 14; i++) {
    s.eyes.consider('look_screen');
    await s.sight.wake();
  }
  assert.equal(s.shots, 12);
  assert.equal(s.state.left.requests, 0);
  assert.equal(s.said.length, 1);
  await s.look('look_screen');
  assert.equal(s.shots, 13);
  clock += 3600000;
  await s.sight.wake();
  assert.equal(s.shots, 14);
});
test('观察可只做表情，按次合计决策、观察、联想，状态无画面文字', async (t) => {
  const s = await scene(
    t,
    {
      associate: async (f) => {
        assert.equal(f, '图像内容');
        return [{ summary: '上次画画', when: '之前' }];
      },
    },
    { ...settings, speak: false },
  );
  await s.sight.wake();
  assert.deepEqual(s.events, ['smile']);
  assert.deepEqual(s.said, []);
  assert.deepEqual(
    s.calls.map((c) => c.length),
    [0, 1, 0],
  );
  assert.equal(s.state.recent.length, 1);
  assert.equal(s.state.recent[0].tokens, 69);
  assert.equal(s.state.recent[0].requests, 3);
  assert.doesNotMatch(JSON.stringify(s.state), /蓝色|图像内容|上次画画/);
});
test('关闭自主时不接受兴趣、稍后关注或非受邀请求', async (t) => {
  const s = await scene(t, {}, { ...settings, auto: false });
  s.eyes.consider('look_screen');
  s.eyes.revisit('模型怎么样', 30);
  await s.sight.wake();
  await s.look('look_screen', { invited: false });
  assert.equal(s.shots, 0);
  assert.equal(s.calls.length, 0);
  await s.look('look_screen');
  assert.equal(s.shots, 1);
});
test('锁屏中止未返回的请求，忽略迟到的发言、表情和追问', async (t) => {
  const pending = Promise.withResolvers<unknown>();
  let active!: AbortSignal;
  const s = await scene(t, {
    observe: async (_, i, pics, signal) => {
      active = signal;
      return pending.promise;
    },
  });
  s.eyes.consider('look_screen');
  const job = s.sight.wake();
  await flush();
  assert.equal(s.shots, 1);
  s.lock();
  assert.equal(active.aborted, true);
  pending.resolve({ reply: '迟到的评价', cue: 'smile', follow: '再看看', seconds: 30 });
  await job;
  assert.equal(s.closed, 1);
  assert.equal(s.sight.enabled, false);
  assert.deepEqual(s.said, []);
  assert.deepEqual(s.events, []);
  await s.sight.configure(settings);
  assert.equal(s.sight.front('', {})!.scenes.length, 0);
  await s.look('look_screen');
  assert.equal(s.shots, 1);
});
test('用户开口可打断主动语音，主动发言不伪造用户输入', async (t) => {
  const events: TimedEvent[] = [];
  let confirmed = 0,
    spoken = '';
  const call = new Conversation(
    1,
    'auto',
    {
      async *reply() {
        yield { type: 'text', text: '好。' };
      },
      observeScreen: async (_, i, pics) => (pics.length ? { reply: '我很喜欢这个颜色。' } : { action: 'look_screen' }),
    },
    {
      async *speech(text) {
        spoken = text;
        yield Buffer.alloc(6000);
      },
    },
    {
      ...conversationContext,
      confirm() {
        confirmed++;
      },
    },
    { publish: (e) => events.push(e) },
    () => {},
    () => {},
    undefined,
    async () => ({ capture: async () => jpeg, close() {} }),
  );
  t.after(() => call.end());
  call.start();
  call.configureSight(settings);
  await flush();
  await call['sight']!.wake();
  await flush();
  assert.equal(confirmed, 0);
  assert.equal(spoken, '我很喜欢这个颜色。');
  assert.ok(events.some((e) => e.type === 'turn.confirmed' && e.initiative));
  call.observe({
    type: 'observation',
    session: 1,
    segment: 1,
    text: '我想问你一个问题',
    at: 2200,
    onsetAt: 0,
    lastVoiceAt: 1900,
    elapsedMs: 2200,
    voicedMs: 1900,
    silenceMs: 300,
    stableMs: 240,
    echoRatio: 0,
  });
  assert.ok(events.some((e) => e.type === 'speech.cancel'));
  assert.ok(events.some((e) => e.type === 'turn.stop'));
});
test('随机唤醒有小时上限，待关注问题只在到期时决策，停止后不再唤醒', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
  t.mock.method(Math, 'random', () => 0.4);
  const reasons: unknown[] = [];
  const s = await scene(t, {
    observe: async (_, i) => {
      reasons.push((i as { reason?: unknown }).reason);
      return { action: 'pass' };
    },
  });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await flush();
  };
  await advance(21 * 60000);
  assert.equal(reasons.length, 0);
  await advance(60000);
  await advance(22 * 60000);
  await advance(22 * 60000);
  assert.deepEqual(reasons, [undefined, undefined]);
  s.eyes.revisit('看看修改效果', 30);
  await advance(29000);
  assert.equal(reasons.length, 2);
  await advance(1000);
  assert.equal(reasons.at(-1), '看看修改效果');
  s.sight.stop();
  await advance(3600000);
  assert.equal(reasons.length, 3);
  assert.equal(s.shots, 0);
});
test('自主观察中断后不缓存未看完的帧，已过时的评价不播出', async (t) => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const result = Promise.withResolvers<unknown>();
  let n = 0;
  const s = await scene(t, {
    observe: async () => {
      if (!n++) return result.promise;
      clock += 16000;
      return { reply: '迟到的评价' };
    },
  });
  s.eyes.consider('look_screen');
  const job = s.sight.wake();
  await flush();
  s.sight.interrupt();
  result.resolve({ reply: '打断前的评价' });
  await job;
  assert.equal(s.sight.front('', {})!.scenes.length, 0);
  s.eyes.consider('look_screen');
  await s.sight.wake();
  assert.deepEqual(s.said, []);
});
test('兴趣来自旧画面时不转成新截图', async (t) => {
  const s = await scene(t);
  await s.look('look_screen');
  const eyes = s.sight.front('看看刚才那张，不要重新截图', {})!;
  eyes.consider('recall_scene', { frame: 1 });
  await s.sight.wake();
  assert.equal(s.shots, 1);
  assert.equal(s.state.automatic.images, 1);
  await eyes.look('recall_scene', { invited: true }, new AbortController().signal);
  assert.equal(s.shots, 1);
  assert.equal(s.state.manual.images, 2);
});
test('桌面委托遭拒后不启动原生电脑操作', async () => {
  const model = new DshModel();
  let asked = false;
  const res = await model['work'](
    {
      signal: new AbortController().signal,
      source: 'text',
      voiceOutput: false,
      user: '测试',
      context: { history: [], system: '' },
      dsh: {
        sessionId: 'test',
        tool: () => assert.fail(),
        ask: async (p) => {
          asked = true;
          assert.ok(p.kind === 'approval' && p.tool === 'Computer Use');
          return { approved: false };
        },
      },
    },
    { kind: 'native', desktop: true, write: true, network: false, goal: '打开一个窗口' },
  );
  assert.equal(asked, true);
  assert.equal(res.usedTools, false);
  assert.equal(res.complete, false);
});
