import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const directory = new URL('../output/playwright/live2d-acting/', import.meta.url);
const scenarios = ['natural', 'director', 'tools'];

// Generates a Playwright CLI run-code file with the same PCM on every replay.
async function replay(page, takes, clips) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', entry => {
    if (entry.type() === 'warning' && /^\[Live2D/u.test(entry.text())) errors.push(entry.text());
  });
  await page.addInitScript(() => {
    if (window.actingReplay) return;
    const trace = window.actingReplay = { events: [], frames: [], input: [], pending: [], sent: {} };
    const Socket = window.WebSocket;
    window.WebSocket = class extends Socket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (typeof data === 'string') trace.events.push({ ...JSON.parse(data), browserAt: performance.now() });
        });
      }

      send(data) {
        if (data instanceof ArrayBuffer && data.byteLength >= 640) {
          // Change only the microphone bytes. The right channel remains actual browser output.
          const mic = new Uint8Array(data, 0, 640);
          mic.fill(0);
          const next = trace.pending[0];
          if (next) {
            if (!next.offset) trace.input.push({ name: next.name, at: performance.now() });
            const samples = next.pcm.subarray(next.offset, next.offset + 640);
            mic.set(samples);
            next.offset += samples.length;
            if (next.offset === next.pcm.length) trace.pending.shift();
          }
        } else if (typeof data === 'string') {
          const { type } = JSON.parse(data);
          trace.sent[type] = (trace.sent[type] || 0) + 1;
        }
        return super.send(data);
      }
    };
  });

  const results = [];
  for (const scenario of takes) {
    await page.reload();
    await page.waitForFunction(() => document.getElementById('visual').dataset.avatar === 'ready', null, { timeout: 30_000 });
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByLabel('回复模式').selectOption('auto');
    await page.getByText('延迟与运行状态', { exact: true }).click();
    await page.getByLabel('保留本次双声道测试录音').check();
    await page.getByRole('button', { name: '关闭设置', exact: true }).click();
    await page.evaluate(async () => {
      const { avatarSnapshot } = await import('/live2d/renderer.js');
      const canvas = document.getElementById('avatar-canvas');
      const trace = window.actingReplay;
      let last = -Infinity;
      const draw = at => {
        if (at - last >= 31) {
          const snapshot = avatarSnapshot(canvas);
          if (snapshot) trace.frames.push({ at, ...snapshot });
          last = at;
        }
        if (!trace.finished) requestAnimationFrame(draw);
      };
      requestAnimationFrame(draw);
    });

    await page.getByRole('button', { name: '开始对话' }).click();
    await page.waitForFunction(() => window.actingReplay.events.some(event => event.type === 'session.voice' && event.enabled));
    const enqueue = name => page.evaluate(({ name, wav }) => {
      const pcm = Uint8Array.from(atob(wav), value => value.charCodeAt(0));
      window.actingReplay.pending.push({ name, pcm, offset: 0 });
    }, { name, wav: clips[name] });

    const waitEvent = (type, turnId) => page.waitForFunction(({ type, turnId }) =>
      window.actingReplay.events.some(event => event.type === type && event.turnId === turnId), { type, turnId }, { timeout: 85_000 });

    const save = async (button, name) => {
      const download = page.waitForEvent('download');
      await page.getByRole('button', { name: button, exact: true }).click();
      await (await download).saveAs(`output/playwright/live2d-acting/${scenario}.${name}`);
    };

    let failure;
    try {
      if (scenario === 'natural') {
        for (const [index, name] of ['acting-happy', 'acting-sad', 'acting-explain'].entries()) {
          await enqueue(name);
          await waitEvent('turn.done', index + 1);
        }
      }
      if (scenario === 'director') {
        await enqueue('acting-blush');
        await page.waitForFunction(() => window.actingReplay.frames.some(frame => frame.frame?.turnId === 1 &&
          frame.frame.phase === 'playing' && frame.pose.key7 > .40), null, { timeout: 18_000 });
        await page.screenshot({ path: 'output/playwright/live2d-acting/blush.png' });
        await enqueue('backchannel');
        await page.waitForFunction(() => window.actingReplay.events.some(event => event.type === 'user.ignored' &&
          event.reason === 'backchannel'), null, { timeout: 5_000 });
        await page.waitForFunction(() => {
          const last = window.actingReplay.frames.at(-1);
          return last?.frame?.turnId === 1 && last.frame.phase === 'playing';
        }, null, { timeout: 8_000 });
        await enqueue('dialogue-tea-switch');
        await waitEvent('turn.stop', 1);
        await waitEvent('turn.done', 2);
        await enqueue('acting-nod');
        await waitEvent('turn.done', 3);
      }
      if (scenario === 'tools') {
        await enqueue('acting-tradeoffs');
        await waitEvent('turn.done', 1);
        await enqueue('math-01');
        await waitEvent('turn.done', 2);
      }
    } catch (error) {
      failure = error.message.split('\n')[0];
    }
    const trace = await page.evaluate(() => {
      const data = window.actingReplay;
      data.finished = true;
      return { frames: data.frames, events: data.events, input: data.input, sent: data.sent,
        messages: [...document.querySelectorAll('#history .message')].map(row => row.textContent) };
    });
    await page.getByRole('button', { name: '结束对话' }).click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await save('下载录音', 'wav');
    const download = page.waitForEvent('download');
    await page.evaluate(report => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(report)], { type: 'application/json' }));
      link.download = 'acting-trace.json';
      link.click();
    }, { ...trace, failure, errors });
    await (await download).saveAs(`output/playwright/live2d-acting/${scenario}.json`);
    results.push({ scenario, failure, errors: [...errors], input: trace.input.map(clip => clip.name),
      turns: trace.events.filter(event => event.type === 'turn.confirmed').map(event => event.text), sent: trace.sent,
      counts: Object.fromEntries(['avatar.track', 'avatar.plan', 'avatar.motion', 'avatar.direct', 'thought.tools', 'turn.stop']
        .map(type => [type, trace.events.filter(event => event.type === type).length])),
      emotions: [...new Set(trace.frames.filter(render => render.frame?.phase === 'playing').map(render => render.emotion))],
      peakBlush: Math.max(0, ...trace.frames.map(render => render.pose.key7 || 0)) });
  }
  return results;
}

async function check(scenario) {
  const { failure, errors, events, frames } = JSON.parse(await readFile(new URL(scenario + '.json', directory), 'utf8'));
  assert.equal(failure, undefined, failure);
  assert.deepEqual(errors, []);
  assert.deepEqual(events.filter(event => event.type === 'error'), []);
  const turn = (id, type) => events.filter(event => event.turnId === id && event.type === type);
  const playing = id => frames.filter(row => row.frame?.turnId === id && row.frame.phase === 'playing');
  const summary = { scenario, confirmed: events.filter(event => event.type === 'turn.confirmed').map(event => event.text) };

  if (scenario === 'natural') {
    assert.equal(summary.confirmed.length, 3);
    assert.ok(!events.some(event => event.type === 'turn.stop' || event.type === 'avatar.direct'));
    assert.ok(!events.some(event => event.type === 'thought.tools' && event.tools.includes('calculate')));
    assert.ok(!events.some(event => event.type === 'sentence.ready' && /列式|先把题目条件/u.test(event.text)));
    summary.performances = [1, 2, 3].map(id => {
      assert.equal(turn(id, 'turn.done').length, 1);
      const rendered = playing(id);
      const emotion = [...new Set(rendered.map(row => row.emotion))];
      const actions = [...new Set(rendered.map(row => row.action?.name ?? row.body?.name).filter(Boolean))];
      const motions = turn(id, 'avatar.motion').length;
      assert.ok(turn(id, 'avatar.track').length > 0 && turn(id, 'avatar.plan').length > 0 && motions > 0);
      assert.ok(rendered.some(row => row.committedMs > 0 && row.pose.ParamMouthOpenY > .15));
      return { emotion, actions, motions };
    });
    assert.ok(new Set(summary.performances.flatMap(row => row.emotion).filter(e => e !== 'neutral')).size >= 2);
    assert.ok(summary.performances.some(row => row.actions.length));
  }
  if (scenario === 'director') {
    assert.equal(summary.confirmed.length, 3);
    assert.ok(turn(1, 'thought.tools').some(event => event.tools.includes('live2d_direct')));
    assert.ok(turn(1, 'avatar.direct').some(event => event.direction.expression === '脸红'));
    assert.ok(turn(3, 'thought.tools').some(event => event.tools.includes('live2d_direct')));
    assert.ok(playing(3).some(row => row.body?.name === 'nod' && row.body.source === 'director'));
    assert.ok(events.some(event => event.type === 'user.ignored' && event.reason === 'backchannel'));
    const [stop] = turn(1, 'turn.stop');
    assert.equal(stop?.reason, 'interruption');
    const stopped = turn(1, 'playback').find(event => event.phase === 'stopped' && event.playedSamples > 0);
    assert.ok(stopped);
    assert.ok(turn(2, 'turn.done').length && /绿茶|水/u.test(summary.confirmed[1]));
    assert.ok(playing(1).every(row => row.at <= stopped.browserAt + 50));
    assert.ok(turn(1, 'avatar.motion').every(event => event.browserAt < stop.browserAt));
    const peak = Math.max(0, ...playing(1).map(row => row.pose.key7));
    assert.ok(peak > .4 && playing(1).at(-1).pose.key7 > .3);
    const released = frames.find(row => row.at >= stopped.browserAt && !row.directives.length && row.pose.key7 < .05);
    assert.ok(released && released.at - stopped.browserAt < 350);
    const bodyRelease = frames.find(row => row.at >= stop.browserAt && row.body?.phase === 'release');
    summary.interruption = { onsetToStopMs: stopped.at - stop.onsetAt, confirmationToStopMs: stopped.at - stop.at,
      peakBlush: peak, faceClearAfterConfirmationMs: Math.round(released.at - stop.browserAt),
      bodyReleaseAfterConfirmationMs: bodyRelease && Math.round(bodyRelease.at - stop.browserAt) };
    assert.ok(summary.interruption.onsetToStopMs <= 700 && summary.interruption.confirmationToStopMs <= 150);
  }
  if (scenario === 'tools') {
    assert.equal(summary.confirmed.length, 2);
    assert.match(summary.confirmed[0], /打断/u);
    assert.match(summary.confirmed[0], /回声/u);
    assert.ok(turn(1, 'thought.tools').some(event => event.tools.includes('think')));
    const [analysis] = turn(1, 'analysis.ready');
    assert.ok(analysis?.sourced, '后台核对未成功完成');
    const speech = turn(1, 'playback').find(event => event.phase === 'started');
    assert.ok(speech && speech.at < analysis.at, '第一句实播必须先于后台核对完成');
    const confirmedReply = turn(1, 'sentence.ready').filter(event => event.at >= analysis.at).map(event => event.text).join('');
    assert.match(confirmedReply, /打断|插话/u);
    assert.match(confirmedReply, /回声/u);
    const [calculation] = turn(2, 'analysis.ready');
    const answer = turn(2, 'sentence.ready').find(event => /一百六十二|百六十二|162/u.test(event.text));
    assert.ok(turn(2, 'thought.tools').some(event => event.tools.includes('calculate')));
    assert.equal(calculation?.calculation?.value, 162);
    assert.ok(answer && answer.at >= calculation.at && turn(2, 'playback').some(event =>
      event.phase === 'finished' && event.sentenceId === answer.sentenceId));
    summary.tools = { speechBeforeOptionsMs: analysis.at - speech.at, calculation: calculation.calculation.value };
  }
  return summary;
}

const [command, ...selection] = process.argv.slice(2);
if (command === '--check') {
  const reports = await Promise.all((selection.length ? selection : scenarios).map(check));
  await writeFile(new URL('metrics.json', directory), JSON.stringify(reports, null, 2));
  console.log(JSON.stringify(reports, null, 2));
} else {
  const clips = ['acting-happy', 'acting-sad', 'acting-explain', 'acting-blush', 'acting-nod', 'acting-tradeoffs',
    'backchannel', 'dialogue-tea-switch', 'math-01'];
  const takes = command ? [command, ...selection] : scenarios;
  assert.ok(takes.every(name => scenarios.includes(name)), '回放场景为 natural、director 或 tools');
  const audio = Object.fromEntries(await Promise.all(clips.map(async id => [id,
    (await readFile(new URL(`../output/fixtures/${id}.wav`, import.meta.url))).subarray(44).toString('base64')])));
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(new URL('replay.js', directory),
      `async page => (${replay.toString()})(page, ${JSON.stringify(takes)}, ${JSON.stringify(audio)})`),
    writeFile(new URL('browser.json', directory), JSON.stringify({ browser: { browserName: 'chromium',
      contextOptions: { permissions: ['microphone'], viewport: { width: 1160, height: 820 } },
      launchOptions: { channel: 'chrome', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
    } }, null, 2)),
  ]);
}
