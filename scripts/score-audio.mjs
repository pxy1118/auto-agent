import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { createNanoRecognizer, nanoDirectory } from '../dist/server/nano.js';
import { lastNumber } from './spoken-number.mjs';

const models = fileURLToPath(new URL('../models/', import.meta.url));
const recognize = createNanoRecognizer(process.env.AUTO_AGENT_NANO_MODEL || join(models, nanoDirectory));

const output = process.env.AUTO_AGENT_REPORT_DIR ? resolve(process.env.AUTO_AGENT_REPORT_DIR) : fileURLToPath(new URL('../output/verification/', import.meta.url));
const report = JSON.parse(await readFile(join(output, 'math-clean-replay.json'), 'utf8'));
const records = [];
for (const { name, mode, correct, expected, events } of report.measurements) {
  if (expected === undefined) continue;
  const bytes = await readFile(join(output, 'math-clean-replay-' + name + '.wav'));
  let firstAudible, lastAudible;
  for (let start = 46; start + 1278 < bytes.length; start += 1280) {
    let energy = 0;
    for (let offset = 0; offset < 1280; offset += 4) energy += bytes.readInt16LE(start + offset) ** 2;
    if (Math.sqrt(energy / 320) > 180) {
      firstAudible ??= start;
      lastAudible = start;
    }
  }
  const audibleAt = firstAudible === undefined ? undefined : Math.round((firstAudible - 46) / 64);
  const begin = Math.max(46, (firstAudible ?? 46) - 8 * 1280);
  const end = Math.min(bytes.length + 2, (lastAudible ?? begin) + 9 * 1280);
  const count = Math.floor((end - begin) / 4);
  const heard = audibleAt === undefined ? '' : recognize(Float32Array.from({ length: count },
    (_, index) => bytes.readInt16LE(begin + index * 4) / 32768));
  const recognized = lastNumber(heard);
  const final = events.find(event => event.type === 'turn.confirmed');
  const analysis = events.find(event => event.type === 'analysis.ready');
  records.push({ name, mode, expected, correctInPlayedText: correct, heard, recognized,
    correctInAudioRecognition: recognized === expected,
    firstAudibleMs: audibleAt !== undefined && final ? audibleAt - final.endOfSpeechAt : null,
    audibleBeforeAnalysis: audibleAt !== undefined && !!analysis && audibleAt < analysis.at });
  console.log(name + ' ' + recognized + ' / ' + expected + '  ' + heard);
}
await writeFile(join(output, 'math-audio-recognition.json'), JSON.stringify(records, null, 2));
