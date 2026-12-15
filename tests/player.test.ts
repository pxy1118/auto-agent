import test from 'node:test';
import assert from 'node:assert/strict';
import { Player } from '../client/player.js';
import { SPEECH_RATE, AUDIO_HEADER_BYTES, type PlaybackReceipt } from '../shared/protocol.js';

test('Web Audio 暂停只冻结口播，从采样点恢复，换代后忽略旧音频和控制包', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let tick = () => {};
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setInterval: (f: () => void) => {
        tick = f;
        return 0;
      },
    },
  });
  const reports: PlaybackReceipt[] = [];
  const starts: { at: number; offset: number }[] = [];
  const audio = {
    currentTime: 0,
    state: 'running',
    baseLatency: 0,
    outputLatency: 0.01,
    createGain() {
      return {
        connect() {},
        disconnect() {},
        gain: { cancelScheduledValues() {}, setTargetAtTime() {}, setValueAtTime() {} },
      };
    },
    createBuffer(_: number, length: number) {
      return { length, getChannelData: () => new Float32Array(length) };
    },
    createBufferSource() {
      return {
        start(at: number, offset: number) {
          starts.push({ at, offset });
        },
        stop() {},
        connect() {},
        disconnect() {},
      };
    },
  };
  const player = new Player(audio as unknown as AudioContext, e => reports.push(e));
  try {
    const line = { turnId: 1, generation: 1, sentenceId: 1 };
    function packet(seq: number, generation = 1, sentence = 1) {
      const frame = new ArrayBuffer(AUDIO_HEADER_BYTES + SPEECH_RATE);
      const header = new DataView(frame);
      [generation, generation, sentence, seq].forEach((v, i) => header.setUint32(i * 4, v, true));
      new Int16Array(frame, AUDIO_HEADER_BYTES).fill(4500);
      return frame;
    }
    player.select(line);
    player.prepare(line);
    player.append(packet(0));
    audio.currentTime = starts[0].at + 0.25;
    tick();
    assert.equal(player.avatarFrame()?.phase, 'playing');
    player.control(line, 'speech.duck');
    player.control(line, 'speech.hold');
    const held = reports.at(-1)!;
    assert.equal(held.phase, 'held');
    assert.ok(Math.abs(held.playedSamples - SPEECH_RATE / 4) <= 1);
    player.append(packet(1));
    player.complete(line, SPEECH_RATE);
    audio.currentTime += 2;
    tick();
    assert.equal(starts.length, 1);
    assert.equal(player.avatarFrame()?.mouth, 0);
    assert.equal(reports.at(-1), held);
    player.control(line, 'speech.resume');
    assert.equal(starts[1].offset * SPEECH_RATE, held.playedSamples);
    assert.equal(starts[2].offset, 0);
    assert.equal(reports.at(-1)?.phase, 'resumed');
    audio.currentTime += 1;
    tick();
    assert.equal(reports.at(-1)?.phase, 'finished');
    assert.equal(reports.at(-1)?.playedSamples, SPEECH_RATE);
    const next = { ...line, turnId: 2, generation: 2 };
    player.select(next);
    player.prepare(next);
    player.control(line, 'speech.hold');
    player.append(packet(2));
    player.append(packet(0, 2));
    assert.equal(starts.length, 4);
    audio.currentTime += 0.18;
    tick();
    player.stop(next);
    audio.currentTime += 0.2;
    tick();
    assert.equal(reports.at(-1)?.phase, 'stopped');
    assert.equal(player.avatarFrame(), undefined);
    player.append(packet(1, 2));
    assert.equal(starts.length, 4);

    // The gap lives on the output clock, even when both sentences are
    // queued during a hold. Only the PCM contributes to playback receipts.
    const first = { turnId: 3, generation: 3, sentenceId: 1 };
    const second = { ...first, sentenceId: 2 };
    player.select(first);
    player.control(first, 'speech.hold');
    for (const item of [first, second]) {
      player.prepare(item);
      player.append(packet(0, 3, item.sentenceId));
      player.complete(item, SPEECH_RATE / 2, 170);
    }
    player.control(first, 'speech.resume');
    assert.ok(Math.abs(starts[5].at - starts[4].at - .67) < 1e-6);
    audio.currentTime = starts[4].at + .58;
    tick();
    assert.equal(player.avatarFrame(), undefined);
    assert.equal(reports.at(-1)?.phase, 'finished');
    assert.equal(reports.at(-1)?.playedSamples, SPEECH_RATE / 2);
    audio.currentTime = starts[5].at + 1;
    tick();
    player.prepare({ ...first, sentenceId: 3 });
    player.append(packet(0, 3, 3));
    assert.equal(starts[6].at, audio.currentTime + .034);
    player.complete({ ...first, sentenceId: 3 }, SPEECH_RATE / 2, 170);
    player.prepare({ ...first, sentenceId: 4 });
    player.append(packet(0, 3, 4));
    assert.ok(Math.abs(starts[7].at - starts[6].at - .67) < 1e-6);
  } finally {
    player.close();
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
