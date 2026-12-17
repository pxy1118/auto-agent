// All artifacts are local. The randomization key is kept outside the listening folder.
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';

const [
  baseline = 'output/harness-baseline',
  candidate = 'output/harness-final',
  feedback = 'output/harness-feedback-final',
  dest = 'output/harness-report',
  ...ratings
] = process.argv.slice(2);
const listening = join(dest, 'blind');
mkdirSync(listening, { recursive: true });
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(join(dest, file), JSON.stringify(data, null, 2));
const quantile = (values, p) => {
  const samples = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (samples.length && p === 0.5 && samples.length % 2 === 0)
    return (samples[samples.length / 2 - 1] + samples[samples.length / 2]) / 2;
  return samples[Math.ceil(samples.length * p) - 1] ?? null;
};
const stats = (values) => ({
  count: values.filter(Number.isFinite).length,
  median: quantile(values, 0.5),
  p90: quantile(values, 0.9),
});
const name = 'harness-clean-replay';
const voice = [baseline, candidate].map((dir) => read(join(dir, name + '.json')).measurements);
const completed = (m) => m?.passed && Number.isFinite(m.firstMs);
const paired = voice[0]
  .map((a) => [a, voice[1].find((b) => b.name === a.name)])
  .filter((pair) => pair.every(completed));
const timing = [0, 1].map((i) => stats(paired.map((p) => p[i].firstMs)));
const change = { median: timing[1].median - timing[0].median, p90: timing[1].p90 - timing[0].p90 };
const inventory = voice.map((ms) => ({
  runs: ms.length,
  complete: ms.filter(completed).length,
  incomplete: ms
    .filter((m) => !completed(m))
    .map((m) => ({ name: m.name, reason: m.message?.split('\n')[0].slice(0, 60) ?? 'no audio' })),
  interruptions: ms.filter((m) => m.events.some((e) => e.type === 'turn.stop' && e.reason === 'interruption'))
    .length,
  totalMs: stats(
    ms
      .filter(completed)
      .map(
        (m) =>
          m.events.find((e) => e.type === 'turn.done').at -
          m.events.find((e) => e.type === 'turn.confirmed').endOfSpeechAt,
      ),
  ),
  toolEvents: ms.flatMap((m) => m.events).filter((e) => e.type === 'dsh.tool').length,
}));
const keys = join(dest, 'answer-key.json');
const orders = existsSync(keys) ? read(keys) : {};
const matches = [];
for (const [a, b] of paired) {
  if (Math.abs(a.firstMs - b.firstMs) > 400) continue;
  const order = (orders[a.name] ??= {
    id: 'pair-' + String(Object.keys(orders).length + 1).padStart(2, '0'),
    candidate: randomInt(2) ? 'A' : 'B',
  });
  for (const label of ['A', 'B']) {
    copyFileSync(
      join(order.candidate === label ? candidate : baseline, name + '-' + a.name + '.wav'),
      join(listening, order.id + '-' + label + '.wav'),
    );
  }
  matches.push(order.id);
}
write('answer-key.json', orders);
const summary = {
  voice: {
    baseline: inventory[0],
    candidate: inventory[1],
    paired: paired.length,
    baselineFirstMs: timing[0],
    candidateFirstMs: timing[1],
    change,
    latencyTarget: paired.length > 0 && change.median <= 200 && change.p90 <= 400,
    within400ms: matches.length,
  },
  feedback: [],
};
if (existsSync(join(feedback, 'report.json')))
  for (const item of read(join(feedback, 'report.json'))) {
    const data = readdirSync(feedback)
      .filter((n) => n.endsWith('-' + item.version + '.json'))
      .map((n) => read(join(feedback, n)));
    const groups = Object.values(Object.groupBy(data, (x) => x.id.split('-')[0] + '-' + x.id.split('-')[2]));
    const subset = (fn) => {
      const a = data.filter(fn);
      return { correct: a.filter((e) => e.pass).length, total: a.length };
    };
    summary.feedback.push({
      ...item,
      byAction: Object.fromEntries(
        [...new Set(data.map((r) => r.expected))].map((k) => [k, subset((r) => r.expected === k)]),
      ),
      consistentCorrect: groups.filter((g) => g.length === 2 && g.every((r) => r.pass)).length,
      paraphrasePairs: groups.length,
      contextPairs: subset((r) => ['14', '15'].includes(r.id.split('-')[0])),
      goalRevision: subset((r) => r.expected === 'steer'),
      controlMs: stats(data.filter((r) => r.pass && r.expected !== 'keep').map((r) => r.changedAt)),
      finishMs: stats(data.map((r) => r.ms)),
    });
  }
if (ratings.length) {
  // Only count a pair after the listener has explicitly rated it. An untouched
  // form with unchecked boxes is not evidence of zero interruptions.
  const votes = ratings.map(read);
  const results = { baseline: [], candidate: [] };
  for (const form of votes) {
    for (const { id, candidate } of Object.values(orders)) {
      if (!matches.includes(id) || !['A', 'B', '接近', '均不合适'].includes(form[id])) continue;
      for (const side of ['A', 'B']) {
        const prefix = id + '-' + side + '-';
        const info = form[prefix + 'info'];
        results[side === candidate ? 'candidate' : 'baseline'].push({
          preferred: form[id] === side,
          firstUsefulSeconds: info && Number(info) >= 0 ? Number(info) : null,
          issues: Object.keys(form)
            .filter((k) => k.startsWith(prefix) && form[k] === 'on')
            .map((k) => k.slice(prefix.length)),
        });
      }
    }
  }
  const scores = (rows) => ({
    rated: rows.length,
    preferred: rows.filter((r) => r.preferred).length,
    firstUsefulSecondsFromClipStart: stats(rows.map((r) => r.firstUsefulSeconds)),
    counts: Object.fromEntries(
      ['多余提问', '空泛开场', '错误打断', '未回答', '听起来不自然'].map((key) => [
        key,
        rows.filter((r) => r.issues.includes(key)).length,
      ]),
    ),
  });
  write('listening.json', {
    listeners: votes.length,
    baseline: scores(results.baseline),
    candidate: scores(results.candidate),
  });
}
write('summary.json', summary);
writeFileSync(
  join(listening, 'index.html'),
  `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>大肥鱼 · 对话盲听</title>
<style>body{max-width:820px;margin:32px auto;padding:0 16px;color:#182536;font:16px/1.65 system-ui;background:#f5f7fa}article{border:1px solid #dde3e9;border-radius:14px;padding:18px;margin:16px 0;background:white}label{display:inline-flex;gap:8px;margin:6px;align-items:center}input[type=number]{width:74px}audio{max-width:100%;width:335px}button{font:inherit;border-radius:10px;padding:8px 16px;border:0;color:white;background:#1d5489}h2{margin:0;font-size:18px}p{color:#4a6077}</style>
<h1>大肥鱼 · 对话盲听</h1><p>同一段输入，两次回答。只纳入首音相差不超过 400 毫秒且双方均完整播完的配对。每组独立随机排列。请用耳机听完两段，标注第一个对用户有用的内容出现的秒数（从录音开头计），并勾选你确实听到的问题。未评分保留为空。</p>
<form id="ratings"></form><button id="save">导出评分</button>
<script>
let ids=${JSON.stringify(matches)};
const form=document.querySelector('form');
for(const id of ids){
 const section=document.createElement('article');
 section.innerHTML='<h2>'+id+'</h2>';
 for(const side of ['A','B']){
   const key=id+'-'+side;
   section.innerHTML+='<div><label>'+side+'<audio controls preload="none" src="'+key+'.wav"></audio></label><label>首个有效信息 <input type="number" min="0" step=".1" name="'+key+'-info"> 秒</label></div>';
   for(const field of ['多余提问','空泛开场','错误打断','未回答','听起来不自然'])section.innerHTML+='<label><input type="checkbox" name="'+key+'-'+field+'">'+field+'</label>';
 }
 section.innerHTML+='<div><label>交流更自然的一段 <select name="'+id+'"><option></option><option>A</option><option>B</option><option>接近</option><option>均不合适</option></select></label></div>';
 form.append(section);
}
document.getElementById('save').onclick=()=>{
 const link=document.createElement('a');link.download='ratings.json';link.href=URL.createObjectURL(new Blob([JSON.stringify(Object.fromEntries(new FormData(form)),null,2)],{type:'application/json'}));link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
};
</script></html>`,
);
console.log(JSON.stringify(summary, null, 2));
