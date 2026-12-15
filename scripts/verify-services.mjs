import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { DshModel } from '../dist/server/dsh.js';
import { createBreeze } from '../dist/server/breeze.js';
import { loadCharacterVoice } from '../dist/modules/character/voice.js';
import { conversationContext } from '../dist/server/dialogue-policy.js';

const output = new URL('../output/verification/', import.meta.url);
const model = new DshModel();
const breeze = createBreeze(await loadCharacterVoice(resolve(import.meta.dirname, '..')));
const measurements = { provider: model.provider, model: model.model };
await mkdir(output, { recursive: true });

try {
  await model.open();
  const user = '我现在在做一个out agent';
  const request = (text, signal) => ({ context: conversationContext.snapshot([], text), user: text, signal });
  measurements.dialogue = [];
  for (const input of [user, '两件都是120元，打八折再减30元，一共多少钱？']) {
    const origin = performance.now();
    const stamp = () => Math.round(performance.now() - origin);
    const turn = { user: input, reply: '', tools: [] };
    for await (const update of model.reply(request(input, AbortSignal.timeout(25_000)), 'auto')) {
      if (update.type === 'text') {
        turn.firstTextMs ??= stamp();
        turn.reply += update.text;
      } else turn.tools.push({ ...update, at: stamp() });
    }
    assert.ok(turn.reply.trim());
    measurements.dialogue.push(turn);
  }
  assert.equal(measurements.dialogue[0].tools.length, 0);
  assert.doesNotMatch(measurements.dialogue[0].reply, /列式|折扣|题目条件/u);
  assert.ok(measurements.dialogue[1].tools.some(update => update.calculation?.value === 162));

  const abort = new AbortController();
  const cancelled = model.reply(request(user, abort.signal), 'single')[Symbol.asyncIterator]();
  assert.equal((await cancelled.next()).done, false);
  const cancellation = performance.now();
  abort.abort();
  const next = model.probe(AbortSignal.timeout(10_000)).then(() => Math.round(performance.now() - cancellation));
  await Promise.all([
    assert.rejects(cancelled.next(), { name: 'AbortError' })
      .then(() => { measurements.dshCancelledMs = Math.round(performance.now() - cancellation); }),
    next.then(ms => { measurements.dshReplacementMs = ms; }),
  ]);

  const stop = new AbortController();
  const longSpeech = breeze.speech('春天午后的空气刚刚好，窗边的树叶在风里轻轻响。我们可以沿着小路慢慢走。', stop.signal);
  const first = await longSpeech.next();
  if (first.done) throw Error('Breeze 没有返回 PCM。');
  const stoppedAt = performance.now();
  stop.abort();
  const oldClose = longSpeech.return().catch(() => {});
  const nextSpeech = breeze.speech('下一句。', AbortSignal.timeout(10_000));
  try {
    if ((await nextSpeech.next()).done) throw Error('Breeze 取消后没有返回新音频。');
    measurements.breezeReplacementFirstPcmMs = Math.round(performance.now() - stoppedAt);
  } finally {
    await Promise.allSettled([oldClose, nextSpeech.return()]);
  }
} finally {
  await model.close();
  await writeFile(new URL('services.json', output), JSON.stringify(measurements, null, 2));
  console.log(JSON.stringify(measurements, null, 2));
}
