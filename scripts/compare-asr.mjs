import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createNanoRecognizer, nanoDirectory } from '../dist/server/nano.js';
import { dialogueClips, mathCases, mathId } from './cases.mjs';

const { readWave } = createRequire(import.meta.url)('sherpa-onnx-node');
const root = fileURLToPath(new URL('../', import.meta.url));
const threadsArg = process.argv.indexOf('--threads');
const threads = threadsArg >= 0 ? Number(process.argv[threadsArg + 1]) : 4;
if (!Number.isInteger(threads) || threads < 1 || threads > 16) throw Error('线程数应为 1 至 16。');
const model = process.env.AUTO_AGENT_NANO_MODEL || join(root, 'models', nanoDirectory);
const opened = performance.now();
const nano = createNanoRecognizer(model, threads);
const coldLoadMs = Math.round(performance.now() - opened);
const clips = {
  ...dialogueClips, ...Object.fromEntries(mathCases.map(([text], index) => [mathId(index), text])),
};
const chosen = process.argv.includes('--quick')
  ? ['greet', 'backchannel', 'interrupt', 'correction', 'quick', 'comparison', 'math-01', 'math-09', 'math-13', 'math-15']
  : Object.keys(clips);
const samples = id => readWave(join(root, 'output', 'fixtures', id + '.wav')).samples;
const measure = (decode, input) => {
  const start = performance.now();
  const text = decode(input);
  return { text, decodeMs: Math.round(performance.now() - start) };
};
const warm = measure(nano, samples('greet'));
const records = [];
for (const id of chosen) {
  const input = samples(id);
  const row = { id, reference: clips[id], audioMs: Math.round(input.length / 16),
    nano: measure(nano, input) };
  records.push(row);
  console.log(JSON.stringify(row));
}
const prefixes = ['interrupt', 'stop', 'backchannel', 'correction'].flatMap(id => {
  const input = samples(id);
  return [260, 400, 520, 640, 780].map(audioMs => ({ id, audioMs, ...measure(nano, input.subarray(0, audioMs * 16)) }));
});
const output = process.env.AUTO_AGENT_REPORT_DIR ? resolve(process.env.AUTO_AGENT_REPORT_DIR)
  : join(root, 'output', 'verification', 'funasr');
await mkdir(output, { recursive: true });
await writeFile(join(output, 'model-' + threads + 't.json'),
  JSON.stringify({ threads, coldLoadMs, warm, records, prefixes }, null, 2));
