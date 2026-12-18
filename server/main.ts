import { createServer } from 'node:http';
import { serveShutdown, webControlPath } from './service-control.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { connectInference } from './resident.js';
import { WebSocket, WebSocketServer } from 'ws';
import {displays} from './screen-source.js';
import { AUDIO_HEADER_BYTES, MIC_FRAME_BYTES, type PlaybackReceipt, type TimedEvent } from '../shared/protocol.js';
import type { AsrInput, AsrOutput } from './asr-worker.js';
import { createBreeze, type Synthesizer } from './breeze.js';
import { Conversation } from './conversation.js';
import { DshModel } from './dsh.js';
import { live2dAssets } from './live2d.js';
import { asrAssets } from './models.js';
import { openCharacter, type CharacterContext } from '../modules/character/context.js';
import { Bge } from '../modules/character/embedding.js';
import { loadCharacterVoice } from '../modules/character/voice.js';
import type { ActingSample } from '../shared/acting.js';
import { ActingWorker } from '../modules/live2d/worker.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const port = Number(process.env.AUTO_AGENT_PORT || 8788);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('AUTO_AGENT_PORT 不是有效端口。');
const address = 'http://127.0.0.1:' + port;
const model = new DshModel();
const avatarAssets = live2dAssets(root);
const shutdown = new AbortController();
let worker: Worker | undefined;
const startupMs: Record<string, number> = {};
function markReady(service: string) {
  if (service in startupMs) return;
  startupMs[service] = Math.round(performance.now());
  console.log('[启动] ' + service + ' 就绪 +' + startupMs[service] + ' ms');
}
let synthesis: Synthesizer | undefined;
let character: CharacterContext | undefined;
let acting: ActingWorker | undefined;
let actingStatus: { state: 'starting' | 'ready' | 'error'; detail?: string } = { state: 'starting' };
let nextSession = 0;
let current: { socket: WebSocket; session: Conversation } | undefined;
type Service = 'recognition' | 'synthesis' | 'model' | 'character';
const status: Record<Service, { state: 'starting' | 'ready' | 'error'; detail?: string }> = {
  recognition: { state: 'starting' }, synthesis: { state: 'starting' }, model: { state: 'starting' },
  character: { state: 'starting' },
};

const staticFiles: Record<string, [string, string]> = {
  '/': ['client/index.html', 'text/html; charset=utf-8'],
  '/style.css': ['client/style.css', 'text/css; charset=utf-8'],
  '/capture.js': ['client/capture.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['dist/client/app.js', 'text/javascript; charset=utf-8'],
  '/sight.js': ['dist/client/sight.js','text/javascript; charset=utf-8'],
  '/memory-panel.js': ['dist/client/memory-panel.js', 'text/javascript; charset=utf-8'],
  '/player.js': ['dist/client/player.js', 'text/javascript; charset=utf-8'],
  '/avatar.js': ['dist/client/avatar.js', 'text/javascript; charset=utf-8'],
  '/audio-route.js': ['dist/client/audio-route.js', 'text/javascript; charset=utf-8'],
  '/speech-envelope.js': ['dist/client/speech-envelope.js', 'text/javascript; charset=utf-8'],
  '/shared/protocol.js': ['dist/shared/protocol.js', 'text/javascript; charset=utf-8'],
};

const server = createServer(async (request, response) => {
  const host = request.headers.host;
  if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) {
    response.writeHead(403).end();
    return;
  }
  const path = (request.url ?? '/').split('?')[0];
  if(path==='/api/displays'&&request.method==='POST'&&sameOrigin(request.headers.origin,host)){
    response.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
    response.end(JSON.stringify(await displays()));return;
  }
  if (path === '/api/memory' && request.method === 'POST' && sameOrigin(request.headers.origin, host)) {
    response.setHeader('Cache-Control', 'no-store');
    if (!character) { response.writeHead(503).end(); return; }
    try {
      const buffers: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 4096) { response.writeHead(413).end(); return; }
        buffers.push(chunk);
      }
      const { op, id, version, text } = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      const store = character.store;
      store.maintain(Date.now());
      if (op === 'recent' || op === 'forget-topic') {
        if (op === 'forget-topic') {
          if (current?.session.working) { response.writeHead(423).end(); return; }
          if (typeof id !== 'string' || !store.forgetRecent(id, version, Date.now())) { response.writeHead(409).end(); return; }
          current?.session.syncProfile();
        }
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        const now = Date.now();
        const notes = store.semantic.all(now);
        response.end(JSON.stringify(store.recent.list(now).map(({ id, topic, at, source, phase, delivery, user, gist, assistant, expires, mentions }) =>
          ({ id, topic, at, source, phase, delivery, user, gist, assistant, expires, mentions, reflection: notes.get(id) }))));
        return;
      }
      if (op !== 'list') {
        if (current?.session.working) { response.writeHead(423).end(); return; }
        const previous = store.all().find(row => row.id === id && row.version === version);
        if (!previous) { response.writeHead(409).end(); return; }
        if (op === 'forget') store.revise(previous);
        else if (op === 'edit' && typeof text === 'string') {
          const content = text.trim();
          store.revise(previous, { kind: previous.kind, origin: 'explicit', content, evidence: content,
            label: previous.kind === 'address' ? '当面称呼' : content.slice(0, 48) });
        } else { response.writeHead(400).end(); return; }
        current?.session.syncProfile();
      }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(store.all().map(({ id, version, kind, origin, content, evidence, updated }) =>
        ({ id, version, kind, origin, content, evidence, updated }))));
    } catch { response.writeHead(400).end(); }
    return;
  }
  if (path === '/api/health' && request.method === 'GET') {
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ status, startupMs, performance: actingStatus, memory:character?.cognition?.status()??{enabled:false}, model: model.model, provider: model.provider, busy: !!current,
      finalRecognition: 'fun-asr-nano', voice: synthesis ? 'da_fei_yu' : undefined }));
    return;
  }
  if (path === '/api/model-check' && request.method === 'POST' && sameOrigin(request.headers.origin, host)) {
    await checkModel();
    response.writeHead(204).end();
    return;
  }
  if (request.method === 'GET' && path.startsWith('/live2d/') && avatarAssets(path, response)) return;
  const route = staticFiles[path];
  if (request.method !== 'GET' || !route) {
    response.writeHead(404).end();
    return;
  }
  const [file, contentType] = route;
  try {
    const content = await readFile(resolve(root, file));
    response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff' });
    response.end(content);
  } catch {
    response.writeHead(404).end();
  }
});

function sameOrigin(origin: string | undefined, host: string | undefined) {
  return (host === '127.0.0.1:' + port || host === 'localhost:' + port) && origin === 'http://' + host;
}

const sockets = new WebSocketServer({ noServer: true, maxPayload: 32_768, perMessageDeflate: false });
server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/realtime' || !sameOrigin(request.headers.origin, request.headers.host)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  sockets.handleUpgrade(request, socket, head, connection => sockets.emit('connection', connection));
});

function receipt(value: Record<string, unknown>): PlaybackReceipt | undefined {
  const count = (field: unknown) => typeof field === 'number' && Number.isSafeInteger(field) && field >= 0;
  if (value.type === 'playback' && count(value.turnId) && count(value.generation) && count(value.sentenceId) &&
      count(value.playedSamples) && ['started', 'progress', 'finished', 'stopped', 'underrun','held','resumed'].includes(String(value.phase))) {
    return value as PlaybackReceipt;
  }
}

function actingSample(value: Record<string, unknown>): ActingSample | undefined {
  const nativePoseSize = 38;
  const count = (field: unknown) => typeof field === 'number' && Number.isSafeInteger(field) && field >= 0;
  const time = (field: unknown): field is number => typeof field === 'number' && Number.isFinite(field) && field >= 0 && field <= 86_400_000;
  const vector = (field: unknown, size: number) => Array.isArray(field) && field.length === size &&
    field.every(number => typeof number === 'number' && Number.isFinite(number));
  if (value.reach !== undefined) {
    const reach = value.reach as Partial<ActingSample['reach']>;
    if (!reach || !time(reach.elapsedMs) || !time(reach.durationMs) ||
        reach.durationMs < 400 || reach.durationMs > 15000 || reach.elapsedMs > reach.durationMs) return;
  }
  if (value.type !== 'avatar.sample' || !count(value.turnId) || !count(value.generation) || !count(value.sentenceId) ||
      !count(value.clause) || !time(value.audioMs) || !time(value.motionMs) || !time(value.committedMs) ||
      !vector(value.affect, 64) || !vector(value.values, nativePoseSize) || !Array.isArray(value.history) ||
      value.history.length > 20 || !value.history.every(frame => vector(frame, nativePoseSize)) ||
      !value.planner || typeof value.planner !== 'object' || Array.isArray(value.planner)) return;
  return value as ActingSample;
}

function postAsr(message: AsrInput) {
  worker?.postMessage(message, message.type === 'frame' ? [message.pcm] : []);
}

function voiceSynthesizer() {
  if (worker && status.recognition.state === 'ready' && status.synthesis.state === 'ready') return synthesis;
}

sockets.on('connection', socket => {
  let session: Conversation | undefined;
  let frameBudget = 150;
  let previousFrame = performance.now();
  const send = (event: TimedEvent) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
  };
  const release = () => {
    session?.end();
    session = undefined;
    if (current?.socket === socket) {
      current = undefined;
      postAsr({ type: 'reset', session: 0 });
    }
  };
  socket.on('close', release);
  socket.on('error', release);
  socket.on('message', (data, binary) => {
    if (!Buffer.isBuffer(data)) return;
    if (binary) {
      if (!session?.voice || (data.length !== MIC_FRAME_BYTES && data.length !== MIC_FRAME_BYTES * 2)) return;
      const at = performance.now();
      frameBudget = Math.min(150, frameBudget + (at - previousFrame) * 0.059);
      previousFrame = at;
      if (--frameBudget < 0) {
        socket.close(1008, 'microphone rate');
        return;
      }
      const pcm = new ArrayBuffer(data.length);
      new Uint8Array(pcm).set(data);
      postAsr({ type: 'frame', session: session.session, pcm, receivedAt: session.now() });
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(data.toString());
      if (!message || typeof message !== 'object') return;
    } catch { return; }
    if (message.type === 'stop') {
      release();
      socket.close(1000);
      return;
    }
    if (message.type === 'start' && !session) {
      const voice = message.voice !== false;
      const required: Service[] = voice ? ['recognition', 'synthesis', 'model', 'character'] : ['model', 'character'];
      const unavailable = required.map(service => status[service]).find(info => info.state !== 'ready');
      const synth = voice ? voiceSynthesizer() : undefined;
      if (current || unavailable || !character || (voice && !synth)) {
        send({ type: 'error', fatal: true, message: current
          ? '已有一个正在通话的页面。'
          : unavailable?.detail || '本机服务正在准备，请稍候。', at: 0 });
        socket.close(1013);
        return;
      }
      const id = ++nextSession;
      const mode = message.mode === 'single' || message.mode === 'native' ? message.mode : 'auto';
      session = new Conversation(id, mode,
        model, synth, character, { publish: send }, postAsr, (line, seq, pcm) => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (socket.bufferedAmount > 768_000) {
            socket.close(1011, 'audio backlog');
            return;
          }
          const frame = Buffer.allocUnsafe(AUDIO_HEADER_BYTES + pcm.length);
          frame.writeUInt32LE(line.turnId, 0);
          frame.writeUInt32LE(line.generation, 4);
          frame.writeUInt32LE(line.sentenceId, 8);
          frame.writeUInt32LE(seq, 12);
          pcm.copy(frame, AUDIO_HEADER_BYTES);
          socket.send(frame, { binary: true });
        }, acting);
      current = { socket, session };
      session.setPreview(message.preview!==false);
      if (voice) postAsr({ type: 'reset', session: id });
      session.start(message.temporary === true);
      return;
    }
    if (!session) return;
    if(message.type==='sight.set'){session.configureSight(message.settings);return;}
    if (message.type === 'avatar.state') {
      session.avatarState(message.state, message.turnId, message.generation);
      return;
    }
    if (message.type==='preview' && typeof message.enabled==='boolean') { session.setPreview(message.enabled); return; }
    if (message.type==='task.read' && typeof message.id==='string') { session.taskRead(message.id); return; }
    if (message.type === 'voice' && typeof message.enabled === 'boolean') {
      const synth = message.enabled ? voiceSynthesizer() : undefined;
      session.setVoice(synth);
      const at = Math.round(session.now());
      send({ type: 'session.voice', requested: message.enabled, enabled: session.voice, at });
      if (message.enabled && !synth) send({ type: 'error', message: '语音暂不可用，请查看运行状态。', at });
      return;
    }
    if (message.type === 'user.text' && typeof message.text === 'string') {
      session.submit(message.text);
      return;
    }
    if (message.type === 'task.cancel' && typeof message.id === 'string') {
      session.cancelTask(message.id);
      return;
    }
    if (message.type === 'dsh.answer' && typeof message.id === 'string') {
      session.answerDsh(message.id, message.answer);
      return;
    }
    const ack = receipt(message);
    if (ack) session.receipt(ack);
    else if (message.type === 'avatar.sample') {
      const state = actingSample(message);
      if (state) session.act(state);
    }
  });
});

const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
async function startAsr() {
  try {
    const assets = await asrAssets(root, shutdown.signal);
    worker = new Worker(new URL('./asr-worker.js', import.meta.url), { workerData: assets });
    const failed = (message: string) => {
      status.recognition = { state: 'error', detail: message };
      console.error(message);
      current?.session.voiceUnavailable('识别服务已断开，可以继续打字。后台任务不受影响。', false);
    };
    worker.on('message', (message: AsrOutput) => {
      if (message.type === 'ready') {
        status.recognition = { state: 'ready' };
        markReady('recognition');
      }
      else if (message.type === 'error') failed(message.message || '中文识别加载失败。');
      else if (message.type === 'heard') current?.session.heardPrefix(message.session,message.id,message.text);
      else if (message.type === 'resumed') current?.session.resume(message.session, message.segment);
      else if (message.type === 'observation' || message.type === 'final') current?.session.observe(message);
    });
    worker.on('error', error => failed('识别工作线程出错。' + detail(error)));
    worker.on('exit', code => { if (!shutdown.signal.aborted && code !== 0) failed('识别工作线程已退出。'); });
  } catch (error) {
    status.recognition = { state: 'error', detail: detail(error) };
    console.error(detail(error));
  }
}

let readyModel = false;
let probing: Promise<void> | undefined;
function checkModel() {
  probing ??= (async () => {
    status.model = { state: 'starting' };
    try {
      if (!readyModel) {
        await model.open();
        readyModel = true;
      }
      await model.probe(AbortSignal.any([shutdown.signal, AbortSignal.timeout(12_000)]));
      status.model = { state: 'ready' };
      markReady('model');
    } catch (error) {
      status.model = { state: 'error', detail: detail(error) };
      console.error('[DSH] ' + detail(error));
    }
  })().finally(() => { probing = undefined; });
  return probing;
}

async function startModels() {
  try {
    const voice = await loadCharacterVoice(root).catch(error => {
      status.synthesis = { state: 'error', detail: detail(error) };
      console.error(detail(error));
    });
    await connectInference(shutdown.signal, event => {
      if (shutdown.signal.aborted) return;
      if ('error' in event) {
        const failure = { state: 'error' as const, detail: event.error };
        if (event.service === 'synthesis') {
          synthesis = undefined;
          status.synthesis = failure;
          current?.session.voiceUnavailable('合成服务已断开，已切换到文字。', true);
        } else {
          acting = undefined;
          current?.session.setActing(undefined);
          actingStatus = failure;
        }
        console.error(event.error);
      } else if (event.service === 'performance') {
        acting = new ActingWorker(event.address, event.version);
        current?.session.setActing(acting);
        const label = process.env.AUTO_AGENT_SEMANTIC_ACTING === '0' ? 'V8 身体联动' : 'V9 语义编排';
        actingStatus = { state: 'ready', detail: label + ' · ' + acting.version };
        markReady('performance');
      } else if (voice) {
        synthesis = createBreeze(voice);
        status.synthesis = { state: 'ready' };
        console.log(event.reused ? '[Breeze] 复用已启动的语音服务。'
          : '[Breeze] 后台首次加载 ' + event.loadMs + ' ms，音色预热 ' + event.voiceMs + ' ms');
        markReady('synthesis');
      }
    });
  } catch (error) {
    if (shutdown.signal.aborted) return;
    actingStatus = status.synthesis = { state: 'error', detail: detail(error) };
    acting = undefined;
    synthesis = undefined;
    current?.session.setActing(undefined);
    current?.session.voiceUnavailable('语音服务不可用，已切换到文字。', true);
    console.error(detail(error));
  }
}

function startCharacter() {
  try {
    character = openCharacter(root, (user, labels, signal) => model.tagMemory(user, labels, signal),
      process.env.AUTO_AGENT_COGNITION === '0' ? undefined : {
        model: model.memoryDecision.bind(model),
        encoder: Bge.open(resolve(root, 'models', 'bge-small-zh-v1.5')).catch(() => {
          console.warn('[记忆] 向量模型未就绪，可运行 npm run memory:model。');
          return undefined;
        }),
      });
    const cleanup = setInterval(() => {
      try { character?.store.maintain(Date.now()); }
      catch { console.warn('[大肥鱼记忆] 稍后重试清理。'); }
    }, 15*60_000);
    cleanup.unref();
    shutdown.signal.addEventListener('abort',()=>clearInterval(cleanup),{once:true});
    status.character = { state: 'ready' };
    markReady('character');
  } catch (error) {
    status.character = { state: 'error', detail: '无法打开大肥鱼的本机人格与记忆。' + detail(error) };
    console.error('[大肥鱼记忆] ' + detail(error));
  }
}

server.on('error', error => {
  console.error('本机语音网页启动失败。' + detail(error));
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  serveShutdown(webControlPath(root, port), shutdown.signal, stop);
  console.log('中文实时语音对话  ' + address);
  startCharacter();
  void Promise.all([startAsr(), startModels(), checkModel()]);
});

async function stop() {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  current?.session.end();
  for (const socket of sockets.clients) socket.terminate();
  character?.close();
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await Promise.allSettled([closed, worker?.terminate(), model.close()]);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
