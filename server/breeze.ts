import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SPEECH_RATE } from '../shared/protocol.js';
import type { ReferenceVoice } from '../modules/character/voice.js';

export const speechUrl = process.env.AUTO_AGENT_TTS_URL || 'http://127.0.0.1:7860';

export async function speechHealthy() {
  try {
    const response = await fetch(new URL('/health', speechUrl), { signal: AbortSignal.timeout(900) });
    const status = (await response.json()) as { status?: string; sample_rate?: number };
    return response.ok && status.status === 'ok' && status.sample_rate === SPEECH_RATE;
  } catch {
    return false;
  }
}

function wslPath(path: string) {
  const drive = /^([A-Z]):(\/.*)$/iu.exec(resolve(path).replaceAll('\\', '/'));
  if (!drive) throw Error('Breeze 需要位于 WSL 可访问的 Windows 盘符。');
  return '/mnt/' + drive[1].toLowerCase() + drive[2];
}

export async function startBreeze(root: string, signal: AbortSignal): Promise<ChildProcess | undefined> {
  if (await speechHealthy()) return;
  if (process.env.AUTO_AGENT_TTS_URL) throw Error('无法连接配置的 Breeze 语音服务。');
  const distro = process.env.AUTO_AGENT_WSL_DISTRO || 'Ubuntu-24.04';
  const repository = process.env.AUTO_AGENT_BREEZE_DIR || '/mnt/d/Workplace/breeze-tts';
  const python = process.env.AUTO_AGENT_BREEZE_PYTHON || '/home/cola/miniconda3/envs/breeze-tts/bin/python';
  const modelPath = join(root, 'models', 'Breeze-TTS-2');
  const model = process.env.AUTO_AGENT_BREEZE_MODEL ||
    (existsSync(join(modelPath, 'model.safetensors.index.json')) ? wslPath(modelPath) : '~/models/breeze-tts-2');
  const cache = wslPath(join(root, 'models', '.cache'));
  const launcher = wslPath(join(root, 'scripts', 'serve-breeze.py'));
  console.log('正在独立启动 Breeze TTS 2…');
  const processHandle = spawn('wsl.exe', [
    '-d', distro, '--cd', repository, '--', '/usr/bin/env',
    'HF_HOME=' + cache + '/huggingface', 'HF_HUB_CACHE=' + cache + '/huggingface/hub', 'HF_HUB_OFFLINE=1',
    'MODELSCOPE_CACHE=' + cache + '/modelscope', 'TRANSFORMERS_OFFLINE=1',
    'AUTO_AGENT_BREEZE_SINGLE_CFG=' + (process.env.AUTO_AGENT_BREEZE_SINGLE_CFG || '0'),
    python, '-B', '-u', launcher, model,
    '--host', '127.0.0.1', '--port', '7860', '--fast-backbone-decode', '--fast-depth-decoder',
  ], { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
  let failure: Error | undefined;
  processHandle.on('error', error => { failure = error; });
  processHandle.on('exit', code => { failure ??= Error('Breeze 进程已退出，状态码 ' + code); });
  processHandle.stdin?.on('error', () => {});
  const deadline = performance.now() + 150_000;
  try {
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      if (failure) throw failure;
      if (await speechHealthy()) return processHandle;
      await sleep(700, undefined, { signal });
    }
    throw Error('Breeze 未在 150 秒内就绪，请查看本机启动日志。');
  } catch (error) {
    processHandle.stdin?.end();
    throw error;
  }
}

export interface Synthesizer {
  speech(text: string, signal: AbortSignal): AsyncIterable<Buffer>;
}

const pcmChunkBytes = 3840;

export function createBreeze(voice: ReferenceVoice): Synthesizer {
  async function* speech(text: string, signal: AbortSignal) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(28_000)]);
    const form = new FormData();
    form.set('text', text);
    form.set('ref_audio', voice.audio, 'ref.wav');
    form.set('ref_text', voice.text);
    form.set('cfg_scale', '1');
    form.set('seed', '41');
    const url = new URL('/v1/audio/speech', speechUrl);
    const deadline = performance.now() + 4200;
    let response = await fetch(url, { method: 'POST', body: form, signal: limit });
    // The service has one inference slot. Allow a cancelled request to release it.
    while (response.status === 409 && performance.now() < deadline) {
      await response.body?.cancel();
      await sleep(70, undefined, { signal: limit });
      response = await fetch(url, { method: 'POST', body: form, signal: limit });
    }
    if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('audio/pcm')) {
      await response.body?.cancel();
      throw Error('Breeze 语音合成失败（HTTP ' + response.status + '）。');
    }
    const reader = response.body.getReader();
    let remainder = Buffer.alloc(0);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        limit.throwIfAborted();
        if (done) break;
        const bytes = Buffer.concat([remainder, value]);
        const size = bytes.length - bytes.length % 2;
        remainder = bytes.subarray(size);
        // Keep PCM messages small so a stop is never trapped behind a large write.
        for (let offset = 0; offset < size; offset += pcmChunkBytes) {
          yield bytes.subarray(offset, Math.min(offset + pcmChunkBytes, size));
        }
      }
      if (remainder.length) throw Error('Breeze 返回了不完整的 PCM 样本。');
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  return { speech };
}

export async function prewarmSpeech(breeze: Synthesizer, signal: AbortSignal) {
  let bytes = 0;
  for await (const pcm of breeze.speech('你好。', signal)) bytes += pcm.length;
  if (!bytes) throw Error('大肥鱼参考音色预热没有返回音频。');
}
