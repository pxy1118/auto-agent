import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launchInference, type InferenceEvent } from './inference.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = fileURLToPath(import.meta.url);
const pipe = '\\\\.\\pipe\\auto-agent-' + createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 20);
const keepSeconds = Number(process.env.AUTO_AGENT_MODEL_KEEPALIVE_SEC || 0);

// A connection represents a running web server. Windows closes it even on abrupt exit.
export function serveModels(path: string, idleMs: number, launch = launchInference) {
  const clients = new Set<Socket>();
  const states = new Map<string, InferenceEvent>();
  const lifetime = new AbortController();
  let started = false;
  let timer: NodeJS.Timeout | undefined;
  function stop() {
    clearTimeout(timer);
    server.close();
    lifetime.abort();
  }
  function idle() {
    if (!clients.size && !lifetime.signal.aborted) {
      const failed = Array.from(states.values()).some(event => 'error' in event);
      if (timer && !failed) return;
      clearTimeout(timer);
      timer = setTimeout(stop, failed ? 0 : idleMs);
    }
  }
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    const lines = createInterface({ input: socket });
    lines.on('error', () => socket.destroy());
    lines.once('line', command => {
      if (command === 'stop') {
        socket.end(clients.size ? 'busy\n' : 'stopping\n');
        if (!clients.size) stop();
        return;
      }
      if (command !== 'attach' || lifetime.signal.aborted) return socket.destroy();
      socket.setTimeout(0);
      clearTimeout(timer);
      timer = undefined;
      clients.add(socket);
      socket.once('close', () => { clients.delete(socket); idle(); });
      for (const event of states.values()) socket.write(JSON.stringify(event) + '\n');
      if (started) return;
      started = true;
      void launch(root, lifetime.signal, event => {
        console.log(new Date().toISOString(), event);
        states.set(event.service, event);
        for (const client of clients) client.write(JSON.stringify(event) + '\n');
        idle();
      });
    });
  });
  server.once('listening', idle);
  return server.listen(path);
}

function openPipe(path: string) {
  return new Promise<Socket | undefined>((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(undefined);
      else reject(error);
    });
  });
}

function spawnHost() {
  mkdirSync(join(root, 'output'), { recursive: true });
  const log = openSync(join(root, 'output', 'models.log'), 'w');
  try {
    const child = spawn(process.execPath, [script, '--host'], {
      detached: true, windowsHide: true, stdio: ['ignore', log, log],
    });
    child.on('error', error => console.error('[模型进程]', error.message));
    child.unref();
  } finally {
    closeSync(log);
  }
}

export async function connectInference(signal: AbortSignal, notify: (event: InferenceEvent) => void) {
  if (process.platform !== 'win32' || !(keepSeconds > 0 && keepSeconds <= 86400)
    || process.env.AUTO_AGENT_TTS_URL || process.env.AUTO_AGENT_ACTING_URL) {
    return launchInference(root, signal, notify);
  }
  let socket = await openPipe(pipe);
  if (!socket) {
    spawnHost();
    for (let attempt = 0; attempt < 50 && !socket; attempt++) {
      await sleep(100, undefined, { signal });
      socket = await openPipe(pipe);
    }
  } else console.log('[启动] 已连接后台模型进程。');
  if (!socket) throw Error('无法连接后台模型进程，请查看 output/models.log。');
  if (signal.aborted) { socket.destroy(); return; }
  signal.addEventListener('abort', () => socket.destroy(), { once: true });
  const lines = createInterface({ input: socket });
  lines.on('error', () => socket.destroy());
  lines.on('line', line => {
    try { notify(JSON.parse(line) as InferenceEvent); }
    catch { socket.destroy(); }
  });
  socket.once('close', () => {
    if (signal.aborted) return;
    const error = '后台模型进程已断开，请重新启动。';
    notify({ service: 'synthesis', error });
    notify({ service: 'performance', error });
  });
  socket.write('attach\n');
}

if (process.argv[1] === script) {
  if (process.argv[2] === '--host') {
    serveModels(pipe, keepSeconds * 1000).on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    });
  } else if (process.argv[2] === '--stop') {
    const socket = await openPipe(pipe);
    if (!socket) console.log('没有后台模型进程。');
    else {
      socket.write('stop\n');
      for await (const line of createInterface({ input: socket })) {
        console.log(line === 'busy' ? '网页服务仍在使用模型，请先停止网页服务。' : '正在释放模型。');
      }
    }
  }
}
