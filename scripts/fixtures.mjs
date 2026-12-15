import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { dialogueClips, mathCases, mathId } from './cases.mjs';
import { resample24k, wave } from './wav.mjs';

const directory = new URL('../output/fixtures/', import.meta.url);
const filename = id => new URL(id + '.wav', directory);
const base = process.env.AUTO_AGENT_TTS_URL || 'http://127.0.0.1:7860';
const clips = {
  ...dialogueClips,
  ...Object.fromEntries(mathCases.map(([text], index) => [mathId(index), text])),
};
const selected = process.argv.includes('--quick')
  ? Object.keys(dialogueClips).concat(mathId(0))
  : Object.keys(clips);
await mkdir(directory, { recursive: true });

function trim(pcm) {
  // Leave a little room before consonants and keep the natural release.
  const block = 320;
  const active = [];
  for (let offset = 0; offset + block * 2 <= pcm.length; offset += block * 2) {
    let energy = 0;
    for (let sample = 0; sample < block; sample++) energy += pcm.readInt16LE(offset + sample * 2) ** 2;
    if (Math.sqrt(energy / block) > 220) active.push(offset);
  }
  if (!active.length) throw Error('合成样例为空');
  return pcm.subarray(Math.max(0, active[0] - block * 4), Math.min(pcm.length, active.at(-1) + block * 4));
}

for (const id of selected) {
  const target = filename(id);
  if (existsSync(target) && !process.argv.includes('--force')) continue;
  const form = new FormData();
  form.set('text', clips[id]);
  form.set('instruction', '一位说普通话的年轻男声，像真人日常聊天，吐字清晰。');
  form.set('cfg_scale', '1');
  form.set('seed', id === 'backchannel' ? '59' : '53');
  const signal = AbortSignal.timeout(35_000);
  const request = () => fetch(new URL('/v1/audio/speech', base), { method: 'POST', body: form, signal });
  let response = await request();
  for (let retry = 0; response.status === 409 && retry < 14; retry++) {
    await response.body?.cancel();
    await delay(150);
    response = await request();
  }
  if (!response.ok) throw Error('Breeze HTTP ' + response.status + '，生成 ' + id + ' 失败。');
  const pcm = trim(resample24k(Buffer.from(await response.arrayBuffer())));
  await writeFile(target, wave(pcm));
  console.log(id, (pcm.length / 32_000).toFixed(2) + 's', clips[id]);
}

const silence = ms => Buffer.alloc(ms * 32);
const input = async id => (await readFile(filename(id))).subarray(44);
if (existsSync(filename('math-01'))) {
  const browserWav = Buffer.concat([
    silence(750), await input('greet'), silence(5800), await input('math-01'),
    silence(8200), await input('quick'), silence(14000),
  ]);
  await writeFile(filename('browser'), wave(browserWav));
  const browserOverlap = Buffer.concat([
    silence(850), await input('explanation'), silence(1460),
    await input('backchannel'), silence(390), await input('interrupt'), silence(14000),
  ]);
  await writeFile(filename('browser-overlap'), wave(browserOverlap));
  await writeFile(filename('pause'), wave(Buffer.concat([await input('pauseStart'), silence(660), await input('pauseEnd')])));
}
await writeFile(new URL('index.json', directory), JSON.stringify({ clips, math: mathCases }, null, 2));
