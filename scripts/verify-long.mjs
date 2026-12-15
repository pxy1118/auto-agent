// Simulated microphone only. Real VAD/ASR, local model stub, no external task.
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { asrAssets } from '../dist/server/models.js';
import { Conversation } from '../dist/server/conversation.js';
import { conversationContext } from '../dist/server/dialogue-policy.js';
const seconds = Number(process.argv[2] ?? 120);
if (![30, 60, 120].includes(seconds)) throw Error('时长应为 30、60 或 120 秒');
const cycle = [
  'dialogue-walk',
  'dialogue-walk-note',
  'dialogue-dinner',
  'dialogue-pan',
  'dialogue-code',
  'dialogue-rain',
  'dialogue-indoor-plan',
  'dialogue-headphones',
  'dialogue-headphones-fixed',
];
const clips = Array.from({ length: Math.ceil(seconds / 30) }, () => cycle).flat();
const audio = Buffer.concat(clips.map(id => readFileSync('output/fixtures/' + id + '.wav').subarray(44)));
const activeMs = audio.byteLength / 32;
const pcm = Buffer.concat([audio, Buffer.alloc(32000 * 6)]);
const worker = new Worker(new URL('../dist/server/asr-worker.js', import.meta.url), {
  workerData: await asrAssets(process.cwd(), new AbortController().signal),
});
const log = { clips, activeMs, decisions: [], final: [], requests: [] };
try {
  const [msg] = await once(worker, 'message');
  if (msg.type !== 'ready') throw Error(JSON.stringify(msg));
  let last;
  const conv = new Conversation(
    1,
    'auto',
    {
      async *reply(request) {
        log.requests.push({ at: Math.round(conv.now()), text: request.user });
        yield { type: 'text', text: '好。' };
      },
    },
    {
      async *speech() {
        yield Buffer.alloc(12000);
      },
    },
    conversationContext,
    {
      publish: e => {
        if (e.type === 'audio.end')
          setImmediate(() =>
            conv.receipt({ ...e, type: 'playback', phase: 'finished', playedSamples: e.totalSamples }),
          );
      },
    },
    message => {
      if (message.type === 'finish') log.decisions.push({ message, observation: last });
      worker.postMessage(message);
    },
    () => {},
  );
  worker.on('message', e => {
    if (e.type === 'resumed') conv.resume(e.session, e.segment);
    if (e.type === 'final') log.final.push(e);
    if (e.type === 'final' || e.type === 'observation') {
      last = e;
      conv.observe(e);
    }
  });
  worker.postMessage({ type: 'reset', session: 1 });
  conv.start();
  for (let i = 0; i + 640 <= pcm.length; i += 640) {
    const due = i / 32 - conv.now();
    if (due > 0) await wait(due);
    const frame = pcm.subarray(i, i + 640);
    const bytes = frame.buffer.slice(frame.byteOffset, frame.byteOffset + 640);
    worker.postMessage({ type: 'frame', session: 1, receivedAt: conv.now(), pcm: bytes }, [bytes]);
  }
  await wait(500);
  conv.end();
  console.log(
    activeMs,
    log.decisions.map(e => [e.observation.elapsedMs, e.observation.silenceMs, e.message.minimumSilenceMs]),
    log.requests.map(r => r.at),
  );
  const dir = process.env.AUTO_AGENT_REPORT_DIR || 'output/verification';
  mkdirSync(dir, { recursive: true });
  const expected = clips.length / cycle.length;
  const speech = log.requests.map(r => r.text).join('');
  const matches = ['工具', '跑通', '蓝牙', '雨'].map(term => [term, speech.split(term).length - 1]);
  console.log(matches);
  writeFileSync(join(dir, 'long-' + seconds + '.json'), JSON.stringify({ ...log, matches }, null, 2));
  if (
    log.final.length !== 1 ||
    log.final[0].unreliable ||
    log.requests.length !== 1 ||
    log.requests[0].at < activeMs ||
    matches.some(([, count]) => count < expected) ||
    !/音量.{0,10}(零|0)/u.test(speech.slice(-35))
  )
    process.exitCode = 1;
} finally {
  await worker.terminate();
}
