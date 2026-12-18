import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { SpeechSegmenter, stitch, repetitive } from '../server/speech-segmenter.js';
import { TurnController } from '../server/turn-controller.js';
import { sentences, speechBoundary } from '../server/speech-composer.js';
import { ReplyPlanner } from '../server/reply-planner.js';
import { PlaybackLedger } from '../server/playback-ledger.js';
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

test('短插话立即让出话轮，停播后仍等用户接上问题，普通开场沿用原端点', () => {
  const turns = new TurnController();
  const phrase = '我想再问一件事情';
  assert.equal(turns.observe(mic(phrase), talking)?.action, 'cancel');
  const breath = mic(phrase, { silenceMs: 1200 });
  assert.equal(turns.observe(breath, idle)?.finish, undefined);
  assert.ok(new TurnController().observe(breath, idle)?.finish);
  assert.ok(turns.observe(mic(phrase + '几点结束', { voicedMs: 2800, silenceMs: 850 }), idle)?.finish);
});

test('短音频仅在口播且转写为空时复核，复核音频不包含静音尾部也不影响滚动游标', () => {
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
  assert.ok(new TurnController().observe(mic('',{voicedMs:390}), talking)?.recheckShortAudio);
  assert.equal(new TurnController().observe(mic('',{voicedMs:390}), idle)?.recheckShortAudio, false);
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
  assert.ok(c.observe(mic(s.text, { type: 'final', unreliable: true }), idle)?.invalid);
});
test('VAD 静音拖尾不计入打断时长，独立人声按声学时长暂停', () => {
  const t = new TurnController();
  const frame = (independentMs: number, text = '') =>
    t.observe(mic(text, { voicedMs: 500, independentMs, silenceMs: 0 }), talking)?.action;
  assert.equal(frame(50), undefined);
  assert.equal(frame(120), 'duck');
  assert.equal(frame(130), undefined);
  assert.equal(frame(130, '停'), undefined);
  assert.equal(frame(210,'甲'),'hold');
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
  assert.equal(ledger.heard, '先做个演示');
  assert.equal(ledger.snapshot().pending[0].text,line.text);
  assert.deepEqual(h.assistant, []);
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

test('打断后追问等待迟到的停播位置，复用可信前缀，继续说也不会重复工具', async () => {
  const audio: string[] = [];
  const events: ConversationEvent[] = [];
  let calls = 0;
  const c = new Conversation(
    1,
    'native',
    {
      async *reply(request) {
        calls++;
        if(calls===2)assert.match(JSON.stringify(request.playback?.()),/先做个演示/);
        yield { type: 'text', text: ['先做个演示，然后再解释。','我刚才说到“先做个演示”。','然后再解释。'][calls-1] };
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
    assert.equal(calls, 3);
    assert.ok(events.some(e => e.type === 'speech.prefix' && e.turnId === 1));
  } finally {
    c.end();
  }
});

test('句号变化可以复用，改词和问号会废弃', () => {
  const t = new TurnController();
  const first = t.observe(mic('什么是绿茶'), idle)!;
  const next = t.observe(mic('什么是绿茶。'), idle)!;
  assert.equal(next.obsolete, false);
  assert.equal(next.revision, first.revision);
  assert.ok(t.observe(mic('什么是红茶？'), idle)?.obsolete);
  t.observe(mic('我今天好累'), idle);
  assert.ok(t.observe(mic('我今天好累？'), idle)?.obsolete);
});
