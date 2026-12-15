import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseAudioRoute } from '../client/audio-route.js';

const device = (kind: 'audioinput' | 'audiooutput', deviceId: string, groupId: string, label: string) =>
  ({ kind, deviceId, groupId, label });

const builtIn = [
  device('audioinput', 'default', 'host', '默认 - 麦克风阵列'),
  device('audiooutput', 'default', 'host', '默认 - 扬声器'),
  device('audioinput', 'internal', 'host', '麦克风阵列'),
  device('audiooutput', 'speaker', 'host', '扬声器'),
];

test('检测到同组耳机时输入和输出成对切换，拔出后恢复系统设备', () => {
  const headset = [
    device('audiooutput', 'usb-out', 'usb', '耳机 (USB Audio)'),
    device('audioinput', 'usb-mic', 'usb', '头戴麦克风 (USB Audio)'),
  ];
  const connected = chooseAudioRoute([...builtIn, ...headset]);
  assert.equal(connected.input?.deviceId, 'usb-mic');
  assert.equal(connected.sinkId, 'usb-out');
  const disconnected = chooseAudioRoute(builtIn);
  assert.equal(disconnected.input?.deviceId, 'internal');
  assert.equal(disconnected.sinkId, '');
});

test('蓝牙分组不同也能配对，同组模拟耳麦优先使用耳麦话筒', () => {
  const bluetooth = chooseAudioRoute([...builtIn,
    device('audioinput', 'bt-mic', 'bt-hfp', 'Headset Microphone (LabPods Hands-Free AG Audio)'),
    device('audiooutput', 'bt-out', 'bt-a2dp', 'Headphones (LabPods Stereo)'),
  ]);
  assert.equal(bluetooth.input?.deviceId, 'bt-mic');
  assert.equal(bluetooth.sinkId, 'bt-out');
  const analogue = chooseAudioRoute([...builtIn,
    device('audioinput', 'jack-mic', 'host', 'Headset Microphone (Realtek (R) Audio)'),
  ]);
  assert.equal(analogue.input?.deviceId, 'jack-mic');
  assert.equal(analogue.sinkId, 'speaker');
});

test('无内置麦克风的耳机只切换输出', () => {
  const route = chooseAudioRoute([...builtIn, device('audiooutput', 'ear-out', 'other', '耳机')]);
  assert.equal(route.input?.deviceId, 'internal');
  assert.equal(route.sinkId, 'ear-out');
});
