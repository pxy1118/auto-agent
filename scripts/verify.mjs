import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { mathCases, mathId } from './cases.mjs';
import { resample24k, wave } from './wav.mjs';
import { lastNumber } from './spoken-number.mjs';

const args = process.argv.slice(2);
const argument = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const suite = argument('--suite', 'smoke');
const path = argument('--path', 'clean-replay');
if (!['clean-replay', 'echo-replay'].includes(path)) throw Error('未知回放条件');
const base = 'http://127.0.0.1:' + (process.env.AUTO_AGENT_PORT || 8788);
const destination = process.env.AUTO_AGENT_REPORT_DIR ? resolve(process.env.AUTO_AGENT_REPORT_DIR) : new URL('../output/verification/', import.meta.url);
const artifact = name => typeof destination === 'string' ? join(destination, name) : new URL(name, destination);
const fixture = id => readFile(new URL('../output/fixtures/' + id + '.wav', import.meta.url)).then(data => data.subarray(44));
const samplesPerFrame = 320;

// Independent test servers can share one real Breeze instance. Hold a local
// TCP lock only while exercising a turn, so timing runs never fight for it.
async function speechSlot(action) {
  if (!args.includes('--coordinate')) return action();
  let lock;
  const deadline = performance.now() + 480_000;
  for (;;) {
    lock = createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        lock.once('error', reject);
        lock.listen(8799, '127.0.0.1', resolve);
      });
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || performance.now() >= deadline) throw error;
      await delay(110 + Math.random() * 35);
    }
  }
  try {
    return await action();
  } finally {
    await new Promise(resolve => lock.close(resolve));
    if (suite !== 'soak') await delay(225);
  }
}

class Replay {
  events = [];
  lines = new Map();
  stopReceivedAt = new Map();
  holdReceivedAt = new Map();
  reference = [];
  acoustic = [];
  frames = [];
  index = 0;
  held = false;
  gain = 1;
  cursor = 0;
  source = undefined;
  active = false;

  constructor(mode) {
    this.mode = mode;
    this.socket = new WebSocket(base.replace('http', 'ws') + '/realtime', { origin: base });
    this.socket.on('message', (data, binary) => binary ? this.audio(data) : this.event(JSON.parse(data.toString())));
    this.socket.on('error', error => { this.failure = error; });
    this.socket.on('close', () => {
      this.active = false;
      clearInterval(this.timer);
    });
  }

  async open() {
    if (this.socket.readyState === WebSocket.CONNECTING) await new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
    });
    this.send({ type: 'start', mode: this.mode });
    await this.next(event => event.type === 'session.ready', 3000);
    this.active = true;
    this.started = performance.now();
    this.timer = setInterval(() => this.tick(), 5);
  }

  close() {
    this.active = false;
    clearInterval(this.timer);
    this.send({ type: 'stop' });
    this.socket.close();
  }

  send(message) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  receipt(line, phase) {
    const { turnId, generation, sentenceId } = line;
    const playedSamples = phase === 'finished' ? line.total : Math.min(line.ready, Math.round(line.played * 1.5));
    this.send({ type: 'playback', phase, turnId, generation, sentenceId, playedSamples });
  }

  event(event) {
    this.events.push(event);
    const key = event.generation + ':' + event.sentenceId;
    if (event.type === 'speech.duck') {
      this.gain = .2;
    } else if (event.type === 'speech.hold' || event.type === 'speech.resume') {
      const hold=event.type==='speech.hold';
      if(hold)this.holdReceivedAt.set(event.turnId,performance.now());
      this.gain=1;
      if(this.held!==hold) {
        this.held=hold;
        for(const line of this.lines.values()) if(line.generation===event.generation) this.receipt(line,hold?'held':'resumed');
      }
    } else if (event.type === 'sentence.ready') {
      this.lines.set(key, { ...event, ready: 0, played: 0, pieces: [], total: undefined });
    } else if (event.type === 'audio.end') {
      const line = this.lines.get(key);
      if (line) {
        line.total = event.totalSamples;
        this.cursor += (event.pauseMs ?? 0) * 16;
      }
    } else if (event.type === 'speech.cancel') {
      this.held=false;
      this.gain=1;
      this.stopReceivedAt.set(event.turnId, performance.now());
      for (const [id, line] of this.lines) {
        if (line.generation !== event.generation) continue;
        this.receipt(line, 'stopped');
        this.lines.delete(id);
      }
      this.cursor = this.index;
    } else if (event.type === 'error') {
      this.failure = Error(event.message);
    }
  }

  audio(frame) {
    const line = this.lines.get(frame.readUInt32LE(4) + ':' + frame.readUInt32LE(8));
    if (!line) return;
    const pcm = resample24k(frame.subarray(16));
    this.cursor = Math.max(this.cursor, this.index + samplesPerFrame * 2);
    line.pieces.push({ at: this.cursor, pcm });
    this.cursor += pcm.length / 2;
    line.ready += (frame.length - 16) / 2;
  }

  tick() {
    if (!this.active) return;
    const due = Math.floor((performance.now() - this.started) / 20) + 1;
    for (let work = 0; this.index < due * samplesPerFrame && work < 4; work++) this.frame();
  }

  frame() {
    const output = Buffer.alloc(samplesPerFrame * 2);
    const limit = this.index + samplesPerFrame;
    if(this.held)this.cursor+=samplesPerFrame;
    for (const [key, line] of this.lines) {
      if(this.held) {
        for(const piece of line.pieces) piece.at+=samplesPerFrame;
        continue;
      }
      const initial = line.played;
      while (line.pieces.length && line.pieces[0].at < limit) {
        const piece = line.pieces[0];
        const start = Math.max(this.index, piece.at);
        const end = Math.min(limit, piece.at + piece.pcm.length / 2);
        if (end > start) {
          piece.pcm.copy(output, (start - this.index) * 2, (start - piece.at) * 2, (end - piece.at) * 2);
          line.played += end - start;
        }
        if (end < piece.at + piece.pcm.length / 2) break;
        line.pieces.shift();
      }
      if (line.played && !initial) this.receipt(line, 'started');
      if (line.total && !line.pieces.length) {
        this.receipt(line, 'finished');
        this.lines.delete(key);
      } else if (line.played > initial && this.index / samplesPerFrame % 5 === 0) this.receipt(line, 'progress');
    }
    if(this.gain!==1)for(let i=0;i<output.length;i+=2)output.writeInt16LE(Math.round(output.readInt16LE(i)*this.gain),i);
    this.reference.push(output);
    const reflected = this.reference.length > 6 ? this.reference.shift() : undefined;
    const mic = Buffer.alloc(samplesPerFrame * 2);
    if (this.source) {
      const { pcm, offset, resolve, timing } = this.source;
      pcm.copy(mic, 0, offset, offset + mic.length);
      if (timing.voiceOnset === undefined) {
        let energy = 0;
        for (let i = 0; i < mic.length; i += 2) energy += mic.readInt16LE(i) ** 2;
        if (Math.sqrt(energy / samplesPerFrame) > 220) timing.voiceOnset = performance.now();
      }
      this.source.offset += mic.length;
      if (this.source.offset >= pcm.length) { this.source = undefined; resolve(timing); }
    }
    if (path === 'echo-replay' && reflected) {
      for (let i = 0; i < mic.length; i += 2) {
        const echo = reflected.readInt16LE(i) * 0.47 + (i > 4 ? reflected.readInt16LE(i - 4) * 0.09 : 0);
        const mixed = Math.round(mic.readInt16LE(i) + echo);
        mic.writeInt16LE(Math.min(32767, Math.max(-32768, mixed)), i);
      }
    }
    this.socket.send(Buffer.concat([mic, output]), { binary: true });
    if (!args.includes('--no-audio')) {
      const stereo = Buffer.alloc(mic.length * 2);
      for (let offset = 0; offset < mic.length; offset += 2) {
        stereo.writeInt16LE(mic.readInt16LE(offset), offset * 2);
        stereo.writeInt16LE(output.readInt16LE(offset), offset * 2 + 2);
      }
      this.frames.push(stereo);
    }
    this.index = limit;
  }

  async say(id) {
    assert.equal(this.source, undefined, '输入样例不能重叠');
    const pcm = await fixture(id);
    return new Promise(resolve => { this.source = { pcm, offset: 0, resolve, timing: {} }; });
  }

  async next(filter, timeout = 24_000) {
    const until = performance.now() + timeout;
    do {
      if (this.failure) throw this.failure;
      const found = this.events.find(filter);
      if (found) return found;
      await delay(20);
    } while (performance.now() < until);
    throw Error('等待事件超时。尾部记录：' + JSON.stringify(this.events.slice(-7)));
  }
}

const turn = (call, ordinal = 1) => call.next(event => event.type === 'turn.confirmed' && event.turnId === ordinal);
const clip = (call, ordinal = 1) => call.next(event => event.type === 'playback' && event.phase === 'started' && event.turnId === ordinal);
async function done(call, ordinal = 1) {
  const end = await call.next(event => (event.type === 'turn.done' || event.type === 'turn.stop') &&
    event.turnId === ordinal, 75_000);
  assert.equal(end.type,'turn.done','本轮被提前打断');
  return end;
}
const spoken = (call, ordinal = 1) => {
  const finished = new Set(call.events.filter(event => event.type === 'playback' && event.phase === 'finished' && event.turnId === ordinal).map(event => event.sentenceId));
  return call.events.filter(event => event.type === 'sentence.ready' && event.turnId === ordinal && finished.has(event.sentenceId)).map(event => event.text).join('');
};
const valueHeard = (text, value) => lastNumber(text) === value;

await mkdir(destination, { recursive: true });
const reportPath = artifact(suite + '-' + path + '.json');
const measurements = args.includes('--merge')
  ? await readFile(reportPath, 'utf8').then(value => JSON.parse(value).measurements).catch(() => [])
  : [];
async function exerciseUnlocked(name, mode, run) {
  const call = new Replay(mode);
  let result;
  try {
    await call.open();
    result = { name, mode, passed: true, ...await run(call) };
  } catch (error) {
    result = { name, mode, passed: false, message: error.message };
    process.exitCode = 1;
  } finally {
    call.close();
    await delay(120);
    if (call.frames.length) {
      await writeFile(artifact(suite + '-' + path + '-' + name + '.wav'), wave(Buffer.concat(call.frames), 2));
    }
    const previous = measurements.findIndex(row => row.name === name);
    if (previous === -1) measurements.push({ ...result, events: call.events });
    else measurements[previous] = { ...result, events: call.events };
    await writeFile(reportPath, JSON.stringify({ path, suite, measurements }, null, 2));
    console.log(JSON.stringify(result));
  }
}
const exercise = (name, mode, run) => suite === 'soak'
  ? exerciseUnlocked(name, mode, run)
  : speechSlot(() => exerciseUnlocked(name, mode, run));

async function math(index, mode) {
  const id = mathId(index);
  await exercise(id + '-' + mode, mode, async call => {
    await call.say(id);
    const input = await turn(call);
    const first = await clip(call);
    await done(call);
    const answer = spoken(call);
    const analysis = call.events.find(event => event.type === 'analysis.ready' && event.calculation);
    const recognition = call.events.find(event => event.type === 'recognition.final');
    const opening = call.events.find(event => event.type === 'sentence.ready' && event.sentenceId === first.sentenceId);
    const conclusion = call.events.find(event => event.type === 'sentence.ready' && valueHeard(event.text, mathCases[index][1]));
    const conclusionAudio = call.events.find(event => event.type === 'playback' &&
      event.phase === 'started' && event.sentenceId === conclusion?.sentenceId);
    const correct = valueHeard(answer, mathCases[index][1]);
    return { input: input.text, heard: answer, expected: mathCases[index][1], correct,
      overlap: !!analysis && analysis.at > first.at && !!conclusion && opening?.sentenceId !== conclusion.sentenceId,
      setup: analysis && analysis.at > first.at ? opening?.text : undefined,
      recognition: recognition?.engine,
      decodeMs: recognition?.decodeMs,
      firstMs: first.at - input.endOfSpeechAt,
      conclusionMs: conclusionAudio ? conclusionAudio.at - input.endOfSpeechAt : null,
      resultMs: analysis ? analysis.at - input.endOfSpeechAt : null };
  });
}

const sound = {
  pause: async call => {
    await call.say('pause');
    const input = await turn(call);
    await done(call);
    assert.match(input.text, /下雨/u);
    assert.ok(call.events.some(event => event.type === 'user.partial' && event.at <= input.at &&
      /如果/u.test(event.text) && !/下雨/u.test(event.text)));
    assert.equal(call.events.filter(event => event.type === 'turn.confirmed').length, 1);
    return { input: input.text };
  },
  backchannel: async call => {
    await call.say('explanation');
    await clip(call);
    await call.say('backchannel');
    const ack=await call.next(event => event.type === 'user.ignored' && ['backchannel','uncertain'].includes(event.reason));
    const completion=await call.next(event => (event.type === 'turn.done' || event.type === 'turn.stop') && event.turnId === 1, 100_000);
    assert.equal(completion.type,'turn.done','附和之后发生意外接管');
    await delay(430);
    assert.equal(call.events.some(event => event.type === 'turn.stop'), false);
    assert.equal(call.events.filter(event => event.type === 'turn.confirmed').length, 1);
    return { backchannel: true, classification:ack.reason };
  },
  interruption: async call => {
    await call.say('explanation');
    await clip(call);
    const injection = await call.say('interrupt');
    const stop = await call.next(event => event.type === 'turn.stop' && event.reason === 'interruption');
    const stopped = await call.next(event => event.type === 'playback' && event.phase === 'stopped' && event.turnId === 1);
    const next = await turn(call, 2);
    await done(call, 2);
    assert.match(next.text, /中文/u);
    assert.ok(call.events.some(event => event.type === 'user.partial' && event.at >= stop.onsetAt && event.at <= stop.at &&
      /等等|等一下|等一等|等下|换个问题/u.test(event.text)));
    assert.ok(call.events.some(event => event.type === 'recognition.final' && event.engine === 'fun-asr-nano' &&
      event.at >= stop.at && event.at <= next.at));
    assert.equal(call.events.some(event => event.type === 'playback' && event.phase === 'started' && event.turnId === 1 && event.at > stop.at), false);
    const held=call.events.find(e=>e.type==='playback' && e.phase==='held' && e.turnId===1);
    return { input: next.text, onsetToStopMs: (held??stopped).at - stop.onsetAt, confirmToStopMs: stopped.at - stop.at,
      fixtureOnsetToStopMs: Math.round((call.holdReceivedAt.get(1)??call.stopReceivedAt.get(1)) - injection.voiceOnset) };
  },
  correction: async call => {
    await call.say('math-01');
    await clip(call);
    await call.say('correction');
    await done(call, 2);
    const heard = spoken(call, 2);
    assert.ok(valueHeard(heard, 130), heard);
    assert.ok(!valueHeard(spoken(call), 162));
    return { heard };
  },
  double: async call => {
    await call.say('explanation');
    await clip(call);
    await call.say('interrupt');
    await clip(call, 2);
    const stopInput=await call.say('stop');
    const first = await call.next(event => event.type === 'turn.stop' && event.turnId === 1);
    const second = await call.next(event => event.type === 'turn.stop' && event.turnId === 2);
    await call.next(event => event.type === 'user.partial' && event.text === '' && event.at >= second.at);
    await call.say('quick');
    await done(call, 3);
    assert.equal(first.reason, 'interruption');
    assert.equal(second.reason, 'interruption');
    assert.equal(call.events.some(event => event.type === 'playback' && event.phase === 'started' &&
      (event.turnId === 1 && event.at > first.at || event.turnId === 2 && event.at > second.at)), false);
    assert.match((await turn(call,3)).text,/绿茶/u);
    assert.match(spoken(call, 3), /绿茶|茶叶|杀青|没有发酵|不发酵|网络用语|形容|清纯|无辜/u);
    return { heard: spoken(call, 3), stopCueMs:Math.round((call.holdReceivedAt.get(2)??call.stopReceivedAt.get(2))-stopInput.voiceOnset) };
  },
  smalltalk: async call => {
    await call.say('project-smalltalk');
    const input = await turn(call);
    await done(call);
    const heard = spoken(call);
    assert.match(input.text, /做一个.*agent/iu);
    assert.match(heard, /agent|智能体|项目|在做|想让|做到|用途/iu);
    assert.doesNotMatch(heard, /列式|折扣|单价|题目条件/u);
    assert.ok(!call.events.some(event => event.type === 'analysis.ready'));
    return { input: input.text, heard };
  },
};

if (suite === 'smoke' || suite === 'all') {
  const selected = argument('--case', undefined);
  if (selected && !Object.hasOwn(sound, selected)) throw Error('未找到语音样例 ' + selected);
  for (const [name, run] of Object.entries(sound)) {
    if (!selected || selected === name) await exercise(name, 'auto', run);
  }
}
if (suite === 'dialogue') {
  async function exchange(call, ordinal, id) {
    if (id) await call.say(id);
    const input = await turn(call, ordinal);
    const first = await call.next(event => event.turnId === ordinal && (event.type === 'turn.stop' ||
      event.type === 'playback' && event.phase === 'started'));
    const completed = await call.next(event => event.turnId === ordinal &&
      (event.type === 'turn.done' || event.type === 'turn.stop'), 50_000);
    assert.equal(completed.type, 'turn.done', '第 ' + ordinal + ' 轮中途截停。用户转写 ' + input.text);
    return { ordinal, input: input.text, heard: spoken(call, ordinal), firstMs: first.at - input.endOfSpeechAt };
  }

  async function interrupt(call, ordinal, id) {
    const injection = await call.say(id);
    const stop = await call.next(event => event.type === 'turn.stop' && event.turnId === ordinal && event.reason === 'interruption');
    const input = await turn(call, ordinal);
    const stopped = call.events.find(event => event.type === 'playback' && event.turnId === ordinal &&
      event.phase === 'stopped' && event.at >= stop.at && event.playedSamples > 0);
    assert.ok(stopped, '插话须截停实际已起播的句子');
    assert.ok(!call.events.some(event => event.type === 'playback' && event.turnId === ordinal &&
      event.phase === 'started' && event.at > stop.at), '旧回复截停后重新起播');
    return {
      interrupted: { ordinal, input: input.text, heard: spoken(call, ordinal), playedMsInCutSentence: stopped.audioMs },
      userOnsetToStopMs: Math.round(call.stopReceivedAt.get(ordinal) - injection.voiceOnset),
      confirmToStopMs: stopped.at - stop.at,
    };
  }

  const scenarios = {
    'daily-switch': async call => {
      const turns = [];
      for (const id of ['dialogue-walk', 'dialogue-walk-note', 'dialogue-dinner', 'dialogue-pan', 'dialogue-code']) {
        turns.push(await exchange(call, turns.length + 1, id));
      }
      assert.match(turns[0].heard, /河|散步|风|舒服|下班|放松|透气/u);
      assert.match(turns[1].heard, /手机|消息|屏幕|走|路|舒服|专心|放松/u);
      assert.match(turns[2].heard, /鸡蛋|炒蛋|西红柿|番茄/u);
      assert.match(turns[3].heard, /一锅|一口锅|一个锅|平底锅|一只锅|同一.*锅/u);
      assert.match(turns[4].heard, /跑通|跑起|加加|C\+\+|程序|工具|代码|调试|功能|恭喜/iu);
      return { turns };
    },
    'ack-then-explicit': async call => {
      const opener = await exchange(call, 1, 'dialogue-rain');
      await call.say('explanation');
      await clip(call, 2);
      await delay(150);
      const feedback = await call.say('backchannel');
      const feedbackAt = Math.round(feedback.voiceOnset - call.started);
      const accepted = await call.next(event => event.type === 'user.ignored' &&
        event.reason === 'backchannel' && event.at >= feedbackAt - 100, 5000);
      const continued = await call.next(event => event.type === 'playback' && event.turnId === 2 &&
        event.phase === 'progress' && event.at > accepted.at + 100, 6000);
      assert.equal(call.events.filter(event => event.type === 'turn.confirmed').length, 2);
      assert.ok(!call.events.some(event => event.type === 'turn.stop' && event.turnId === 2));
      const cutoff = await interrupt(call, 2, 'dialogue-tea-switch');
      const switched = await exchange(call, 3);
      const followup = await exchange(call, 4, 'dialogue-tea-followup');
      assert.match(switched.input, /绿茶/u);
      assert.match(switched.heard, /绿茶|茶叶|茶汤/u);
      assert.match(switched.heard, /水温|度|开水|温水|水凉/u);
      return { turns: [opener, cutoff.interrupted, switched, followup], backchannel: {
        feedbackAt, ignoredAt: accepted.at, continuedAt: continued.at,
      }, ...cutoff };
    },
    'pause-then-implicit': async call => {
      const opener = await exchange(call, 1, 'pause');
      assert.match(opener.input, /公园.*下雨/u);
      assert.ok(call.events.some(event => event.type === 'user.partial' && event.at <= call.events.find(e => e.type === 'turn.confirmed').at &&
        /如果/u.test(event.text) && !/下雨/u.test(event.text)), '停顿前应有未说完的转写');
      await call.say('dialogue-indoor-plan');
      await clip(call, 2);
      await delay(250);
      const cutoff = await interrupt(call, 2, 'dialogue-headphones');
      const switched = await exchange(call, 3);
      const followup = await exchange(call, 4, 'dialogue-headphones-fixed');
      assert.match(switched.input, /耳机.*(?:音量|蓝牙)/u);
      assert.match(switched.heard, /耳机|音量|声音/u);
      assert.match(followup.heard, /耳机|音量|声音|调高|调上|调回|调大/u);
      return { turns: [opener, cutoff.interrupted, switched, followup], ...cutoff };
    },
  };

  const selected = argument('--case', undefined);
  if (selected && !Object.hasOwn(scenarios, selected)) throw Error('未找到连续对话样例 ' + selected);
  for (const [name, run] of Object.entries(scenarios)) {
    if (selected && selected !== name) continue;
    await exercise(name, 'auto', async call => {
      const result = await run(call);
      await delay(1500);
      assert.equal(call.events.filter(event => event.type === 'turn.confirmed').length, result.turns.length);
      assert.equal(call.events.filter(event => event.type === 'turn.stop').length, result.interrupted ? 1 : 0);
      assert.equal(call.events.filter(event => event.type === 'analysis.ready' && event.calculation).length, 0);
      const scripted = /按题里.{0,12}列式|题目条件|算折后价|单价.{0,8}数量.{0,8}折扣|核对优惠/u;
      for (const event of call.events) {
        if (event.type === 'sentence.ready') assert.doesNotMatch(event.text, scripted);
      }
      return result;
    });
  }
}
if (suite === 'sound') {
  const count = Number(argument('--count', '5'));
  for (let repeat = 1; repeat <= count; repeat++) {
    for (const [name, run] of Object.entries(sound).slice(0, 3)) await exercise(name + '-' + repeat, 'auto', run);
  }
}
if (suite === 'math' || suite === 'all') {
  const count = Math.min(mathCases.length, Number(argument('--count', '20')));
  const picked = argument('--cases', undefined);
  const questions = picked ? picked.split(',').map(value => Number(value) - 1)
    : Array.from({ length: count }, (_, index) => index);
  if (!questions.length || questions.some(index => !Number.isInteger(index) || index < 0 || index >= mathCases.length)) {
    throw Error('算术样例编号应在 1 至 20 之间。');
  }
  for (const index of questions) {
    if (!args.includes('--only-baseline')) await math(index, 'auto');
    if (!args.includes('--no-baseline')) await math(index, 'single');
  }
}
if (suite === 'compare') {
  await exercise('reasoning', 'auto', async call => {
    await call.say('comparison');
    const input = await turn(call);
    const first = await clip(call);
    await done(call);
    const ready = call.events.find(event => event.type === 'analysis.ready');
    const heard = spoken(call);
    assert.match(heard, /博物馆/u);
    return { input: input.text, heard, firstMs: first.at - input.endOfSpeechAt,
      analysisMs: ready ? ready.at - input.endOfSpeechAt : null, overlap: !!ready && first.at < ready.at };
  });
}
if (suite === 'memory') {
  const operation = argument('--case', undefined);
  if (!['write', 'recall'].includes(operation)) throw Error('记忆回放需要 --case write 或 --case recall。');
  const phrases = operation === 'write' ? [
    ['memory-address', /小当家/u], ['memory-note', /记住/u], ['memory-preference', /./u],
  ] : [['memory-recall', /月亮邮局/u]];
  await exercise(operation, 'auto', async call => {
    const turns = [];
    for (const [id, expected] of phrases) {
      await call.say(id);
      const ordinal = turns.length + 1;
      const input = await turn(call, ordinal);
      await done(call, ordinal);
      const reply = spoken(call, ordinal);
      assert.match(reply, expected);
      turns.push({ input: input.text, reply });
    }
    return { turns };
  });
}
if (suite === 'soak') {
  await exercise('continuous', 'auto', async call => {
    const duration = Number(argument('--minutes', '20')) * 60_000;
    if (!Number.isFinite(duration) || duration < 60_000) throw Error('连续测试时长至少一分钟。');
    const start = performance.now();
    let ordinal = 0;
    let userInputs = 0;
    const prompts = ['greet', 'quick', 'math-01', 'pause'];
    for (let wake = start; wake < start + duration - 20_000; wake += 56_000) {
      await delay(Math.max(0, wake - performance.now()));
      await speechSlot(async () => {
        await call.say(prompts[userInputs++ % prompts.length]);
        const completed = await call.next(event => event.type === 'turn.done' && event.turnId > ordinal,75_000);
        ordinal = completed.turnId;
      });
      console.log('持续通话 ' + Math.round((performance.now() - start) / 1000) + ' 秒，已完成 ' + ordinal + ' 轮。');
    }
    await delay(Math.max(0, start + duration - performance.now()));
    return speechSlot(async () => {
      await call.say('explanation');
      const first = await call.next(event => event.type === 'playback' && event.phase === 'started' && event.turnId > ordinal);
      const old = first.turnId;
      await call.say('interrupt');
      const stopped = await call.next(event => event.type === 'turn.stop' && event.turnId === old && event.reason === 'interruption');
      const answer = await call.next(event => event.type === 'turn.confirmed' && event.turnId > old && /中文/u.test(event.text));
      await done(call, answer.turnId);
      return { durationSeconds: Math.round((performance.now() - start) / 1000), turns: answer.turnId, userInputs: userInputs + 2,
        interruptionAtSeconds: Math.round(stopped.at / 1000) };
    });
  });
}
if (suite === 'harness') {
  const clips = ['greet','quick','dialogue-walk','dialogue-dinner','dialogue-headphones','comparison',
    'acting-happy','acting-sad','dialogue-rain','dialogue-code','project-smalltalk','acting-nod',
    'math-01','acting-tradeoffs','pause','dialogue-tea-switch'];
  for (let pass = 0; pass < 2; pass++) for (const id of clips) {
    const name = id + '-' + pass;
    if(args.includes('--only')&&!argument('--only','').split(',').includes(name))continue;
    if (measurements.some(r => r.name === name && r.passed)) continue;
    await exercise(name, 'auto', async call => {
      await call.say(id);
      const input = await turn(call);
      await done(call);
      const play = call.events.find(e => e.type === 'playback' && e.phase === 'started');
      return { input:input.text, heard:spoken(call), firstMs:play ? play.at - input.endOfSpeechAt : null };
    });
    await delay(320);
  }
}
