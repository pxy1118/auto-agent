import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { requestStop, webControlPath } from '../server/service-control.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
try { process.loadEnvFile(new URL('../.env', import.meta.url)); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const port = Number(process.env.AUTO_AGENT_PORT || 8788);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('AUTO_AGENT_PORT 不是有效端口。');

function listening() {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(1500, () => socket.destroy(Error('无法确认端口状态。')));
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error));
  });
}

async function stop() {
  const web = await requestStop(webControlPath(root, port));
  if (web === 'stopped') console.log('本项目网页服务已退出。');
  else if (web !== 'missing') throw Error('网页服务没有确认退出。');
  if (await listening()) {
    throw Error('端口 ' + port + ' 仍有服务，无法确认归属，未强制关闭。旧版请在原终端按 Ctrl+C。');
  }
  if (web === 'missing') console.log('网页服务没有在运行。');
  if (process.platform !== 'win32') return;
  const pipe = '\\\\.\\pipe\\auto-agent-' + createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 20);
  // A shared host owns its lifetime. It declines while any other client is attached.
  for (let attempt = 0; attempt < 10; attempt++) {
    const reply = await requestStop(pipe);
    if (reply === 'missing') return console.log('没有后台模型进程。');
    if (reply === 'stopping') return console.log('后台模型已收到释放请求，正在退出。');
    if (reply !== 'busy') throw Error('后台模型没有确认释放请求。');
    await sleep(150);
  }
  throw Error('其他网页服务仍在使用模型，已保留后台模型。');
}
stop().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
