import assert from 'node:assert/strict';
import test from 'node:test';
import { SpeechEnvelope, silentPose } from '../client/speech-envelope.js';
import { SPEECH_RATE } from '../shared/protocol.js';

test('口型和重音随同一段实际语音，跨 PCM 分块保持连续', () => {
  const pcm = Float32Array.from({ length: SPEECH_RATE }, (_, sample) =>
    sample >= 4800 && sample < 12000 ? .12 * Math.sin(sample * .14) : 0);
  const full = new SpeechEnvelope();
  const chunks = new SpeechEnvelope();
  full.append(pcm);
  for (let start = 0; start < pcm.length; start += 1903) chunks.append(pcm.subarray(start, start + 1903));
  assert.deepEqual(full.at(2400), silentPose);
  assert.ok(full.at(6000).mouth > .15);
  assert.ok(full.at(6500).beat > .1);
  assert.ok(full.at(21600).mouth < .01);
  for (let sample = 0; sample < pcm.length; sample += 251) assert.deepEqual(full.at(sample), chunks.at(sample));
});
