import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { SpeechSegmenter, stitch, repetitive } from '../server/speech-segmenter.js';
import { TurnController } from '../server/turn-controller.js';
import { sentences, speechBoundary } from '../server/speech-composer.js';
import { ReplyPlanner, plainChat } from '../server/reply-planner.js';
import { PlaybackLedger } from '../server/playback-ledger.js';
import { TaskAnnouncer, brief, needsAcknowledgement } from '../server/task-announcer.js';
import { Conversation } from '../server/conversation.js';
import { conversationContext, type HeardTurn } from '../server/dialogue-policy.js';
import type { Observation } from '../server/asr-worker.js';
import type { ConversationEvent, TaskState } from '../shared/protocol.js';

const mic = (text: string, fields: Partial<Observation> = {}): Observation => ({
  type: 'observation',
  segment: 1,
  session: 1,
  text,
  at: 2200,
  onsetAt: 0,
  lastVoiceAt: 1900,
  elapsedMs: 2200,
  voicedMs: 1900,
  silenceMs: 300,
  stableMs: 240,
  echoRatio: 0,
  ...fields,
});
const idle = { question: false, reference: '', audible: false, active: false };
const talking = { ...idle, active: true, audible: true };
const key = { turnId: 1, generation: 1 };

test('近音停令只在口播时复核，复核音频不包含静音尾部也不影响滚动游标', () => {
  const s = new SpeechSegmenter(1, []);
  for (let frame = 1; frame <= 120; frame++) s.append(frame, new Float32Array(320).fill(frame), 0);
  const clip = s.shortClip(42)!;
  assert.equal(clip.length, 42 * 320);
  assert.equal(clip.at(-1), 42);
  assert.equal(s.through, 0);
  assert.equal(s.shortClip(110), undefined);
  const quiet = new SpeechSegmenter(1, []);
  for (let frame = 1; frame <= 50; frame++) quiet.append(frame, new Float32Array(320).fill(frame < 11 ? 0 : .1),0);
  assert.equal(quiet.shortClip(50)?.length,43*320);
  assert.ok(new TurnController().observe(mic('提一下'), talking)?.checkStop);
  assert.equal(new TurnController().observe(mic('提一下'), idle)?.checkStop, false);
});

test('首句等到语意完整再送出，不切开金额和时刻', async () => {
  assert.equal(speechBoundary('门外站着一只猫，'), 0);
  const file: string[] = [];
  for await (const line of sentences(['读完了 [sample.', 'txt](sample.txt)。'])) file.push(line);
  assert.deepEqual(file, ['读完了 sample.txt。']);
  assert.equal(speechBoundary('门外站着一只猫，在等你。'), '门外站着一只猫，在等你。'.length);
  assert.equal(speechBoundary('好呀，主人，'), 0);
  const lines: string[] = [];
  for await (const line of sentences(['这份报价是 1,', '250.50 元。出发时间是 12:', '30。'])) lines.push(line);
  assert.deepEqual(lines, ['这份报价是 1,250.50 元。', '出发时间是 12:30。']);
});

test('尚有未解码的人声时不为过时的字幕发出请求', () => {
  const turns = new TurnController();
  assert.equal(turns.observe(mic('我今天好累', { pendingVoiceMs: 360 }), idle)?.speculative, false);
  assert.equal(turns.observe(mic('我今天好累', { pendingVoiceMs: 0 }), idle)?.speculative, true);
});

test('分窗上限 8 秒，保留一秒重叠，不重复插入词，不丢前文', () => {
  assert.deepEqual(stitch('今天天气真好。', '天气真好，我们去走走。'), {
    text: '今天天气真好。我们去走走。',
    aligned: true,
  });
  const segment = new SpeechSegmenter(1, []);
  for (let i = 1; i <= 400; i++) segment.append(i, new Float32Array(320).fill(i), 0);
  const first = segment.next(400, true)!;
  assert.equal(first.samples.length, 128000);
  segment.accept(first.window, '我把项目的第一版跑通了');
  for (let i = 401; i <= 520; i++) segment.append(i, new Float32Array(320), 0);
  const second = segment.next(520, true)!;
  assert.equal(second.samples[0], 351);
  segment.accept(second.window, '跑通了，后来正式发布了。');
  assert.equal(segment.text, '我把项目的第一版跑通了，后来正式发布了。');
  assert.equal(segment.unreliable, false);
});
test('严重回退走二次识别，失败时禁止直接提交。异常重复不显示', () => {
  const s = new SpeechSegmenter(1, []);
  for (let i = 1; i <= 140; i++) s.append(i, new Float32Array(320), 0);
  s.accept(s.next(120, true)!.window, '请用DSH查看这个目录里的内容');
  s.accept(s.next(140, true)!.window, '我');
  const retry = s.next(140, false)!;
  assert.ok(retry.window.retry);
  s.accept(retry.window, '我');
  assert.ok(s.unreliable);
  const c = new TurnController();
  const d = c.observe(mic('它是一个支柱啊'.repeat(48)), idle)!;
  assert.equal(d.partial, undefined);
  assert.ok(repetitive('它是一个支柱啊'.repeat(48)));
  assert.ok(c.observe(mic(s.text, { type: 'final', unreliable: true }), idle)?.clarification);
});
test('短问与操作的端点分级，明确停令可快速让话，问句之后的短答接管', () => {
  const finish = (text: string, silenceMs: number) =>
    new TurnController().observe(mic(text, { silenceMs, elapsedMs: 1900 + silenceMs }), idle)?.finish;
  assert.equal(finish('在吗', 340), 320);
  assert.equal(finish('讲个故事', 650), 580);
  assert.equal(finish('帮我修改文件', 700), undefined);
  assert.equal(finish('帮我修改文件', 940), 930);
  assert.equal(finish('我想', 1000), undefined);
  const t = new TurnController();
  assert.equal(t.observe(mic('', { voicedMs: 120, silenceMs: 0 }), talking)?.action, 'duck');
  assert.equal(t.observe(mic('停', { voicedMs: 135, silenceMs: 0 }), talking)?.action, 'hold');
  assert.equal(t.observe(mic('停', { type: 'final' }), talking)?.action, 'cancel');
  for (const text of ['嗯', '好', '不']) {
    t.observe(mic(text), { ...talking, question: true });
    assert.equal(t.observe(mic(text, { type: 'final' }), talking)?.action, 'cancel');
  }
});
test('VAD 静音拖尾不计入打断时长，短停令仍可提前暂停', () => {
  const t = new TurnController();
  const frame = (independentMs: number, text = '') =>
    t.observe(mic(text, { voicedMs: 500, independentMs, silenceMs: 0 }), talking)?.action;
  assert.equal(frame(50), undefined);
  assert.equal(frame(120), 'duck');
  assert.equal(frame(130), undefined);
  assert.equal(frame(130, '停'), 'hold');
});
test('倾听动作在自然停顿才触发，至少间隔八秒', () => {
  const t = new TurnController();
  const nod = (at: number, silenceMs: number) =>
    t.observe(mic('我今天出去玩', { at, elapsedMs: at, silenceMs }), idle)?.nod;
  assert.equal(nod(4200, 0), false);
  assert.equal(nod(4400, 200), true);
  assert.equal(nod(7500, 200), false);
  assert.equal(nod(12400, 200), true);
});
test('推测不接触工具，敏感信息、指令不提前发送，识别和上下文更改均丢弃候选', async () => {
  for (const text of [
    '我今天收到验证码了',
    '我现在的密码是123',
    '记住我今天好累',
    '帮我查一下新闻',
    '请用DSH执行脚本',
    '我今天帮我创建文件',
    '我现在住在哪里',
    '我今天心情不错，顺便修改一下文件',
  ])
    assert.ok(!plainChat(text), text);
  const events: ConversationEvent[] = [];
  const controller = new AbortController();
  const snapshots = () => conversationContext.snapshot([], '');
  const requests: AbortSignal[] = [];
  const plan = new ReplyPlanner(
    {
      async *preview(_c, _u, signal) {
        requests.push(signal);
        yield '辛苦了。';
        yield '先歇一会。';
      },
      async *reply() {
        throw Error('不应使用完整工具入口');
      },
    },
    e => events.push(e),
  );
  const user = '我今天好累';
  plan.prepare(1, 1, user, snapshots);
  plan.prepare(1, 1, user, snapshots);
  plan.discard();
  assert.equal(requests.length, 1);
  assert.ok(requests[0].aborted);
  plan.prepare(1, 2, user, snapshots);
  assert.equal(plan.take(user, { ...snapshots(), revision: 2 }, controller.signal), undefined);
  plan.prepare(1, 3, user, snapshots);
  plan.confirm(1, 4);
  assert.equal(plan.take(user, snapshots(), controller.signal), undefined);
  plan.prepare(1, 5, user, snapshots);
  plan.confirm(2, 5);
  assert.equal(plan.take(user, snapshots(), controller.signal), undefined);
  plan.prepare(2, 1, user, snapshots);
  plan.confirm(2, 1);
  let text = '';
  for await (const part of plan.take(user, snapshots(), controller.signal)!) text += part;
  assert.equal(text, '辛苦了。先歇一会。');
  assert.equal(events.filter(e => e.type === 'preview.state' && e.state === 'reused').length, 1);
});

test('稳定草稿只在最终确认后合成，关闭提前准备后使用普通回复', async () => {
  for (const enabled of [true, false]) {
    let previews = 0,
      normal = 0,
      spoken = '';
    const c = new Conversation(
      1,
      'auto',
      {
        async *preview() {
          previews++;
          yield '先歇一会。';
        },
        async *reply() {
          normal++;
          yield { type: 'text', text: '辛苦了。' };
        },
      },
      {
        async *speech(text) {
          spoken = text;
          yield Buffer.alloc(200);
        },
      },
      conversationContext,
      { publish() {} },
      () => {},
      () => {},
    );
    try {
      c.setPreview(enabled);
      c.start();
      c.observe(mic('我今天好累'));
      await flush();
      assert.equal(spoken, '');
      assert.equal(previews, Number(enabled));
      c.observe(mic('我今天好累', { type: 'final' }));
      await flush();
      assert.equal(normal, Number(!enabled));
      assert.equal(spoken, enabled ? '先歇一会。' : '辛苦了。');
    } finally {
      c.end();
    }
  }
});
test('已播前缀必须与合成文本对齐，重复和续说不会泄露未播放的内容', () => {
  const h: HeardTurn = { turnId: 1, user: '问题', assistant: [] };
  const ledger = new PlaybackLedger(key, h, (_, pcm, accept) => {
    assert.equal(pcm.length, 16000);
    accept('先做个演示。');
  });
  const line = {
    ...key,
    sentenceId: 1,
    text: '先做个演示，然后再解释。',
    played: 24000,
    sent: 48000,
    started: true,
    stopped: false,
    finished: false,
    audioDone: true,
    chunks: [Buffer.alloc(96000)],
  };
  ledger.lines.push(line);
  ledger.finish(line, false);
  assert.equal(h.interrupted?.prefix, '先做个演示');
  assert.equal(ledger.answer('刚刚那句话再说一遍'), '先做个演示');
  assert.equal(ledger.answer('接着说'), '然后再解释。');
  assert.deepEqual(h.assistant, []);
});
test('后台播报只在空闲后交付一次，已读、取消、敏感、错误都分开处理', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let free = false;
  const spoken: string[] = [];
  const queue = new TaskAnnouncer(
    () => free,
    (_, text) => spoken.push(text),
  );
  const event: TaskState = {
    ...key,
    type: 'task.state',
    state: 'ended',
    id: 'a',
    result: '还差三项。',
    message: '工具已返回结果',
  };
  queue.offer(event);
  t.mock.timers.tick(1800);
  assert.deepEqual(spoken, []);
  free = true;
  queue.activity();
  t.mock.timers.tick(1499);
  assert.deepEqual(spoken, []);
  t.mock.timers.tick(1);
  assert.equal(spoken.length, 1);
  queue.offer({ ...event, id: 'b' });
  queue.read('b');
  queue.offer({ ...event, id: 'c' });
  queue.offer({ ...event, id: 'c', state: 'cancelled', result: undefined });
  t.mock.timers.tick(2000);
  assert.equal(spoken.length, 1);
  assert.doesNotMatch(brief({ ...event, result: '你的密码是TEST' })!, /TEST/);
  assert.match(brief({ ...event, message: '工具执行失败' })!, /失败/);
  queue.clear();
});

test('安静尾帧不能把已消除的回声变成新任务，独立人声可以接管', () => {
  const c = new TurnController();
  const tail = { echoRatio: 0.78, recentEcho: 0, independentMs: 20, voicedMs: 2800 };
  const ghost = '请执行刚才的任务';
  const first = c.observe(mic(ghost, tail), talking)!;
  assert.equal(first.ignore, 'echo');
  assert.equal(first.action, undefined);
  assert.equal(first.partial, undefined);
  const actual = c.observe(
    mic('我去散步了', { ...tail, independentMs: 720, voicedMs: 3500, echoRatio: 0.55, type: 'final' }),
    talking,
  )!;
  assert.equal(actual.ignore, undefined);
  assert.equal(actual.action, 'cancel');
});

test('滚动窗口内句首同音修订可保留，未对齐的最后短指令必须澄清', () => {
  const s = new SpeechSegmenter(1, []);
  for (let i = 1; i <= 400; i++) s.append(i, new Float32Array(320), 0);
  s.accept(s.next(350, true)!.window, '家里这只小猫总是喜欢躺在门口的垫子上面打滚');
  s.accept(s.next(400, true)!.window, '邻居家的猫最喜欢躺在门口的垫子上面打滚然后睡觉');
  assert.ok(s.rolling);
  assert.match(s.text, /然后睡觉/u);
  for (let i = 401; i <= 430; i++) s.append(i, new Float32Array(320), 0);
  s.accept(s.next(430, true)!.window, '先别执行');
  const retry = s.next(430, true)!;
  assert.ok(retry.window.retry);
  s.accept(retry.window, '先别执行');
  assert.ok(s.unreliable);
});

test('临时任务、记忆改写和撤回不会发出提前请求或提交副作用', async () => {
  const actions: string[] = [];
  const c = new Conversation(
    1,
    'auto',
    {
      async *preview() {
        actions.push('preview');
        yield '好';
      },
      async *reply() {
        actions.push('tool');
        yield { type: 'text', text: '好。' };
      },
    },
    {
      async *speech() {
        yield Buffer.alloc(1000);
      },
    },
    {
      ...conversationContext,
      confirm() {
        actions.push('memory');
        return undefined;
      },
    },
    { publish() {} },
    () => {},
    () => {},
  );
  try {
    c.start();
    for (const text of ['帮我把文件改成', '用 DSH 运行工作区脚本', '记住以后叫我团子', '刚才说的先别执行'])
      c.observe(mic(text));
    c.observe(mic('记住以后叫我团子，但是先别记', { type: 'final' }));
    await flush();
    assert.deepEqual(actions, []);
    assert.equal(new TurnController().observe(mic('先别改了'), idle)?.clarification, undefined);
    for (const pending of [
      '用 DSH 删除那个',
      '打开文件，我想……',
      '用 DSH 发给',
      '记住以后叫我',
      '请用 DSH 执行，但是先别',
    ]) {
      const turns = new TurnController();
      turns.observe(mic(pending), idle);
      assert.ok(turns.observe(mic(pending, { type: 'final', silenceMs: 3500 }), idle)?.clarification, pending);
    }
  } finally {
    c.end();
  }
});

test('播报队列拒绝重复交付，清空后不发迟到结果', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivered: string[] = [];
  const queue = new TaskAnnouncer(
    () => true,
    id => delivered.push(id),
  );
  const event: TaskState = {
    ...key,
    type: 'task.state',
    state: 'ended',
    id: 'job',
    result: '三项待处理。',
    message: '工具已返回结果',
  };
  queue.offer(event);
  t.mock.timers.tick(1500);
  queue.offer(event);
  t.mock.timers.tick(1800);
  queue.offer({ ...event, id: 'next' });
  queue.clear();
  t.mock.timers.tick(1800);
  assert.deepEqual(delivered, ['job']);
});

test('打断后追问等待迟到的停播位置，复用可信前缀，继续说也不会重复工具', async () => {
  const audio: string[] = [];
  const events: ConversationEvent[] = [];
  let calls = 0;
  const c = new Conversation(
    1,
    'native',
    {
      async *reply() {
        calls++;
        yield { type: 'text', text: '先做个演示，然后再解释。' };
      },
    },
    {
      async *speech(line) {
        audio.push(line);
        yield Buffer.alloc(96000);
      },
    },
    conversationContext,
    {
      publish(e) {
        events.push(e);
      },
    },
    msg => {
      if (msg.type === 'heard') setTimeout(() => c.heardPrefix(1, msg.id, '先做个演示'), 10);
    },
    () => {},
  );
  const playback = (id: number, phase: 'started' | 'stopped' | 'finished', playedSamples: number) =>
    c.receipt({ type: 'playback', turnId: id, generation: id, sentenceId: 1, phase, playedSamples });
  const wait = async (condition: () => boolean) => {
    for (let j = 0; j < 80 && !condition(); j++) await new Promise(r => setTimeout(r, 8));
    assert.ok(condition());
  };
  try {
    c.start();
    c.submit('给我解释一下');
    await wait(() => audio.length === 1);
    playback(1, 'started', 100);
    c.submit('你刚才说到哪里了');
    playback(1, 'stopped', 24000);
    await wait(() => audio.length === 2);
    assert.equal(audio[1], '我刚才说到“先做个演示”。');
    playback(2, 'finished', 48000);
    await wait(() => !c.working);
    c.submit('接着说');
    await wait(() => audio.length === 3);
    assert.equal(audio[2], '然后再解释。');
    assert.equal(calls, 1);
    assert.ok(events.some(e => e.type === 'speech.prefix' && e.turnId === 1));
  } finally {
    c.end();
  }
});

test('只有句末标点变化的明确问句可以复用，改词和语义不同的问号会废弃', () => {
  const t = new TurnController();
  const first = t.observe(mic('什么是绿茶'), idle)!;
  const next = t.observe(mic('什么是绿茶？'), idle)!;
  assert.equal(next.obsolete, false);
  assert.equal(next.revision, first.revision);
  assert.ok(t.observe(mic('什么是红茶？'), idle)?.obsolete);
  t.observe(mic('我今天好累'), idle);
  assert.ok(t.observe(mic('我今天好累？'), idle)?.obsolete);
});

test('只有耗时的正式工作才简短接话，插话只撤回接话，工作独立运行', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const voice = new AbortController();
  assert.equal(await needsAcknowledgement(Promise.resolve('结果'), voice.signal), false);
  assert.equal(await needsAcknowledgement(Promise.reject(Error('失败')), voice.signal), false);
  let resolve!: (value: string) => void;
  const work = new Promise<string>(done => (resolve = done));
  const slow = needsAcknowledgement(work, voice.signal);
  t.mock.timers.tick(800);
  assert.equal(await slow, true);
  const interrupted = needsAcknowledgement(work, voice.signal);
  voice.abort();
  assert.equal(await interrupted, false);
  resolve('真实结果');
  assert.equal(await work, '真实结果');
});

test('外放双讲时仅在刚听到稳定停令后接受近音修订，不误吞真实的提一下或附和', () => {
  for (const [partial, final, stop] of [
    ['听一下', '提一下', true],
    ['停一下', '嗯嗯', false],
    ['提一下', '提一下', false],
    ['听一下', '提一下这份报告的重点', false],
  ] as const) {
    const t = new TurnController();
    t.observe(mic(partial, { at: 11147, stableMs: 0, lastVoiceAt: 11147, silenceMs: 0 }), talking);
    t.observe(mic(partial, { at: 11380, stableMs: 233, lastVoiceAt: 11380, silenceMs: 0 }), talking);
    t.observe(mic(final, { at: 11405, stableMs: 0, lastVoiceAt: 11405, silenceMs: 0 }), talking);
    const result = t.observe(
      mic(final, { type: 'final', at: 12525, stableMs: 1120, lastVoiceAt: 11945, silenceMs: 580 }),
      talking,
    )!;
    assert.equal(result.stop, stop);
    if (stop) assert.equal(result.action, 'cancel');
    if (final === '嗯嗯') assert.equal(result.action, 'resume');
  }
});
test('主动简报跳过寒暄和读完提示，优先报告失败，保留普通词的首字', () => {
  const event: TaskState = {
    ...key,
    type: 'task.state',
    state: 'ended',
    id: 'a',
    result: '主人，读好了，就一遍。待处理的是三项。',
    message: '工具已返回结果',
  };
  assert.match(brief(event)!, /待处理的是三项/);
  assert.match(brief({ ...event, result: '好消息，已经通过。' })!, /好消息/);
  assert.match(brief({ ...event, result: '检查过了。编译失败，依赖版本冲突。' })!, /依赖版本冲突/);
  assert.doesNotMatch(brief({ ...event, result: '主人，读好了。后面有密码。' })!, /密码/);
});

test('带语气词的等等先让话，继续听完后面的换题内容', () => {
  const c = new TurnController();
  c.observe(mic('等等', { silenceMs: 0 }), talking);
  const pause = c.observe(mic('等等啊', { silenceMs: 720 }), talking)!;
  assert.equal(pause.finish, undefined);
  assert.equal(pause.stop, true);
  assert.equal(c.observe(mic('等等啊，我换个问题', { silenceMs: 900 }), talking)?.finish, undefined);
  const question = c.observe(mic('等等啊我换个问题你会说中文吗', { type: 'final' }), talking)!;
  assert.equal(question.stop, false);
  assert.equal(question.ignore, undefined);
});
