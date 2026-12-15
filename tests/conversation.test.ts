import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_TEXT_LENGTH, type PlaybackReceipt, type TimedEvent } from '../shared/protocol.js';
import type { Observation } from '../server/asr-worker.js';
import { calculate } from '../server/calculator.js';
import { Conversation } from '../server/conversation.js';
import { announcesTopic, conversationContext, shouldTakeOver, endpointMs, isEcho } from '../server/dialogue-policy.js';
import type { DialogueModel, SpeechRequest } from '../server/dsh.js';
import { PlaybackEcho } from '../server/echo.js';

function observation(segment: number, text: string, properties: Partial<Observation> = {}): Observation {
  return {
    type: 'observation', segment, session: 1, text, at: 0, onsetAt: 0, lastVoiceAt: 0,
    elapsedMs: 850, voicedMs: 500, silenceMs: 550, stableMs: 180, echoRatio: 0,
    ...properties,
  };
}

test('中文轮次规则区分续说、附和、回答和明确插话', () => {
  assert.ok(endpointMs(observation(1, '如果'), false) > 1100);
  assert.ok(endpointMs(observation(1, '请给我讲一'), false) > 1100);
  assert.ok(endpointMs(observation(1, '什么是绿茶？'), false) < 550);
  assert.ok(endpointMs(observation(1, '我不想洗两个锅。', { silenceMs: 720 }), false) > 720);
  assert.ok(endpointMs(observation(1, '我回家路上突然下了一阵雨。', {
    elapsedMs: 3400, voicedMs: 1700, silenceMs: 1060,
  }), false) > 1060);
  assert.ok(announcesTopic('等等，我换个问题。'));
  assert.ok(endpointMs(observation(1, '等等，我换个问题。'), false) >= 2000);
  assert.equal(shouldTakeOver(observation(1, '嗯嗯！'), false), false);
  assert.equal(shouldTakeOver(observation(1, '是的'), true), true);
  assert.equal(shouldTakeOver(observation(1, '嗯……不对'), false), true);
  assert.equal(isEcho(observation(1, '小猫看到窗外的树。'), '小猫看到窗外的树，便跃上窗台。'), true);
  assert.equal(isEcho(observation(1, '小胖跟着主人。'), '小猫跟着主人搬家后有点害怕。'), true);
  assert.equal(isEcho(observation(1, '像我第一次看。'), '小猫第一次看见镜子里的自己。'), true);
  assert.equal(isEcho(observation(1, '是一'), '算下来是 130 元。'), true);
  assert.equal(isEcho(observation(1, '可以'), '今天去可以吗？', true), false);
  assert.equal(shouldTakeOver(observation(1, '像我第一'), false, '小猫第一次看见镜子里的自己。'), false);
});

test('四则运算正确处理折扣、负数和无效输入', () => {
  assert.equal(calculate('(120+80)*.8-30'), 130);
  assert.equal(calculate('(-5*0.3 + 10.5) / 3'), 3);
  assert.throws(() => calculate('1/(2-2)'));
  assert.throws(() => calculate('2**8'));
  assert.throws(() => calculate('Math.sqrt(2)'));
});

test('用播放参考抑制延迟回声，双讲时保留独立近端语音', () => {
  const filter = new PlaybackEcho();
  let noise = 1;
  const phrase = Int16Array.from({ length: 9600 }, () => {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    return (noise >> 18);
  });
  const secondSpeaker = Float32Array.from({ length: 320 }, (_, i) => Math.sin(i / 2.93) * 0.24);
  for (let start = 0; start < phrase.length; start += 320) {
    const ref = phrase.slice(start, start + 320);
    const speech = start >= 7040;
    const mic = Float32Array.from(ref, (_, index) => {
      const direct = (phrase[start + index - 1920] ?? 0) / 32768 * 0.55;
      const reflection = (phrase[start + index - 1922] ?? 0) / 32768 * 0.07;
      return direct + reflection + (speech ? secondSpeaker[index] : 0);
    });
    const echoed = filter.filter(mic, ref);
    if (start === 6400) {
      assert.equal(echoed, true);
      assert.ok(mic.every(sample => Math.abs(sample) < 0.001));
    }
    if (speech) {
      assert.equal(echoed, false);
      assert.ok(mic.some(sample => Math.abs(sample) > 0.16));
    }
  }
});

function harness(model: DialogueModel, voice = true) {
  const events: TimedEvent[] = [];
  const packets: { generation: number; sentence: number }[] = [];
  const synth = {
    async *speech(_text: string, signal: AbortSignal) {
      signal.throwIfAborted();
      yield Buffer.alloc(4800);
    },
  };
  const call = new Conversation(1, 'auto', model, voice ? synth : undefined, conversationContext,
    { publish: event => events.push(event) }, () => {},
    line => packets.push({ generation: line.generation, sentence: line.sentenceId }));
  const key = (generation: number, sentenceId: number) => ({ generation, turnId: generation, sentenceId });
  function ack(generation: number, sentenceId: number, phase: PlaybackReceipt['phase'], playedSamples: number) {
    call.receipt({ type: 'playback', ...key(generation, sentenceId), phase, playedSamples });
  }
  function final(segment: number, text: string, at = call.now()) {
    call.observe(observation(segment, text, { at }));
    call.observe(observation(segment, text, { type: 'final', at }));
  }
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 60; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.ok(predicate(), JSON.stringify(events));
  }
  return { call, synth, events, packets, ack, final, until };
}

test('键盘输入无需语音服务，切换到开麦后保留同一段上下文', async () => {
  const requests: SpeechRequest[] = [];
  const h = harness({
    async *reply(request) {
      requests.push(request);
      yield { type: 'text', text: '蓝鲸尾。' };
      if (!request.voiceOutput) yield { type: 'text', text: '\n下一句试试。' };
    },
  }, false);
  h.call.submit('   ');
  h.call.submit('字'.repeat(MAX_TEXT_LENGTH + 1));
  h.final(1, '没开麦时的音频');
  h.call.submit('  给我一个名字。\n三个字。  ');
  const done = (turnId: number) => h.events.some(event => event.type === 'turn.done' && event.turnId === turnId);
  await h.until(() => done(1));
  assert.deepEqual(h.events.filter(event => event.type === 'reply.delta').map(event => event.text), ['蓝鲸尾。', '\n下一句试试。']);
  assert.deepEqual(h.packets, []);
  assert.deepEqual(requests.map(({ source, user, voiceOutput }) => ({ source, user, voiceOutput })), [
    { source: 'text', user: '给我一个名字。\n三个字。', voiceOutput: false },
  ]);

  h.call.setVoice(h.synth);
  h.final(2, '切换前排队的旧转写', 0);
  h.final(3, '你刚起的名字叫什么？');
  await h.until(() => h.packets.length === 1);
  assert.equal(requests[1].source, 'voice');
  assert.equal(requests[1].user, '你刚起的名字叫什么？');
  assert.deepEqual(requests[1].context.history.at(-1)?.assistant, ['蓝鲸尾。\n下一句试试。']);
  h.call.setVoice(undefined);
  h.ack(2, 1, 'finished', 2400);
  await h.until(() => done(2));
  h.call.submit('那现在呢？');
  await h.until(() => done(3));
  assert.equal(requests[2].voiceOutput, false);
  assert.deepEqual(requests[2].context.history.at(-1)?.assistant, ['蓝鲸尾。']);
  assert.equal(h.packets.length, 1);
  h.call.end();
});

test('模型可以先自然接话，边播边等待后台结果', async () => {
  let ready!: () => void;
  const h = harness({
    async *reply() {
      yield { type: 'text', text: '下雨的话，室内是个稳妥的备选。' };
      yield { type: 'analysis.started' };
      await new Promise<void>(resolve => { ready = resolve; });
      yield { type: 'analysis.ready' };
      yield { type: 'text', text: '两小时就去最近的博物馆吧。' };
    },
  });
  h.final(1, '下雨时去公园还是博物馆，怎么比较？');
  await h.until(() => h.packets.length === 1 && !!ready);
  h.ack(1, 1, 'started', 40);
  assert.ok(!h.events.some(event => event.type === 'analysis.ready'));
  h.ack(1, 1, 'finished', 2400);
  ready();
  await h.until(() => h.packets.length === 2);
  h.ack(1, 2, 'finished', 2400);
  await h.until(() => h.events.some(event => event.type === 'turn.done'));
  assert.deepEqual(h.events.filter(event => event.type === 'sentence.ready').map(event => event.text),
    ['下雨的话，室内是个稳妥的备选。', '两小时就去最近的博物馆吧。']);
  h.call.end();
});

test('DSH 的确认只作用于当前话轮，打断会关闭旧请求', async () => {
  const answers: { user: string; answer: unknown }[] = [];
  const h = harness({
    async *reply(request) {
      const result = await request.dsh!.ask({ id: request.user, kind: 'approval', tool: 'plugin_manager', detail: '只列出插件' }, request.signal);
      answers.push({ user: request.user, answer: result });
      yield { type: 'text', text: '已收到决定。' };
    },
  }, false);
  h.call.submit('旧请求');
  await h.until(() => h.events.some(event => event.type === 'dsh.prompt' && event.turnId === 1));
  h.call.submit('新请求');
  await h.until(() => h.events.some(event => event.type === 'dsh.prompt' && event.turnId === 2));
  h.call.answerDsh('旧请求', { approved: true });
  h.call.answerDsh('新请求', { approved: false });
  await h.until(() => h.events.some(event => event.type === 'turn.done' && event.turnId === 2));
  assert.deepEqual(answers, [{ user: '旧请求', answer: { cancelled: true } }, { user: '新请求', answer: { approved: false } }]);
  assert.ok(h.events.some(event => event.type === 'dsh.prompt.closed' && event.turnId === 1));
  assert.ok(!h.events.some(event => event.type === 'reply.delta' && event.turnId === 1));
  h.call.end();
});

test('中英混说的项目近况按原话接入通用对话', async () => {
  const input = '我现在在做一个out agent';
  const requests: SpeechRequest[] = [];
  const h = harness({
    async *reply(request) {
      requests.push(request);
      yield { type: 'text', text: '听起来挺有意思，你想让它先能做什么？' };
    },
  });
  h.final(1, input);
  await h.until(() => h.packets.length === 1);
  h.ack(1, 1, 'finished', 2400);
  await h.until(() => h.events.some(event => event.type === 'turn.done'));
  assert.deepEqual(requests.map(request => request.user), [input]);
  assert.ok(!h.events.some(event => event.type === 'analysis.ready' || event.type === 'model.first' && event.role === 'analysis'));
  assert.deepEqual(h.events.filter(event => event.type === 'sentence.ready').map(event => event.text),
    ['听起来挺有意思，你想让它先能做什么？']);
  h.call.end();
});

test('附和后的不确定短词不打断，单字停令仍可接管', async () => {
  const h = harness({
    async *reply() { yield { type: 'text', text: '小猫跟着主人回了家。' }; },
  });
  h.final(1, '讲个故事');
  await h.until(() => h.packets.length === 1);
  h.ack(1, 1, 'started', 40);
  h.call.observe(observation(2, '嗯', { silenceMs: 0 }));
  h.call.observe(observation(2, '命运', { type: 'final', echoRatio: 0.18 }));
  assert.ok(h.events.some(event => event.type === 'user.ignored' && event.reason === 'uncertain'));
  h.call.observe(observation(3, '嗯', { silenceMs: 0 }));
  h.call.observe(observation(3, '亲爱的大家想听', { voicedMs: 960, echoRatio: 0.37 }));
  h.call.observe(observation(3, '你在哪里', { type: 'final', voicedMs: 900, echoRatio: 0.4 }));
  assert.ok(h.events.some(event => event.type === 'user.ignored' && event.reason === 'backchannel'));
  assert.ok(!h.events.some(event => event.type === 'turn.stop'));
  h.call.observe(observation(4, '嗯', { silenceMs: 0 }));
  h.call.observe(observation(4, '停', { type: 'final', stableMs: 0, voicedMs: 90 }));
  assert.ok(h.events.some(event => event.type === 'turn.stop' && event.reason === 'interruption'));
  h.ack(1, 1, 'stopped', 80);
  h.call.end();
});

test('上一句的回声和新发声进入同一段时，保留播放结束后的近端语音', async () => {
  const h = harness({
    async *reply() { yield { type: 'text', text: '鞋挑不怕水的，别穿白鞋出门。' }; },
  });
  h.final(1, '下雨还去公园吗？');
  await h.until(() => h.packets.length === 1);
  h.ack(1, 1, 'started', 120);
  h.call.observe(observation(2, '鞋挑不怕水的', { voicedMs: 500, echoRatio: 0.82 }));
  assert.ok(!h.events.some(event => event.type === 'turn.stop'));
  h.ack(1, 1, 'finished', 2400);
  await h.until(() => h.events.some(event => event.type === 'turn.done' && event.turnId === 1));

  const followup = '那给我说几个在室内消磨下午的点子吧';
  const near = observation(2, followup, { voicedMs: 1900, echoRatio: 0.22 });
  h.call.observe(near);
  h.call.observe({ ...near, type: 'final' });
  await h.until(() => h.packets.some(packet => packet.generation === 2));
  assert.ok(h.events.some(event => event.type === 'turn.confirmed' && event.turnId === 2 && event.text === followup));
  h.ack(2, 1, 'finished', 2400);
  await h.until(() => h.events.some(event => event.type === 'turn.done' && event.turnId === 2));
  h.call.end();
});

test('模型接收确认后的转写，临时文本只更新字幕', async () => {
  const inputs: string[] = [];
  const final = '我在做一个带 C++ 模块的 Auto Agent。';
  const h = harness({
    async *reply(request) {
      inputs.push(request.user);
      yield { type: 'text', text: '你给 C++ 模块安排了什么工作？' };
    },
  });
  h.call.observe(observation(1, '请帮我计算两件商品的价钱', { silenceMs: 280 }));
  await delay(10);
  assert.equal(h.packets.length, 0);
  assert.equal(inputs.length, 0);
  h.final(1, final);
  await h.until(() => h.packets.length === 1);
  h.ack(1, 1, 'finished', 2400);
  await h.until(() => h.events.some(event => event.type === 'turn.done'));
  assert.deepEqual(inputs, [final]);
  h.call.end();
});

test('迟到的旧结果被丢弃，改题的上下文只包含已经播完的内容', async () => {
  let oldSignal: AbortSignal | undefined;
  let ready!: () => void;
  let nextInput: SpeechRequest | undefined;
  const h = harness({
    async *reply(request) {
      if (!oldSignal) {
        oldSignal = request.signal;
        yield { type: 'analysis.started' };
        yield { type: 'analysis.ready', calculation: { expression: '(120+120)*0.8-30', value: 162 } };
        yield { type: 'text', text: '可以先看它家的优惠条件。' };
        yield { type: 'analysis.started' };
        await new Promise<void>(resolve => { ready = resolve; });
        yield { type: 'analysis.ready', calculation: { expression: '1+1', value: 2 } };
        yield { type: 'text', text: '这是旧答案。' };
        return;
      }
      nextInput = request;
      yield { type: 'text', text: '会说中文。' };
    },
  });
  h.final(1, '两件商品打八折，一共是多少钱？');
  await h.until(() => h.packets.length === 1 && !!ready);
  h.ack(1, 1, 'started', 40);
  h.final(2, '嗯嗯。');
  assert.ok(!oldSignal?.aborted);
  h.call.observe(observation(3, '等等。', { voicedMs: 140, silenceMs: 0 }));
  // A tentative stop is reversible. Only the confirmed switch invalidates the old generator.
  assert.ok(!oldSignal?.aborted);
  assert.ok(h.events.some(event=>event.type==='speech.hold'));
  h.final(3, '等等，我换个问题。你会说中文吗？');
  assert.ok(oldSignal?.aborted);
  h.ack(1, 1, 'stopped', 1200);
  ready();
  await h.until(() => h.packets.some(packet => packet.generation === 2));
  h.ack(2, 1, 'finished', 2400);
  await h.until(() => h.events.some(event => event.type === 'turn.done'));
  assert.equal(h.packets.filter(packet => packet.generation === 1).length, 1);
  const previous = nextInput?.context.history.at(-1);
  assert.deepEqual(previous?.assistant, []);
  assert.equal(previous?.calculation?.value, 162);
  assert.equal(previous?.interrupted?.playedMs, 50);
  assert.match(nextInput?.user ?? '', /中文/u);
  h.call.end();
});

test('临时停令改写为附和，保留原生成并从暂停处恢复', async () => {
  const h = harness({ async *reply() { yield { type: 'text', text: '小猫在门口等着。' }; } });
  try {
    h.final(1, '讲个故事');
    await h.until(() => h.packets.length === 1);
    h.ack(1, 1, 'started', 100);
    h.call.observe(observation(2, '等等', { silenceMs: 0, stableMs: 0, voicedMs: 180 }));
    h.call.observe(observation(2, '嗯嗯', { type: 'final' }));
    const types: string[] = h.events.map(e => e.type);
    assert.ok(types.includes('speech.hold') && types.includes('speech.resume'));
    assert.ok(!types.includes('turn.stop'));
    h.ack(1, 1, 'finished', 2400);
    await h.until(() => !h.call.working);
  } finally { h.call.end(); }
});

test('仍在播报时回声标记也能解除，未起播的下一句不会吞掉同名短语', async () => {
  for (const echo of [true, false]) {
    const h = harness({ async *reply() {
      yield { type: 'text', text: '先看第一个地方。' };
      yield { type: 'text', text: '杭州西湖是第二个地方。' };
    } });
    try {
      h.final(1, '介绍两个地方');
      await h.until(() => h.packets.length === 1);
      h.ack(1, 1, 'started', 240);
      await h.until(() => h.packets.length === 2);
      if (echo) h.call.observe(observation(2, '先看第一个地方', { voicedMs: 420, echoRatio: .8, silenceMs: 0 }));
      const text = echo ? '明天我想去市里买双跑鞋' : '杭州西湖';
      const input = observation(2, text, { voicedMs: 1800 });
      h.call.observe(input);
      h.call.observe({...input, type: 'final'});
      assert.ok(h.events.some(e => e.type === 'turn.confirmed' && e.text === text));
    } finally { h.call.end(); }
  }
});

test('长语音分段不能结束话轮，未完成与撤回的命令不进入模型', async () => {
  const inputs: string[] = [];
  const finish: unknown[] = [];
  const call = new Conversation(1, 'auto', { async *reply(r) { inputs.push(r.user); yield {type:'text',text:'收到。'}; } },
    {async *speech(){yield Buffer.alloc(4800);}}, conversationContext, {publish() {}}, m=>finish.push(m), ()=>{});
  try {
    const text = '用 DSH 把报告写到工作区，但是';
    call.observe(observation(1, text, { elapsedMs: 26000, voicedMs: 25900, silenceMs: 0 }));
    assert.deepEqual(finish, []);
    for (const [i,user] of [text, text+'先别执行，我还没说完'].entries()) {
      call.observe(observation(i+1,user));
      call.observe(observation(i+1,user,{type:'final'}));
      await delay(8);
    }
    assert.deepEqual(inputs, []);
  } finally {call.end();}
});

