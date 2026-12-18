// Synthetic JPEGs only. No desktop access or user history.
import { DshModel } from '../dist/server/dsh.js';
import { ScreenCompanion, SightBudget } from '../dist/server/sight.js';
import { strict as assert } from 'node:assert';
import sharp from 'sharp';
const m = new DshModel();
let shots = 0,
  status;
const frame = async (n) =>
  sharp({ create: { width: 960, height: 540, channels: 3, background: ['#0000ff', '#ff0000', '#00ff00'][n % 3] } })
    .jpeg()
    .toBuffer();
const vision = new ScreenCompanion(
  {
    observe: m.observeScreen.bind(m),
    idle: () => true,
    emit: (e) => {
      if (e.type === 'sight.status') status = e;
    },
    say: () => {},
    context: () => ({}),
    open: async () => ({ capture: async () => frame(shots++), close() {} }),
  },
  new SightBudget(),
);
try {
  await m.open();
  await vision.configure({ display: 'synthetic', auto: false, speak: false });
  async function ask(user) {
    let reply = '';
    for await (const event of m.reply(
      {
        user,
        source: 'text',
        voiceOutput: false,
        context: { history: [], system: '你是大肥鱼。' },
        eyes: vision.front(user, {}),
        signal: AbortSignal.timeout(25000),
      },
      'auto',
    )) {
      if (event.type === 'text') reply += event.text;
    }
    console.log(user, reply, shots, status.manual);
    return reply;
  }
  assert.match(await ask('请看一下我的屏幕，告诉我是什么颜色。'), /蓝/);
  assert.equal(shots, 1);
  assert.match(await ask('再看一眼屏幕，和刚才那张比较，颜色从什么变成了什么？'), /红/);
  assert.equal(shots, 2);
  assert.match(await ask('请回看你第一次看到的那张屏幕截图，是什么颜色？不要重新拍。'), /蓝/);
  assert.equal(shots, 2);
  assert.ok(status.manual.tokens > 0);
  await vision.configure({ display: 'synthetic', auto: true, speak: false });
  const eyes = vision.front('想看看三色转场的先后顺序', {});
  eyes.consider('focus_screen');
  // Skip the quiet period for this integration test. The model may remain silent.
  await vision.wake();
  assert.equal(shots, 5);
  assert.equal(status.automatic.images, 3);
  assert.equal(status.automatic.requests, 1);
  assert.ok(status.automatic.tokens > 0);
  assert.equal(status.recent[0].tokens, status.automatic.tokens);
  console.log('自主集中观察', status.automatic);
  vision.stop();
  assert.equal(vision.enabled, false);
} finally {
  vision.stop();
  await m.close();
}
