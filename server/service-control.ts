import { createHash } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Shared by the compiled web server and the standalone stop command.
export function webControlPath(root: string, port: number) {
  const path = resolve(root);
  const id = createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path)
    .digest('hex').slice(0, 20);
  const name = 'auto-agent-web-' + id + '-' + port;
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name + '.sock');
}

export function serveShutdown(path: string, signal: AbortSignal, shutdown: () => Promise<void>) {
  const control = createServer(socket => {
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let request = '';
    socket.on('data', part => {
      request += part.toString();
      if (!'stop\n'.startsWith(request)) return socket.destroy();
      if (request !== 'stop\n') return;
      socket.pause();
      socket.setTimeout(0);
      void shutdown().then(() => socket.end('stopped\n'), () => socket.end('failed\n'));
    });
  });
  control.on('error', error => console.error('[退出管道]', error.message));
  return control.listen({ path, signal });
}

export function requestStop(path: string, timeoutMs = 8000) {
  return new Promise<'missing' | 'stopped' | 'stopping' | 'busy'>((resolve, reject) => {
    const socket = connect(path);
    let reply = '';
    socket.setTimeout(timeoutMs, () => socket.destroy(Error('等待退出回执超时。')));
    socket.once('connect', () => socket.write('stop\n'));
    socket.on('data', part => { reply += part.toString(); });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve('missing');
      else reject(error);
    });
    socket.once('end', () => {
      const state = reply.trim();
      if (state === 'stopped' || state === 'stopping' || state === 'busy') resolve(state);
      else reject(Error('未收到有效退出回执。'));
    });
  });
}
