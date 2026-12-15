import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const parentGuard = [
  'import os, pathlib, runpy, signal, sys, threading',
  'def watch():',
  '    while os.read(0, 4096): pass',
  '    os.kill(os.getpid(), signal.SIGTERM)',
  'threading.Thread(target=watch, daemon=True).start()',
  'script = str(pathlib.Path(sys.argv[1]).resolve())',
  'sys.path.insert(0, str(pathlib.Path(script).parent))',
  'sys.argv = [script, *sys.argv[2:]]',
  'runpy.run_path(script, run_name="__main__")',
].join('\n');

function linuxPath(path: string) {
  const match = /^([a-z]):(\/.*)$/iu.exec(resolve(path).replaceAll('\\', '/'));
  if (!match) throw Error('Auto Live2D 表演模型需要 WSL 可访问的本机盘符。');
  return '/mnt/' + match[1].toLowerCase() + match[2];
}

type Status = { ready?: boolean; driver?: string; runtime_version?: string; run?:{models?:{event?:{sha256?:string}}} };

export class ActingWorker {
  constructor(readonly address: string, readonly version: string, private readonly owned?: ChildProcess) {}

  async request<T>(route: '/stream/prefill' | '/stream/plan' | '/stream/predict', body: object, outer: AbortSignal) {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(route === '/stream/prefill' ? 6500 : 2500)]);
    for (;;) {
      const response = await fetch(new URL(route, this.address), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
      });
      if (response.status === 429) {
        await response.body?.cancel();
        await sleep(28, undefined, { signal });
        continue;
      }
      const result = await response.json() as T & { error?: string };
      if (!response.ok) throw Error(result.error || 'Auto Live2D 表演推理失败。');
      signal.throwIfAborted();
      return result;
    }
  }

  close() { this.owned?.stdin?.end(); }
  onExit(callback: () => void) { this.owned?.once('exit', callback); }
}

async function health(address: string, signal: AbortSignal, expected: string) {
  try {
    const response = await fetch(new URL('/health', address), { signal: AbortSignal.any([signal, AbortSignal.timeout(1100)]) });
    const info = await response.json() as Status;
    if (info.runtime_version !== 'native-v7-candidate' || info.run?.models?.event?.sha256 !== expected) return;
    return response.ok && info.ready && info.driver === 'native28_motion'
      ? info.runtime_version : undefined;
  } catch {
    return undefined;
  }
}

export async function startActingWorker(root: string, signal: AbortSignal) {
  const port = 8773;
  const here = 'http://127.0.0.1:' + port;
  const checkpoint = join(root, 'models', 'acting-native', 'event.pt');
  if (!existsSync(checkpoint)) throw Error('缺少本地原生动作模型 models/acting-native/event.pt。');
  const expected = createHash('sha256').update(readFileSync(checkpoint)).digest('hex');
  const external = process.env.AUTO_AGENT_ACTING_URL;
  const address = external || here;
  const running = await health(address, signal, expected);
  if (running) return new ActingWorker(address, running);
  signal.throwIfAborted();
  if (external) throw Error('配置的表演服务未就绪，或与本机原生动作模型版本、权重不匹配。');

  const project = resolve(process.env.AUTO_AGENT_LIVE2D_DIR || join(root, '..', 'auto-live2d'));
  if (!existsSync(join(project, 'latent'))) throw Error('找不到相邻的 Auto Live2D 推理环境。');
  const cache = join(root, 'models', '.cache');
  await mkdir(cache, { recursive: true });
  const linuxCache = linuxPath(cache);
  const python = process.env.AUTO_AGENT_ACTING_PYTHON || '/home/cola/.local/share/auto-live2d/latent-venv/bin/python';
  const device = process.env.AUTO_AGENT_ACTING_DEVICE || 'cpu';
  const script = linuxPath(join(root, 'modules/live2d/native/serve.py'));
  const processHandle = spawn('wsl.exe', ['-d', process.env.AUTO_AGENT_WSL_DISTRO || 'Ubuntu-24.04',
    '--cd', linuxPath(project), '--', '/usr/bin/env', 'HF_HUB_OFFLINE=1', 'TRANSFORMERS_OFFLINE=1',
    'PYTHONDONTWRITEBYTECODE=1', 'TOKENIZERS_PARALLELISM=false', 'HF_HOME=' + linuxCache + '/huggingface',
    'CUDA_CACHE_PATH=' + linuxCache + '/cuda', 'AUTO_AGENT_NATIVE_PROJECT='+linuxPath(project),
    python, '-u', '-c', parentGuard, script, '--port', String(port), '--device', device],
  { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
  let failure: Error | undefined;
  processHandle.on('error', error => { failure = error; });
  processHandle.on('exit', code => { failure ??= Error('Auto Live2D 表演进程退出（' + code + '）。'); });
  processHandle.stdin?.on('error', () => {});
  try {
    const deadline = performance.now() + 150_000;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      if (failure) throw failure;
      const version = await health(here, signal, expected);
      if (version) return new ActingWorker(here, version, processHandle);
      await sleep(600, undefined, { signal });
    }
    throw Error('Auto Live2D 表演服务启动超时。');
  } catch (error) {
    processHandle.stdin?.end();
    throw error;
  }
}
