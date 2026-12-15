// Keep an ASR mismatch, late completion and wrong answer separate. Never drop
// a turn that actually started playing merely because a later check failed.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [root, ...names] = process.argv.slice(2);
if (!root) throw Error('node scripts/score-live.mjs REPORT_ROOT run1 run2 run3');
if (!names.length) names.push('.');
const cases = [],
  turns = [],
  cuts = [];
const expected = {
  pause: [/公园.*雨.*建议/u],
  backchannel: [/猫.*故事/u],
  interruption: [/猫.*故事/u, /中文/u],
  correction: [/八折|8折/u, /第二件.*(?:八十|80)/u],
  double: [/猫.*故事/u, /中文/u, /绿茶/u],
  smalltalk: [/做一个.*agent/iu],
};
const meanings = {
  pause: /伞|雨|室内|天气|改天|淋|换.*地方/u,
  backchannel: /猫|喵/u,
  interruption: /中文|普通话|会|可以|能/u,
  correction: /(?:130|一百三十|壹佰叁拾)(?:\s*元|块)/u,
  double: /绿茶|茶叶|杀青|未发酵|不发酵|网络用语|清纯|无辜/u,
  smalltalk: /agent|智能体|项目|在做|想让|做到|用途|开发|助手|功能/iu,
};
const byType = (ev, type) => ev.filter(e => e.type === type);
function metrics(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  const n = v.length;
  return n
    ? {
        n,
        median: (v[Math.floor((n - 1) / 2)] + v[Math.floor(n / 2)]) / 2,
        p90: v[Math.ceil(0.9 * n) - 1],
        max: v.at(-1),
      }
    : { n };
}
for (const run of names)
  for (const path of ['clean', 'echo']) {
    const file = join(root, run, 'smoke-' + path + '-replay.json');
    if (!existsSync(file)) continue;
    for (const row of JSON.parse(readFileSync(file, 'utf8')).measurements) {
      const { name, events: ev } = row;
      const key = { run, path, name };
      const confirmed = byType(ev, 'turn.confirmed');
      const checks = expected[name];
      const stops = byType(ev, 'turn.stop');
      const previews = byType(ev, 'preview.state');
      const count = state => previews.filter(e => e.state === state).length;
      const heard = ev
        .filter(e => e.type === 'playback' && e.phase === 'finished' && e.turnId === checks.length)
        .map(
          p =>
            ev.find(
              s => s.type === 'sentence.ready' && s.generation === p.generation && s.sentenceId === p.sentenceId,
            )?.text,
        )
        .join('');
      const missing = checks.filter(rx => !confirmed.some(t => rx.test(t.text))).length;
      const wrongCut = stops.some(s => s.reason !== 'interruption' || s.turnId >= checks.length);
      const late = stops.some(s =>
        ev.some(
          p =>
            p.generation === s.generation &&
            p.at > s.at &&
            ((p.type === 'playback' && p.phase === 'started') ||
              p.type === 'audio.first' ||
              p.type === 'avatar.motion'),
        ),
      );
      const final = ev.find(e => e.type === 'turn.done' && e.turnId === checks.length);
      const ack = ev.some(e => e.type === 'user.ignored' && ['backchannel', 'uncertain'].includes(e.reason));
      const consumedStop =
        name !== 'double' ||
        ev.some(e => e.type === 'user.partial' && e.text === '' && e.at >= stops[1]?.at && e.at <= confirmed[2]?.at);
      const seconds = final ? final.at / 1000 : undefined;
      const assertions = {
        recognition:
          checks.every((rx, i) => rx.test(confirmed[i]?.text ?? '')) &&
          !ev.some(e => e.type === 'user.partial' && e.text.length > 250),
        turn:
          confirmed.length === checks.length &&
          !wrongCut &&
          consumedStop &&
          stops.length === checks.length - 1 &&
          (name !== 'backchannel' || ack),
        semantics: meanings[name].test(heard) && !(name === 'correction' && /162|一百六十二/u.test(heard)),
        playback:
          !late &&
          !!heard &&
          !!final &&
          (!ev.some(e => e.type === 'speech.hold') ||
            name !== 'backchannel' ||
            ev.some(e => e.type === 'speech.resume')),
        duration: seconds !== undefined && seconds <= (name === 'backchannel' ? 100 : 75),
      };
      cases.push({
        ...key,
        assertions,
        passed: Object.values(assertions).every(Boolean),
        original: row.passed,
        expected: checks.length,
        unmatched: missing,
        missing: Math.max(0, checks.length - confirmed.length),
        extra: Math.max(0, confirmed.length - checks.length),
        wrongCut,
        seconds,
        late,
        heard,
        stopCueMs: row.stopCueMs,
        fixtureOnsetToStopMs: row.fixtureOnsetToStopMs,
        preview: {
          started: count('started'),
          reused: count('reused'),
          failed: count('failed'),
          discarded: count('discarded'),
        },
      });
      for (const t of confirmed) {
        const events = ev.filter(e => e.generation === t.generation);
        const play = events.find(e => e.type === 'playback' && e.phase === 'started');
        if (!play) continue;
        const sentence = events.find(e => e.type === 'sentence.ready');
        const audio = events.find(e => e.type === 'audio.first');
        const analysis = events.some(e => e.type === 'model.first' && e.role === 'analysis');
        const model = events.find(e => e.type === 'model.first' && e.role === 'speech');
        const preview = previews.find(e => e.state === 'reused' && e.at >= t.at && e.at <= play.at);
        const prep =
          preview &&
          previews.find(
            e => e.state === 'started' && e.utteranceId === preview.utteranceId && e.revision === preview.revision,
          );
        turns.push({
          ...key,
          turn: t.turnId,
          user: t.text,
          analysis,
          preview: !!prep,
          onset: play.at - t.endOfSpeechAt,
          endpoint: t.at - t.endOfSpeechAt,
          line: sentence?.at - t.at,
          synthesis: audio?.at - sentence?.at,
          playback: play.at - audio?.at,
          model: !analysis && model ? model.at - (prep?.at ?? t.at) : undefined,
          decode: ev.findLast(e => e.type === 'recognition.final' && e.at <= t.at)?.decodeMs,
        });
        const stop = stops.find(e => e.generation === t.generation && e.reason === 'interruption');
        if (!stop) continue;
        const stopped = events.find(e => e.type === 'playback' && e.phase === 'stopped' && e.playedSamples > 0);
        if (!stopped) continue;
        const pause = events.findLast(
          e =>
            e.type === 'playback' &&
            ['held', 'resumed'].includes(e.phase) &&
            e.playedSamples > 0 &&
            e.at >= stop.onsetAt,
        );
        const effective = pause?.phase === 'held' ? pause : stopped;
        cuts.push({ ...key, turn: t.turnId, stop: effective.at - stop.onsetAt, cancel: stopped.at - stop.onsetAt });
      }
    }
  }
function summarize(cases, turns, cuts) {
  const of = (s, key) => metrics(s.map(t => t[key]));
  const total = field => cases.reduce((a, b) => a + b[field], 0);
  const result = {
    n: cases.length,
    passes: cases.filter(c => c.passed).length,
    original: cases.filter(c => c.original).length,
    assertions: Object.fromEntries(
      Object.keys(cases[0]?.assertions ?? {}).map(k => [k, cases.filter(c => c.assertions[k]).length]),
    ),
    expected: total('expected'),
    unmatched: total('unmatched'),
    missing: total('missing'),
    extra: total('extra'),
    wrongCuts: total('wrongCut'),
    late: total('late'),
    preview: Object.fromEntries(
      ['started', 'reused', 'discarded', 'failed'].map(k => [k, cases.reduce((a, c) => a + c.preview[k], 0)]),
    ),
    ordinary: of(
      turns.filter(t => !t.analysis),
      'onset',
    ),
    all: of(turns, 'onset'),
    stop: of(cuts, 'stop'),
    cancel: of(cuts, 'cancel'),
    fixture: of(cases, 'fixtureOnsetToStopMs'),
    stopCue: of(cases, 'stopCueMs'),
  };
  for (const field of ['endpoint', 'line', 'synthesis', 'playback', 'model', 'decode'])
    result[field] = of(turns, field);
  return result;
}
const summary = summarize(cases, turns, cuts);
const split = Object.fromEntries(
  [...names, 'clean', 'echo'].map(k => [
    k,
    summarize(...[cases, turns, cuts].map(s => s.filter(t => t.path === k || t.run === k))),
  ]),
);
writeFileSync(join(root, 'score.json'), JSON.stringify({ summary, split, cases, turns, cuts }, null, 2));
console.log(summary);
if (summary.passes !== names.length * 12) process.exitCode = 1;
