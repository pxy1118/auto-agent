import assert from 'node:assert/strict';
import test from 'node:test';
import { SPEECH_RATE } from '../shared/protocol.js';
import { sentences } from '../server/speech-composer.js';
import { SpeechPacing } from '../server/speech-pacing.js';
import { PlaybackLedger } from '../server/playback-ledger.js';

const samples = SPEECH_RATE / 1000;
const silence = (ms: number) => Buffer.alloc(ms * samples * 2);
const tone = (ms: number) => Buffer.alloc(ms * samples * 2, 18);

async function collect<T>(source: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

async function render(raw: Buffer, text: string, packet = 3840) {
  const pacing = new SpeechPacing(text);
  async function* packets() {
    for (let i = 0; i < raw.length; i += packet) yield raw.subarray(i, i + packet);
  }
  const chunks = await collect(pacing.stream(packets()));
  return { pcm: Buffer.concat(chunks), pause: pacing.pauseMs };
}

test('逐字和逗号处分片仍能整句口播，短回应跟下一句连读', async () => {
  for (const lines of [
    ['你今天已经忙了一整天，先坐下来喝口水吧。', '剩下的事，咱们慢慢来。'],
    ['好呀。那我们沿着河边走，等太阳下山再回去。'],
    ['先别急。你从头说，我听着呢。'],
    ['好呀。'],
    ['你呢？', '你是怎么想的？'],
    ['我想买苹果、牛奶和面包，回去做早餐。', '顺便帮我看看价格，别忘了特价区。'],
  ]) {
    const text = lines.join('');
    for (const parts of [lines, [...text], text.split(/(?<=[，。])/u)]) {
      assert.deepEqual(await collect(sentences(parts)), lines);
    }
  }
  assert.deepEqual(await collect(sentences(['好呀。\n', '我看一下。'])), ['好呀。', '我看一下。']);
});

test('连读已经到齐的短句，逐句到达不等待，播完后可以单独复述末句', async () => {
  const a = '你今天已经忙了一整天，先坐下来喝口水吧。';
  const b = '剩下的事，咱们慢慢来。';
  assert.deepEqual(await collect(sentences([a + b])), [a + b]);
  assert.deepEqual(await collect(sentences([a, b])), [a, b]);
  assert.deepEqual(await collect(sentences([a + '\n' + b])), [a, b]);
  const key = { turnId: 1, generation: 1 };
  const ledger = new PlaybackLedger(key, { turnId: 1, user: '', assistant: [] });
  ledger.finish({ ...key, sentenceId: 1, text: a + b, played: 24000, sent: 24000, started: true,
    audioDone: true, finished: false, stopped: false, chunks: [] }, true);
  assert.equal(ledger.answer('上一句再说一遍'), b);
});

test('过长句子回退到完整分句，无标点时保留跨界金额和代理对', async () => {
  const first = '我刚从那家新开的面包店门前路过，';
  const second = '看见橱窗里整整齐齐摆着一排刚出炉还冒着热气的巧克力面包。';
  for (const parts of [[first + second], [...(first + second)]])
    assert.deepEqual(await collect(sentences(parts)), [first, second]);
  for (const item of ['1,250.50', '12:30', '😊']) {
    const text = '甲'.repeat(47) + item + '乙'.repeat(15);
    const lines = await collect(sentences([...text]));
    assert.equal(lines.length, 2);
    assert.equal(lines.join(''), text);
    assert.ok(lines.some(line => line.includes(item)));
  }
});

test('仅截去过量首尾静音，保留句中长停顿和轻音，结果与网络包边界无关', async () => {
  const middle = Buffer.concat([tone(137), silence(640), Buffer.alloc(2400, 1), tone(113)]);
  const raw = Buffer.concat([silence(190), middle, silence(810)]);
  const expected = Buffer.concat([silence(60), middle, silence(270)]);
  for (const packet of [2, 514, 3840, raw.length]) {
    const { pcm, pause } = await render(raw, '慢慢来。', packet);
    assert.equal(pcm.length, expected.length);
    assert.ok(pcm.equals(expected));
    assert.equal(pause, 0);
  }
});

test('按句尾和已有静音补足停顿，不把额外空白记入播放采样；淡入淡出只在整句边缘', async () => {
  for (const [text, target] of [['说到这，', 90], ['说到这。', 190], ['说到这？', 230]] as const) {
    const raw = Buffer.concat([tone(290), silence(20)]);
    const { pcm, pause } = await render(raw, text);
    assert.equal(pause, target - 20);
    assert.equal(pcm.length, raw.length);
    assert.equal(pcm.readInt16LE(0), 0);
    assert.ok(pcm.subarray(144).equals(raw.subarray(144)));
  }
  const { pcm } = await render(tone(257), '嗯。');
  assert.equal(pcm.length, tone(257).length);
  assert.equal(pcm.readInt16LE(pcm.length - 2), 0);
});

test('不等整句合成就送出首包，提前关闭时释放上游', async () => {
  let closed = false;
  async function* stream() {
    try {
      yield tone(80);
      assert.fail('首包不应等待下一次推理');
    } finally {
      closed = true;
    }
  }
  for await (const chunk of new SpeechPacing('好。').stream(stream())) {
    assert.ok(chunk.length);
    break;
  }
  assert.ok(closed);
});
