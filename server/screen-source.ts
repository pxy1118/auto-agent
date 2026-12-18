import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Display } from '../shared/sight.js';

export interface Source {
  capture(signal: AbortSignal): Promise<Buffer>;
  close(): void;
}
const script = fileURLToPath(new URL('../../scripts/sight-capture.ps1', import.meta.url));
function helper(list = false) {
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, ...(list ? ['-ListOnly'] : [])], {
    windowsHide: true,
  });
}
function monitor(line: string): Display | undefined {
  const [type, id, w, h, primary] = line.split(' ');
  if (type === 'display' && id && +w > 0 && +h > 0)
    return { id, width: +w, height: +h, primary: primary === 'primary' };
}
export function displays(): Promise<Display[]> {
  return new Promise((resolve) => {
    const child = helper(true),
      items: Display[] = [];
    const timer = setTimeout(() => child.kill(), 6000);
    child.on('error', () => resolve([]));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const d = monitor(line);
      if (d) items.push(d);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? items.sort((a, b) => Number(b.primary) - Number(a.primary)) : []);
    });
  });
}

export async function openScreen(id: string, locked: () => void, signal: AbortSignal): Promise<Source> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = helper();
    let valid = false,
      closed = false,
      ready = false;
    let waiting: ((data?: Buffer) => void) | undefined;
    const timer = setTimeout(() => close(true), 6000);
    const abort = () => close(false);
    function close(failed: boolean) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      child.kill();
      waiting?.();
      if (!ready) reject(Error('屏幕不可用'));
      else if (failed) locked();
    }
    child.once('close', () => close(true));
    child.once('error', () => close(true));
    child.stdin.on('error', () => close(true));
    signal.addEventListener('abort', abort, { once: true });
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (closed) return;
      if (monitor(line)?.id === id) valid = true;
      if (line === 'ready') {
        if (!valid) return close(true);
        ready = true;
        clearTimeout(timer);
        resolve({
          close: abort,
          capture: async (s) => {
            s.throwIfAborted();
            if (closed || waiting) throw Error('屏幕繁忙');
            return new Promise<Buffer>((ok, fail) => {
              const timeout = setTimeout(() => close(true), 4000);
              waiting = (data) => {
                clearTimeout(timeout);
                waiting = undefined;
                if (s.aborted || !data?.length) fail(Error('截图已取消'));
                else ok(data);
              };
              child.stdin.write(id + '\n');
            });
          },
        });
      } else if (line.startsWith('frame ')) waiting?.(Buffer.from(line.slice(6), 'base64'));
    });
  });
}
