import { MAX_TEXT_LENGTH, type ClientMessage, type Mode, type TimedEvent, type TurnKey, type WebSource } from '../shared/protocol.js';
import type { DshAnswer, DshPrompt } from '../shared/dsh.js';
import { AudioRouteController, microphoneOptions, type AudioRoute } from './audio-route.js';
import { showAvatar } from './avatar.js';
import { Player } from './player.js';
import { mountMemoryPanel } from './memory-panel.js';
import {mountSight} from './sight.js';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const workspace = element('workspace');
const start = element<HTMLButtonElement>('start');
const end = element<HTMLButtonElement>('end');
const retry = element<HTMLButtonElement>('retry');
const download = element<HTMLButtonElement>('download');
const downloadAudio = element<HTMLButtonElement>('download-audio');
const record = element<HTMLInputElement>('record');
const mode = element<HTMLSelectElement>('mode');
const phase = element('phase');
const error = element('error');
const history = element('history');
const messages = element('messages');
const empty = element('empty');
const partial = element('partial');
const visual = element('visual');
const captureLabel = element('capture');
const transcript = element('transcript');
const transcriptPhase = element('transcript-phase');
const transcriptToggle = element<HTMLButtonElement>('transcript-toggle');
const settings = element<HTMLDialogElement>('settings');
const preview=element<HTMLInputElement>('preview');
const temporary=element<HTMLInputElement>('temporary');
preview.checked=localStorage.getItem('fish.preview')!=='off';
preview.onchange=()=>{
  localStorage.setItem('fish.preview',preview.checked?'on':'off');
  call?.send({type:'preview',enabled:preview.checked});
};
const composer = element<HTMLFormElement>('composer');
const input = element<HTMLTextAreaElement>('message');
const sendButton = element<HTMLButtonElement>('send');
input.maxLength = MAX_TEXT_LENGTH;

function updateModeLabel() {
  const selected = mode.selectedOptions[0];
  element('mode-label').textContent = selected.dataset.label ?? selected.text;
  mode.title = mode.disabled ? '结束对话后可切换回复模式' : selected.text;
}
mode.onchange = updateModeLabel;
updateModeLabel();

type ServiceStatus = { state: 'starting' | 'ready' | 'error'; detail?: string };
type Health = {
  memory?: { enabled: boolean; vector?: boolean; pending?: number; latest?: string };
  status: Record<'recognition' | 'synthesis' | 'model' | 'character', ServiceStatus>;
  performance?: ServiceStatus;
  model: string;
  busy: boolean;
};
type Microphone = {
  stream?: MediaStream;
  capture?: AudioWorkletNode;
  mute?: GainNode;
  routing?: AudioRouteController;
  route?: AudioRoute;
  ready: boolean;
  requested: boolean;
  enabled: boolean;
};
type Call = {
  socket: WebSocket;
  send: (message: ClientMessage) => boolean;
  active: boolean;
  key?: TurnKey;
  pendingText?: string;
  pendingSight?:import('../shared/sight.js').SightSettings;
  audio?: AudioContext;
  captureModule?: Promise<void>;
  player?: Player;
  microphone?: Microphone;
  recording?: ArrayBuffer[];
};
type TranscriptTurn = {
  task?: HTMLElement;
  result?: HTMLDetailsElement;
  row: HTMLElement;
  reply?: HTMLElement;
  sources?: HTMLUListElement;
  userEnded: number;
  started?: number;
  stopped?: number;
  heldAt?: number;
  onset?: number;
};

const trace: TimedEvent[] = [];
const previews = { started: 0, reused: 0, discarded: 0, failed: 0 };
const routes: (AudioRoute & { at: number })[] = [];
const lines = new Map<string, { text: string; samples?: number }>();
const turns = new Map<number, TranscriptTurn>();
const dshPrompts = new Map<string, HTMLFormElement>();
const lineId = (event: { generation: number; sentenceId: number }) => event.generation + ':' + event.sentenceId;
const milliseconds = (value: number) => Math.max(0, Math.round(value)) + ' ms';
let call: Call | undefined;
let health: Health | undefined;
let retrying = false;
let followHistory = true;
let recording: ArrayBuffer[] = [];

const avatar = showAvatar(visual, () => call?.player?.avatarFrame(), sample => call?.send(sample));

function showError(message = '') {
  error.textContent = message;
  error.hidden = !message;
}

function showPhase(text: string, state = 'idle') {
  if (phase.textContent !== text) phase.textContent = transcriptPhase.textContent = text;
  visual.dataset.state = state;
  transcriptPhase.hidden = state === 'idle';
}

function textReady() {
  return health?.status.model.state === 'ready' && health.status.character.state === 'ready';
}

function voiceReady() {
  return textReady() && health?.status.recognition.state === 'ready' && health.status.synthesis.state === 'ready';
}

function restingPhase() {
  if (call?.key) return;
  const mic = call?.microphone;
  if (mic?.enabled) {
    showPhase(mic.route?.listening ? '正在听' : '等待麦克风', 'listening');
  } else if (mic) {
    showPhase('正在开启麦克风', 'connecting');
  } else if (call) {
    showPhase(call.active ? '可以发消息' : '正在连接', call.active ? 'idle' : 'connecting');
  } else if (textReady()) {
    showPhase(health?.busy ? '另一页面正在对话' : voiceReady() ? '今天想聊点什么？' : '可以发消息');
  } else {
    const failed = (['model', 'character'] as const).some(service => health?.status[service].state === 'error');
    showPhase(failed ? '暂时无法开始对话' : health ? '正在连接' : '等待本机服务');
  }
}

function controls() {
  const mic = call?.microphone;
  const occupied = !call && !!health?.busy;
  start.disabled = mic ? mic.requested && !mic.enabled : occupied || !voiceReady();
  start.dataset.state = mic?.enabled ? 'on' : mic ? 'opening' : 'off';
  start.setAttribute('aria-label', mic?.enabled ? '关闭麦克风' : mic ? '取消开启麦克风' : '开始对话');
  start.title = mic?.enabled ? '关闭麦克风' : mic ? '正在开启麦克风' :
    occupied ? '另一页面正在对话' : !voiceReady() ? '语音暂不可用，请在设置中查看运行状态' : '开启麦克风';
  element('voice-label').textContent = mic?.enabled ? '关闭麦克风' : mic ? '开启中' : '语音';
  end.hidden = !call;
  retry.hidden = !!call || health?.status.model.state !== 'error';
  retry.disabled = retrying;
  temporary.disabled = !!call;
  if (mode.disabled !== !!call) {
    mode.disabled = !!call;
    updateModeLabel();
  }
  record.disabled = !!call;
  sendButton.disabled = !input.value.trim() || !!call?.pendingText || (call ? !call.active : occupied || !textReady());
}

async function checkHealth() {
  const services = element('services');
  let state = 'error';
  try {
    const response = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(3500) });
    if (!response.ok) throw Error();
    health = await response.json() as Health;
    const memory = health.memory;
    element('memory-status').textContent = memory?.enabled ?
      ['V13 智能记忆', memory.vector ? '本地语义检索' : '按近期和重要度检索', memory.pending ? '正在整理' : memory.latest].join(' · ') :
      '本地规则记忆';
    const names = { recognition: 'Fun-ASR-Nano', synthesis: '大肥鱼 · Breeze TTS 2', model: health.model, character: '大肥鱼' };
    const states = Object.entries(health.status) as [keyof Health['status'], ServiceStatus][];
    for (const [service, status] of states) {
      const label = element(service);
      label.textContent = status.state === 'ready' ? names[service] : status.state === 'error' ? '不可用' : '准备中';
      label.title = status.detail ?? '';
    }
    const performanceState = health.performance;
    const performanceLabel = element('performance');
    performanceLabel.textContent = performanceState?.state === 'ready' ? 'Auto Live2D' :
      performanceState?.state === 'error' ? '不可用' : '准备中';
    performanceLabel.title = performanceState?.detail ?? '';
    state = textReady() ? 'ready' : states.some(([, status]) => status.state === 'error') ? 'error' : 'starting';
    services.textContent = voiceReady() ? '在线' : textReady() ? '文字可用' : state === 'error' ? '离线' : '连接中';
  } catch {
    health = undefined;
    services.textContent = '未连接';
  } finally {
    services.parentElement!.dataset.state = state;
    restingPhase();
    controls();
    const starting = health && (Object.values(health.status).some(s => s.state === 'starting')
      || health.performance?.state === 'starting');
    window.setTimeout(() => void checkHealth(), starting ? 350 : 2500);
  }
}

function scrollHistory(force = false) {
  if (!transcript.hidden && (force || followHistory)) history.scrollTop = history.scrollHeight;
}

function toggleTranscript(open: boolean, restoreFocus = false) {
  if (open === !transcript.hidden) return;
  transcript.hidden = !open;
  workspace.dataset.transcript = open ? 'open' : 'closed';
  transcriptToggle.setAttribute('aria-expanded', String(open));
  if (input.value) resizeInput();
  if (open) {
    followHistory = true;
    scrollHistory(true);
  } else if (restoreFocus) transcriptToggle.focus();
}

history.onscroll = () => {
  followHistory = history.scrollHeight - history.clientHeight - history.scrollTop < 48;
};
// The keyboard and multiline drafts can shrink the viewport without a new message.
new ResizeObserver(() => scrollHistory()).observe(history);
transcriptToggle.onclick = () => toggleTranscript(transcript.hidden);
element('transcript-close').onclick = () => toggleTranscript(false, true);
element('settings-toggle').onclick = () => settings.showModal();
mountMemoryPanel(settings);
const sight=mountSight(config=>{
  const current=call??(config?openCall():undefined);
  if(!current)return;
  if(current.active)current.send({type:'sight.set',settings:config});
  else current.pendingSight=config;
});
element('memory-toggle').onclick = () => {
  element<HTMLDetailsElement>('memories').open = true;
  settings.showModal();
  element('memory-filter').focus();
};
settings.onclick = event => { if (event.target === settings) settings.close(); };
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented && !settings.open && !transcript.hidden) {
    toggleTranscript(false, transcript.contains(document.activeElement));
  }
});

function appendMessage(row: HTMLElement, role: 'user' | 'assistant', text: string) {
  const item = document.createElement('div');
  item.className = 'message ' + role;
  const label = document.createElement('span');
  label.className = 'message-label';
  label.textContent = role === 'user' ? '你' : '大肥鱼';
  const body = document.createElement('p');
  body.className = 'message-text';
  body.textContent = text;
  item.append(label, body);
  row.append(item);
  return body;
}

function appendReply(turn: TranscriptTurn | undefined, text: string, spoken = false) {
  if (!turn) return;
  if (turn.reply) {
    const previous = turn.reply.textContent ?? '';
    const space = spoken && /[a-z]$/i.test(previous) && /^[a-z]/i.test(text) ? ' ' : '';
    turn.reply.textContent = previous + space + text;
  } else {
    turn.reply = appendMessage(turn.row, 'assistant', text);
    if (turn.sources) turn.reply.after(turn.sources);
  }
  scrollHistory();
}

function showSources(turn: TranscriptTurn, sources: WebSource[]) {
  const list = document.createElement('ul');
  list.className = 'message-sources';
  list.setAttribute('aria-label', '查询来源');
  for (const source of sources) {
    if (!/^https?:\/\//iu.test(source.url)) continue;
    const row = document.createElement('li');
    const link = document.createElement('a');
    link.href = source.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = source.title;
    row.append(link);
    list.append(row);
  }
  if (!list.childElementCount) return;
  turn.sources?.remove();
  turn.sources = list;
  if (turn.reply) turn.reply.after(list);
  else turn.row.append(list);
  scrollHistory();
}

function showTaskResult(turn: TranscriptTurn, text: string) {
  if(turn.result){turn.result.querySelector('pre')!.textContent=text;return turn.result;}
  const result = turn.result = document.createElement('details');
  result.className = 'dsh-result';
  const title = document.createElement('summary');
  title.textContent = 'DSH 任务结果';
  const body = document.createElement('pre');
  body.textContent = text;
  result.append(title, body);
  turn.row.append(result);
  return result;
}

function showDshPrompt(current: Call, turn: TranscriptTurn, prompt: DshPrompt) {
  const form = document.createElement('form');
  form.className = 'dsh-prompt';
  const title = document.createElement('strong');
  title.textContent = prompt.kind === 'approval' ? `允许 DSH 使用 ${prompt.tool}？` : 'DSH 有个问题';
  form.append(title);
  const detail = (text?: string) => {
    const block = document.createElement('pre');
    if (!text) block.hidden = true;
    else block.textContent = text;
    return block;
  };
  if (prompt.kind === 'approval') form.append(detail(prompt.detail));
  else for (const [index, question] of prompt.questions.entries()) {
    const group = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = question.question;
    group.append(legend, detail(question.detail));
    for (const option of question.options) {
      const label = document.createElement('label');
      const control = document.createElement('input');
      control.type = question.multiSelect ? 'checkbox' : 'radio';
      control.name = `selected-${index}`;
      control.value = option.label;
      label.append(control, ' ' + option.label + (option.description ? ' · ' + option.description : ''));
      group.append(label);
    }
    if (question.allowCustom) {
      const custom = document.createElement('input');
      custom.name = `custom-${index}`;
      custom.placeholder = question.options.length ? '其他回答' : '输入回答';
      custom.setAttribute('aria-label', custom.placeholder);
      custom.maxLength = 2000;
      group.append(custom);
    }
    form.append(group);
  }
  const buttons = document.createElement('div');
  buttons.className = 'dsh-prompt-buttons';
  for (const [name, label] of [['accept', prompt.kind === 'approval' ? '允许这一次' : '提交回答'], ['cancel', prompt.kind === 'approval' ? '拒绝' : '取消']]) {
    const button = document.createElement('button');
    button.type = 'submit';
    button.className = 'secondary';
    button.value = name;
    button.textContent = label;
    buttons.append(button);
  }
  const validation = document.createElement('p');
  validation.setAttribute('role', 'status');
  form.append(buttons, validation);
  form.onsubmit = event => {
    event.preventDefault();
    const accepted = (event.submitter as HTMLButtonElement | null)?.value === 'accept';
    let answer: DshAnswer;
    if (prompt.kind === 'approval') answer = { approved: accepted };
    else if (!accepted) answer = { cancelled: true };
    else {
      const values = new FormData(form);
      const answers = prompt.questions.map((question, index) => {
        const custom = String(values.get(`custom-${index}`) || '').trim();
        const selected = custom && !question.multiSelect ? [] : values.getAll(`selected-${index}`).map(String);
        return { id: question.id, selected, ...(custom ? { custom } : {}) };
      });
      if (answers.some(item => !item.selected.length && !item.custom)) {
        validation.textContent = '请逐项回答。';
        return;
      }
      answer = { answers };
    }
    if (current.send({ type: 'dsh.answer', id: prompt.id, answer })) {
      for (const button of buttons.querySelectorAll('button')) button.disabled = true;
    }
  };
  dshPrompts.set(prompt.id, form);
  turn.row.append(form);
  toggleTranscript(true);
  scrollHistory(true);
}

function closeDshPrompts() {
  for (const form of dshPrompts.values()) form.remove();
  dshPrompts.clear();
}

function markInterruption(turn: TranscriptTurn | undefined, text: string) {
  if (!turn) return;
  const item = document.createElement('p');
  item.className = 'message interrupted';
  item.textContent = text;
  turn.row.append(item);
  scrollHistory();
}

function audioRouteChanged(current: Call, mic: Microphone, route: AudioRoute) {
  if (call !== current || current.microphone !== mic) return;
  mic.route = route;
  if (!current.active) return;
  const last = routes.at(-1);
  if (!last || last.microphone !== route.microphone || last.speaker !== route.speaker ||
      last.echoCancellation !== route.echoCancellation || last.listening !== route.listening) {
    routes.push({ ...route, at: Math.round(performance.now()) });
    if (routes.length > 64) routes.shift();
  }
  element('device-in').textContent = route.microphone;
  element('device-out').textContent = route.speaker;
  captureLabel.textContent = !route.listening ? '等待麦克风重连' : route.echoCancellation ? '麦克风开启 · 回声消除' : '麦克风开启';
  restingPhase();
}

function resetSession(current: Call) {
  trace.length = 0;
  routes.length = 0;
  lines.clear();
  closeDshPrompts();
  turns.clear();
  messages.replaceChildren();
  messages.removeAttribute('aria-busy');
  empty.hidden = false;
  partial.hidden = true;
  download.disabled = true;
  downloadAudio.disabled = true;
  recording = current.recording ?? [];
  previews.started = previews.reused = previews.discarded = previews.failed = 0;
  element('preview-stats').textContent = '—';
  element('latency-first').textContent = element('latency-stop').textContent = '—';
}

function requestVoice(current: Call) {
  const mic = current.microphone;
  if (!current.active || !mic?.ready || mic.requested) return;
  mic.requested = current.send({ type: 'voice', enabled: true });
  controls();
}

function eventReceived(current: Call, event: TimedEvent) {
  if(event.type==='sight.status'){sight.status(event);return;}
  if(event.type==='sight.reaction'){void avatar.then(a=>{if(call===current)a?.receive(event)});return;}
  if (event.type === 'session.ready') resetSession(current);
  trace.push(event);
  if (trace.length > 24_000) trace.shift();
  if (event.type.startsWith('avatar.') || ['listening.state','session.ready', 'session.ended', 'turn.confirmed', 'turn.stop',
    'turn.done', 'sentence.ready', 'audio.end'].includes(event.type)) {
    void avatar.then(renderer => {
      if (event.type === 'avatar.appearance' && call !== current) return;
      renderer?.receive(event);
      if (event.type === 'session.ready' || event.type === 'avatar.appearance') {
        current.send({ type: 'avatar.state', state: renderer?.look() ?? null,
          ...(event.type === 'avatar.appearance' ? { turnId:event.turnId, generation:event.generation } : {}) });
      }
    }).catch(error => console.warn('[Live2D]', error));
  }
  switch (event.type) {
    case 'session.ready':
      current.active = true;
      if(current.pendingSight){current.send({type:'sight.set',settings:current.pendingSight});current.pendingSight=undefined;}
      if (current.microphone?.route) audioRouteChanged(current, current.microphone, current.microphone.route);
      requestVoice(current);
      if (current.pendingText) current.send({ type: 'user.text', text: current.pendingText });
      restingPhase();
      controls();
      break;
    case 'session.voice': {
      const mic = current.microphone;
      if (event.failure) {
        releaseMicrophone(current);
        showError(event.failure);
        toggleTranscript(true);
        restingPhase();
        controls();
        break;
      }
      if (!event.requested || !mic?.requested) break;
      if (event.enabled) mic.enabled = true;
      else releaseMicrophone(current);
      restingPhase();
      controls();
      break;
    }
    case 'preview.state': {
      previews[event.state]++;
      const extra = previews.discarded + previews.failed;
      element('preview-stats').textContent =
        '复用 ' + previews.reused + ' / ' + previews.started + '，额外 ' + extra + ' 次';
      break;
    }
    case 'speech.duck':
    case 'speech.hold':
    case 'speech.resume':
      current.player?.control(event,event.type);
      if (event.type === 'speech.resume' && current.key?.generation === event.generation) {
        const turn = turns.get(event.turnId);
        if (turn) turn.heldAt = undefined;
        if (turn?.started !== undefined) showPhase('正在说话','speaking');
        else showPhase('正在想','thinking');
      }
      break;
    case 'speech.retract':
      if(current.key?.generation===event.generation)current.player?.select(event);
      break;
    case 'speech.cancel':
      current.player?.stop(event);
      break;
    case 'speech.fallback':
      void avatar.then(renderer => renderer?.receive({ ...event, type: 'turn.stop', reason: 'error' }));
      for (const id of lines.keys()) if (id.startsWith(event.generation + ':')) lines.delete(id);
      markInterruption(turns.get(event.turnId), event.playedMs
        ? '语音已播约 ' + (event.playedMs / 1000).toFixed(1) + ' 秒，未播完的句子已转为文字'
        : '语音不可用，已转为文字');
      toggleTranscript(true);
      break;
    case 'speech.prefix':
      appendReply(turns.get(event.turnId),event.text+'…',true);
      break;
    case 'listening.state':
      if (event.state==='listening'||event.state==='hesitating') showPhase(event.state==='listening'?'正在听':'等你说完','listening');
      else if(event.state==='idle' && !current.key)restingPhase();
      break;
    case 'user.partial':
      if (!current.microphone?.enabled) break;
      partial.textContent = event.text;
      partial.hidden = !event.text;
      scrollHistory();
      break;
    case 'user.ignored':
      partial.hidden = true;
      break;
    case 'memory.updated': {
      const receipt=document.createElement('div');
      receipt.className='task-state';
      receipt.textContent={saved:'长期记忆已保存',changed:'长期记忆已更新',forgotten:'记忆已删除'}[event.memory];
      turns.get(event.turnId)?.row.append(receipt);
      break;
    }
    case 'turn.confirmed': {
      current.key = { turnId: event.turnId, generation: event.generation };
      current.player?.select(current.key);
      const row = document.createElement('div');
      row.className = 'exchange';
      if(event.text)appendMessage(row, 'user', event.text);
      if (event.memory) {
        const receipt = document.createElement('div');
        receipt.className = 'task-state';
        receipt.setAttribute('role', 'status');
        receipt.textContent = { saved: '长期记忆已保存', changed: '长期记忆已更新', forgotten: '记忆已删除' }[event.memory];
        row.append(receipt);
      }
      turns.set(event.turnId, { userEnded: event.endOfSpeechAt, row });
      empty.hidden = partial.hidden = true;
      messages.append(row);
      scrollHistory(true);
      if (event.source === 'text') {
        if (input.value.trim() === current.pendingText) input.value = '';
        current.pendingText = undefined;
        resizeInput();
        controls();
      }
      showError();
      showPhase('正在想', 'thinking');
      break;
    }
    case 'task.announcement': {
      const turn = turns.get(event.turnId);
      if (turn) {
        const note = document.createElement('div');
        note.className = 'task-state';
        note.textContent = '后台任务简报';
        turn.row.append(note);
      }
      break;
    }
    case 'thought.tools':
      if (current.key?.generation !== event.generation) break;
      if (event.tools.includes('web_search')) showPhase('正在查资料', 'thinking');
      else if (event.tools.includes('dsh_agent')) showPhase('正在启动 DSH 任务', 'thinking');
      break;
    case 'dsh.tool':
      if (current.key?.generation === event.generation) showPhase(`DSH 正在使用 ${event.name}`, 'thinking');
      break;
    case 'task.state': {
      const turn = turns.get(event.turnId);
      if (!turn) break;
      if (!turn.task) {
        turn.task = document.createElement('div');
        turn.task.className = 'task-state';
        turn.task.setAttribute('role', 'status');
        turn.row.append(turn.task);
      }
      turn.task.textContent = event.message;
      const running = event.state === 'running' || event.state === 'waiting';
      if (running) {
        const cancel = document.createElement('button');
        cancel.className = 'secondary';
        cancel.type = 'button';
        cancel.textContent = '取消任务';
        cancel.onclick = () => {
          if (current.send({ type: 'task.cancel', id: event.id })) cancel.disabled = true;
        };
        turn.task.append(cancel);
      }
      if (event.result) {
        const details=showTaskResult(turn, event.result);
        details.ontoggle=()=>{if(details.open)current.send({type:'task.read',id:event.id});};
      }
      if (event.sources?.length) showSources(turn, event.sources);
      if (event.state === 'cancelled') toggleTranscript(true);
      scrollHistory();
      break;
    }
    case 'dsh.prompt': {
      const turn = turns.get(event.turnId);
      if (turn && (event.taskId || current.key?.generation === event.generation)) {
        showDshPrompt(current, turn, event.prompt);
        if (current.key?.generation === event.generation) showPhase('DSH 等待你的确认', 'thinking');
      }
      break;
    }
    case 'dsh.prompt.closed':
      dshPrompts.get(event.id)?.remove();
      dshPrompts.delete(event.id);
      if (!dshPrompts.size && current.key?.generation === event.generation) showPhase('DSH 正在处理', 'thinking');
      break;
    case 'dsh.result': {
      const turn = turns.get(event.turnId);
      if (!turn || current.key?.generation !== event.generation) break;
      showTaskResult(turn, event.text);
      scrollHistory();
      break;
    }
    case 'reply.sources': {
      const turn = turns.get(event.turnId);
      if (turn && current.key?.generation === event.generation) showSources(turn, event.sources);
      break;
    }
    case 'reply.delta':
      if (current.key?.generation !== event.generation) break;
      messages.setAttribute('aria-busy', 'true');
      appendReply(turns.get(event.turnId), event.text);
      showPhase('正在回复', 'thinking');
      break;
    case 'sentence.ready':
      lines.set(lineId(event), { text: event.text });
      current.player?.prepare(event);
      break;
    case 'audio.end': {
      const line = lines.get(lineId(event));
      if (line) line.samples = event.totalSamples;
      current.player?.complete(event, event.totalSamples, event.pauseMs);
      break;
    }
    case 'playback': {
      const turn = turns.get(event.turnId);
      const line = lines.get(lineId(event));
      if (turn && event.phase === 'held' && event.playedSamples > 0) turn.heldAt = event.at;
      if (turn && event.phase === 'resumed') turn.heldAt = undefined;
      if (event.phase === 'started' && current.key?.generation === event.generation) {
        showPhase('正在说话', 'speaking');
        if (turn && turn.started === undefined) {
          turn.started = event.at;
          element('latency-first').textContent = milliseconds(event.at - turn.userEnded);
        }
      }
      if (event.phase === 'finished' || event.phase === 'stopped') {
        if (line && (event.phase === 'finished' || line.samples === event.playedSamples)) appendReply(turn, line.text, true);
        else if (event.phase === 'stopped' && event.playedSamples) {
          markInterruption(turn, '在 ' + (event.audioMs / 1000).toFixed(1) + ' 秒处被打断');
        }
        lines.delete(lineId(event));
        if (event.phase === 'stopped' && event.playedSamples && turn?.stopped !== undefined) {
          element('latency-stop').textContent = milliseconds((turn.heldAt ?? event.at) - (turn.onset ?? turn.stopped));
        }
      }
      break;
    }
    case 'turn.stop': {
      const turn = turns.get(event.turnId);
      if (turn) { turn.stopped = event.at; turn.onset = event.onsetAt; }
      if (current.key?.generation === event.generation) {
        if (messages.hasAttribute('aria-busy')) markInterruption(turn, '回复已中断');
        messages.removeAttribute('aria-busy');
        current.key = undefined;
      }
      restingPhase();
      break;
    }
    case 'turn.done':
      if (current.key?.generation === event.generation) {
        messages.removeAttribute('aria-busy');
        current.key = undefined;
      }
      restingPhase();
      break;
    case 'error':
      showError(event.message);
      if (event.fatal) closeCall(current);
      else restingPhase();
      break;
  }
}

function releaseMicrophone(current: Call) {
  const mic = current.microphone;
  if (!mic) return;
  current.microphone = undefined;
  mic.routing?.close();
  mic.stream?.getTracks().forEach(track => track.stop());
  if (mic.capture) {
    current.player?.reference.disconnect(mic.capture);
    mic.capture.port.close();
    mic.capture.disconnect();
    mic.mute?.disconnect();
  }
  partial.hidden = true;
  captureLabel.textContent = '麦克风关闭';
  element('device-in').textContent = '—';
  element('device-out').textContent = '—';
  visual.style.removeProperty('--activity');
}

function closeCall(current: Call, requested = false) {
  if (call !== current) return;
  call = undefined;
  sight.reset();
  current.active = false;
  if (requested) current.send({ type: 'stop' });
  current.socket.close();
  releaseMicrophone(current);
  current.player?.close();
  void current.audio?.close().catch(() => {});
  void avatar.then(renderer => renderer?.receive({ type: 'session.ended' }));
  closeDshPrompts();
  messages.removeAttribute('aria-busy');
  download.disabled = !trace.length;
  downloadAudio.disabled = !recording.length;
  if (health && requested) health.busy = false;
  restingPhase();
  controls();
}

function openCall() {
  const socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/realtime');
  socket.binaryType = 'arraybuffer';
  const current: Call = {
    socket, active: false, recording: record.checked ? [] : undefined,
    send: message => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
  };
  call = current;
  const replyMode = mode.value as Mode;
  const isTemporary = temporary.checked;
  socket.onopen = () => current.send({ type: 'start', mode: replyMode, voice: false,preview:preview.checked,temporary:isTemporary });
  socket.onmessage = ({ data }) => {
    if (call !== current) return;
    if (data instanceof ArrayBuffer) current.player?.append(data);
    else eventReceived(current, JSON.parse(data) as TimedEvent);
  };
  socket.onclose = () => {
    if (call !== current) return;
    showError('连接已断开，可以重新开始。');
    closeCall(current);
  };
  showError();
  restingPhase();
  controls();
  return current;
}

async function openMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') {
    showError('当前浏览器无法开麦，可以继续发消息。');
    return;
  }
  const newCall = !call;
  const current = call ?? openCall();
  const mic: Microphone = { ready: false, requested: false, enabled: false };
  current.microphone = mic;
  controls();
  showError();
  restingPhase();
  const stillOpening = () => call === current && current.microphone === mic;
  try {
    const audio = current.audio ??= new AudioContext({ latencyHint: 'interactive' });
    // Both operations start under the same user gesture.
    const media = navigator.mediaDevices.getUserMedia({ audio: microphoneOptions }).then(stream => {
      if (stillOpening()) mic.stream = stream;
      else stream.getTracks().forEach(track => track.stop());
      return stream;
    });
    const [stream] = await Promise.all([media, audio.resume()]);
    if (!stillOpening()) return;
    current.captureModule ??= audio.audioWorklet.addModule('/capture.js').catch(error => {
      current.captureModule = undefined;
      throw error;
    });
    await current.captureModule;
    if (!stillOpening()) return;
    const capture = new AudioWorkletNode(audio, 'conversation-capture', { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1] });
    const mute = audio.createGain();
    mute.gain.value = 0;
    capture.connect(mute);
    mute.connect(audio.destination);
    const player = current.player ??= new Player(audio, current.send);
    player.reference.connect(capture, 0, 1);
    mic.capture = capture;
    mic.mute = mute;
    const routing = new AudioRouteController(audio, capture, route => audioRouteChanged(current, mic, route));
    mic.routing = routing;
    await routing.start(stream);
    if (!stillOpening()) return;
    mic.stream = undefined;
    mic.ready = true;
    capture.port.onmessage = ({ data }: MessageEvent<{ buffer: ArrayBuffer; peak: number }>) => {
      if (!mic.enabled || !stillOpening() || current.socket.readyState !== WebSocket.OPEN) return;
      visual.style.setProperty('--activity', String(Math.min(1, data.peak * 3)));
      if (current.socket.bufferedAmount > 24_000) {
        showError('语音连接积压，对话已关闭。');
        closeCall(current, true);
        return;
      }
      current.socket.send(data.buffer);
      if (current.recording && current.recording.length < 93_000) current.recording.push(data.buffer);
    };
    requestVoice(current);
  } catch (caught) {
    if (!stillOpening()) return;
    releaseMicrophone(current);
    if (newCall && !current.pendingText && !current.key && (!current.active || !turns.size)) closeCall(current, true);
    showError(caught instanceof DOMException && caught.name === 'NotAllowedError'
      ? '麦克风未获授权，可以继续发消息。'
      : '无法开启麦克风，可以继续发消息。');
    restingPhase();
    controls();
  }
}

start.onclick = () => {
  if (call?.microphone) {
    const requested = call.microphone.requested;
    releaseMicrophone(call);
    if (requested) call.send({ type: 'voice', enabled: false });
    restingPhase();
    controls();
  } else if (!start.disabled) void openMicrophone();
};
end.onclick = () => {
  if (!call) return;
  closeCall(call, true);
  showError();
  (start.disabled ? input : start).focus();
};
window.addEventListener('pagehide', () => { if (call) closeCall(call, true); });

function resizeInput() {
  composer.classList.toggle('has-text', !!input.value.trim());
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
}
input.oninput = () => { resizeInput(); controls(); };
for (const starter of document.querySelectorAll<HTMLButtonElement>('.starters button')) {
  starter.onclick = () => {
    if (input.value.trim()) return;
    input.value = starter.dataset.prompt ?? '';
    resizeInput();
    controls();
    input.focus();
  };
}
window.addEventListener('resize', resizeInput);
input.onkeydown = event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!sendButton.disabled) composer.requestSubmit(sendButton);
};
composer.onsubmit = event => {
  event.preventDefault();
  if (sendButton.disabled) return;
  const current = call ?? openCall();
  current.pendingText = input.value.trim();
  if (current.active) current.send({ type: 'user.text', text: current.pendingText });
  toggleTranscript(true);
  controls();
  input.focus({ preventScroll: true });
};

retry.onclick = async () => {
  retrying = true;
  controls();
  try {
    const response = await fetch('/api/model-check', { method: 'POST' });
    if (!response.ok) throw Error();
  } catch { showError('本机服务未连接。'); }
  finally { retrying = false; controls(); }
};

function save(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
download.onclick = () => {
  const route = routes.at(-1);
  save(new Blob([JSON.stringify({ microphone: route?.microphone ?? '', speaker: route?.speaker ?? '',
    echoCancellation: route?.echoCancellation ?? false, routes, events: trace }, null, 2)],
    { type: 'application/json' }), 'auto-agent-measurements.json');
};
downloadAudio.onclick = () => {
  const bytes = recording.length * 320 * 4;
  const wave = new ArrayBuffer(44 + bytes);
  const header = new DataView(wave);
  const write = (at: number, text: string) => {
    for (let index = 0; index < text.length; index++) header.setUint8(at + index, text.charCodeAt(index));
  };
  write(0, 'RIFF');
  header.setUint32(4, bytes + 36, true);
  write(8, 'WAVEfmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 2, true);
  header.setUint32(24, 16000, true);
  header.setUint32(28, 64000, true);
  header.setUint16(32, 4, true);
  header.setUint16(34, 16, true);
  write(36, 'data');
  header.setUint32(40, bytes, true);
  const pcm = new Int16Array(wave, 44);
  let out = 0;
  for (const frame of recording) {
    const input = new Int16Array(frame);
    for (let i = 0; i < 320; i++) {
      pcm[out++] = input[i];
      pcm[out++] = input[i + 320] ?? 0;
    }
  }
  save(new Blob([wave], { type: 'audio/wav' }), 'auto-agent-recording.wav');
};
void checkHealth();
