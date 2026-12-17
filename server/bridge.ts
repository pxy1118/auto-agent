import { randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

export type Access = { write: boolean; network: boolean };
export type Policy = Access & { id: string; version: number; goal: string; blocked: boolean };
export type Notice = {
  type: 'consumed' | 'dispatch' | 'result' | 'catalog' | 'withheld';
  tools?: { name: string; description: string }[];
  version: number;
  name?: string;
  callId?: string;
  ok?: boolean;
  detail?: string;
};
export type Control = {
  current(): Policy;
  subscribe(send: () => void): () => void;
  observe(event: Notice): void;
};

// Separate from the SDK's stdin/stdout JSON-RPC. One authenticated worker per pipe.
export class WorkerBridge {
  readonly token = randomUUID();
  readonly path =
    process.platform === 'win32' ? '\\\\.\\pipe\\fish-' + randomUUID() : join(tmpdir(), 'fish-' + randomUUID());
  private server = createServer((socket) => this.connect(socket));
  private socket?: Socket;
  private binding?: { session: string; control: Control; lost(): void };
  private permits = new Map<number, { version: number; id: string }>();
  private ready = Promise.withResolvers<void>();
  async open() {
    this.server.listen(this.path);
    await once(this.server, 'listening');
  }
  async wait(signal: AbortSignal) {
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(24000)]);
    await Promise.race([this.ready.promise, once(deadline, 'abort').then(() => deadline.throwIfAborted())]);
    if (!this.socket) throw Error('DSH 控制连接不可用');
  }
  private send(data: object) {
    this.socket?.write(JSON.stringify(data) + '\n');
  }
  private connect(socket: Socket) {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.once('close', () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.binding?.lost();
    });
    createInterface({ input: socket }).on('line', (line) => {
      try {
        const m = JSON.parse(line);
        if (this.socket !== socket) {
          if (this.socket || m.token !== this.token) return socket.destroy();
          this.socket = socket;
          socket.setTimeout(0);
          this.ready.resolve();
          return;
        }
        const b = this.binding;
        if (!b || m.id !== b.control.current().id) return;
        if (m.type === 'permit') {
          this.permits.set(m.seq, { version: m.version, id: m.id });
          this.update();
        } else if (['consumed', 'dispatch', 'result', 'catalog', 'withheld'].includes(m.type))
          b.control.observe(m);
      } catch {
        socket.destroy();
      }
    });
  }
  private update = () => {
    if (!this.binding) return;
    const p = this.binding.control.current();
    this.send({ type: 'policy', session: this.binding.session, ...p });
    for (const [seq, request] of this.permits) {
      const valid = p.id === request.id && p.version === request.version;
      if (valid && p.blocked) continue;
      this.permits.delete(seq);
      this.send({ type: 'permit', seq, allowed: valid });
    }
  };
  bind(session: string, control: Control, lost: () => void) {
    this.binding = { session, control, lost };
    const unsubscribe = control.subscribe(this.update);
    this.update();
    return () => {
      unsubscribe();
      this.send({ type: 'clear' });
      this.binding = undefined;
      this.permits.clear();
    };
  }
  close() {
    this.socket?.destroy();
    this.server.close();
  }
}
