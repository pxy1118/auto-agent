import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { asrAssets } from '../dist/server/models.js';
import { TurnController } from '../dist/server/turn-controller.js';

// Exercise the actual microphone worker and interruption policy without
// opening a device or sending a transcript to a conversation provider.
const worker = new Worker(new URL('../dist/server/asr-worker.js', import.meta.url), {
  workerData: await asrAssets(process.cwd(), new AbortController().signal),
});
let session = 0;
async function replay(id, audio, playing, expected) {
  const turn = new TurnController();
  const state = { active: playing, audible: playing, question: false, reference: '' };
  const actions = [];
  let first, final, error;
  const receive = o => {
    if (o.type === 'error') error = Error(o.message);
    if (o.session !== session) return;
    if (o.type === 'resumed') return turn.resume(o.segment);
    if (o.type !== 'observation' && o.type !== 'final') return;
    first ??= o.at;
    const decision = turn.observe(o, state);
    if (decision?.action) actions.push(decision.action);
    if (decision?.action === 'cancel') state.active = state.audible = false;
    if (decision?.finish) worker.postMessage({ type: 'finish', segment: o.segment, session,
      minimumSilenceMs: decision.finish, checkStop: playing });
    if (o.type === 'final') final = o;
  };
  worker.on('message', receive);
  worker.postMessage({ type: 'reset', session: ++session });
  const bytes = Buffer.concat([Buffer.alloc(16000), audio, Buffer.alloc(96000)]);
  const start = performance.now();
  for (let i = 0; i + 640 <= bytes.length && !final && !error; i += 640) {
    const due = start + i / 32 - performance.now();
    if (due > 0) await sleep(due);
    const pcm = bytes.buffer.slice(bytes.byteOffset + i, bytes.byteOffset + i + 640);
    worker.postMessage({ type: 'frame', session, receivedAt: i / 32, pcm }, [pcm]);
  }
  await sleep(100);
  worker.off('message', receive);
  if (error) throw error;
  console.log({ id, first, actions, text: final?.text, independentMs: final?.independentMs });
  if (!expected) return assert.equal(first, undefined);
  assert.match(final?.text ?? '', expected);
  if (playing) {
    assert.ok(actions.includes('hold'));
    assert.ok(actions.includes('cancel'));
  }
}

try {
  const [ready] = await once(worker, 'message');
  assert.equal(ready.type, 'ready', ready.message);
  let seed = 123;
  const noise = Buffer.alloc(64000);
  for (let i = 0; i < noise.length / 2; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    noise.writeInt16LE(Math.round((seed / 2 ** 32 - 0.5) * (i % 3800 < 100 ? 16000 : 1200)), i * 2);
  }
  await replay('noise + clicks', noise, true);
  for (const [id, playing, expected] of [
    ['stop', true, /停/], ['greet', false, /在吗/], ['interrupt', true, /换个问题/],
  ]) {
    const wav = await readFile(new URL('../output/fixtures/' + id + '.wav', import.meta.url));
    await replay(id, wav.subarray(44), playing, expected);
  }
} finally {
  await worker.terminate();
}
