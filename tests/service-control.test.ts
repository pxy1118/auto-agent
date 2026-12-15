import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync, rmdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { webControlPath, serveShutdown } from '../server/service-control.js';
import { serveModels } from '../server/resident.js';

const execute = promisify(execFile);
async function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'auto-agent-control-'));
  const server = createServer(socket => socket.end());
  const signal = new AbortController();
  t.after(() => {
    signal.abort();
    if (server.listening) server.close();
    for (const f of ['scripts/stop.mjs', 'server/service-control.ts', '.env']) rmSync(join(root, f), { force: true });
    for (const folder of ['scripts','server','.']) rmdirSync(join(root, folder));
  });
  for (const f of ['scripts/stop.mjs', 'server/service-control.ts']) {
    mkdirSync(join(root, f.split('/')[0]));
    copyFileSync(f, join(root, f));
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  writeFileSync(join(root, '.env'), 'AUTO_AGENT_PORT=' + port);
  const env = { ...process.env };
  delete env.AUTO_AGENT_PORT;
  const run = () => execute(process.execPath, ['scripts/stop.mjs'], { cwd: root, env, timeout: 9000 });
  const attach = async () => {
    const control = serveShutdown(webControlPath(root, port), signal.signal, async () => {
      signal.abort();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    await once(control, 'listening');
  };
  return { root, server, run, attach, port };
}

test('停止脚本保留同端口的其他 Node 服务，项目路径和端口均参与归属验证', async t => {
  const f = await fixture(t);
  assert.notEqual(webControlPath(f.root, f.port), webControlPath(f.root + '-other', f.port));
  assert.notEqual(webControlPath(f.root, f.port), webControlPath(f.root, f.port + 1));
  await assert.rejects(f.run(), /无法确认归属/);
  assert.ok(f.server.listening);
});

test('专属管道请求网页正常退出，重复停止不会启动服务', async t => {
  const f = await fixture(t);
  await f.attach();
  assert.match((await f.run()).stdout, /网页服务已退出/);
  assert.equal(f.server.listening, false);
  assert.match((await f.run()).stdout, /网页服务没有在运行/);
});

test('停止一个网页时保留其他实例使用的模型，最后一个使用者离开后可释放', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async t => {
  const f = await fixture(t);
  const path = '\\\\.\\pipe\\auto-agent-' + createHash('sha256').update((f.root + '\\').toLowerCase()).digest('hex').slice(0,20);
  let stopped = false;
  const pool = serveModels(path, 60000, async (_, signal, publish) => {
    signal.addEventListener('abort', () => { stopped = true; });
    publish({ service:'synthesis', reused:true, loadMs:1, voiceMs:1 });
  });
  await once(pool, 'listening');
  const client = connect(path);
  t.after(() => { client.destroy(); if (pool.listening) pool.close(); });
  client.write('attach\n');
  await once(client, 'data');
  await f.attach();
  await assert.rejects(f.run(), /已保留后台模型/);
  assert.equal(stopped, false);
  assert.equal(f.server.listening, false);
  client.destroy();
  const closed = once(pool, 'close');
  assert.match((await f.run()).stdout, /已收到释放请求/);
  await closed;
  assert.ok(stopped);
});
