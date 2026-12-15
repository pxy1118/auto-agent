import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { serveModels } from '../server/resident.js';
import type { InferenceEvent } from '../server/inference.js';

function fixture(id: string, events: InferenceEvent[]) {
  const path = process.platform === 'win32'
    ? '\\\\.\\pipe\\auto-agent-test-' + process.pid + id
    : '/tmp/auto-agent-test-' + process.pid + id + '.sock';
  let launches = 0;
  let stopped = 0;
  const server = serveModels(path, 500, async (_root, signal, publish) => {
    launches++;
    signal.addEventListener('abort', () => stopped++);
    for (const event of events) publish(event);
  });
  function client() {
    const socket = connect(path);
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const read = async () => {
      const line = await lines.next();
      assert.equal(line.done, false);
      return line.value;
    };
    return { socket, read };
  }
  return { server, client, launches: () => launches, stopped: () => stopped };
}

const speech = { service: 'synthesis', loadMs: 300, voiceMs: 50, reused: false } as const;
const acting = { service: 'performance', address: 'http://127.0.0.1:8773', version: 'native-v7-candidate' } as const;

test('网页退出后重连复用已加载模型，拒绝在使用中停止，空闲后只释放一次', { timeout: 5000 }, async () => {
  const pool = fixture('reuse', [speech, acting]);
  await once(pool.server, 'listening');
  const first = pool.client();
  first.socket.write('attach\n');
  assert.deepEqual(JSON.parse(await first.read()), speech);
  first.socket.destroy();
  await once(first.socket, 'close');
  const next = pool.client();
  next.socket.write('attach\n');
  assert.deepEqual(JSON.parse(await next.read()), speech);
  assert.deepEqual(JSON.parse(await next.read()), acting);
  assert.equal(pool.launches(), 1);
  const stop = pool.client();
  stop.socket.write('stop\n');
  assert.equal(await stop.read(), 'busy');
  assert.equal(pool.stopped(), 0);
  const closed = once(pool.server, 'close');
  next.socket.destroy();
  await closed;
  assert.equal(pool.stopped(), 1);
});

test('仅请求停止不会拉起模型', { timeout: 5000 }, async () => {
  const pool = fixture('stop', []);
  await once(pool.server, 'listening');
  const closed = once(pool.server, 'close');
  const stop = pool.client();
  stop.socket.write('stop\n');
  assert.equal(await stop.read(), 'stopping');
  await closed;
  assert.equal(pool.launches(), 0);
});

test('加载失败时保留另一项服务，最后一个网页退出后清除失败状态', { timeout: 5000 }, async () => {
  const failure = { service: 'synthesis', error: '模拟加载失败' } as const;
  const pool = fixture('failure', [failure, acting]);
  await once(pool.server, 'listening');
  const first = pool.client();
  const second = pool.client();
  for (const client of [first, second]) {
    client.socket.write('attach\n');
    assert.deepEqual(JSON.parse(await client.read()), failure);
    assert.deepEqual(JSON.parse(await client.read()), acting);
  }
  first.socket.destroy();
  await once(first.socket, 'close');
  assert.equal(pool.stopped(), 0);
  assert.equal(pool.launches(), 1);
  const closed = once(pool.server, 'close');
  second.socket.destroy();
  await closed;
  assert.equal(pool.stopped(), 1);
});
