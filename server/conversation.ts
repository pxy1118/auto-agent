import type { ActingWorker } from '../modules/live2d/worker.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { TurnController } from './turn-controller.js';
import { ReplyPlanner } from './reply-planner.js';
import { sentences } from './speech-composer.js';
import { Interaction } from './interaction.js';
import { TaskSlot } from './tasks.js';
import {
  MAX_TEXT_LENGTH,
  type ConversationEvent,
  type ConversationEventSink,
  type InputSource,
  type Mode,
  type PlaybackReceipt,
  type TurnKey,
} from '../shared/protocol.js';
import type { AsrInput, Observation } from './asr-worker.js';
import type { Synthesizer } from './breeze.js';
import type { ActingSample } from '../shared/acting.js';
import { readLookState, type AvatarLook } from '../shared/appearance.js';
import type { DshAnswer, DshPrompt } from '../shared/dsh.js';
import { ActingTurn } from '../modules/live2d/performance.js';
import { sensitive } from '../modules/character/memory-policy.js';
import type { ContextProvider, HeardTurn, DialogueContext } from './dialogue-policy.js';
import type { DialogueModel } from './dsh.js';
import { Presentation, type SendPcm } from './presentation.js';
import { ScreenCompanion } from './sight.js';
import type { openScreen } from './screen-source.js';

type Response = TurnKey & {
  silent?: boolean;
  initiative?: boolean;
  visual?: boolean;
  announcement?: string;
  executing?: boolean;
  reviewId?: string;
  key: TurnKey;
  abort: AbortController;
  audio: AbortController;
  presentation?: Presentation;
  acting?: ActingTurn;
  source: InputSource;
  userAt: number;
  history: HeardTurn;
};

type DshPending = {
  prompt: DshPrompt;
  response: Response;
  taskId?: string;
  version?: number;
  finish: (answer: DshAnswer) => void;
};

export class Conversation {
  private readonly origin = performance.now();
  private readonly history: HeardTurn[] = [];
  private readonly announcements = new Interaction(
    () =>
      this.voice &&
      !this.closed &&
      !this.current &&
      !this.turns.active &&
      !this.dshPending.size &&
      this.context.revision === this.profileRevision,
    (event) => this.begin('', 'voice', this.now(), this.now(), undefined, event.id),
  );
  private readonly tasks = new TaskSlot((event) => {
    for (const pending of this.dshPending.values())
      if (pending.taskId === event.id && (event.state === 'cancelled' || event.version !== pending.version))
        pending.finish({ cancelled: true });
    this.publish(event);
    if (this.voice && !this.closed) this.announcements.offer(event);
  });
  private readonly dshPending = new Map<string, DshPending>();
  private look?: AvatarLook | null;
  private pendingLook?: TurnKey & { finish: (state?: AvatarLook | null) => void };
  private readonly turns = new TurnController();
  private readonly planner: ReplyPlanner;
  private preview = true;
  private interrupted?: Response;
  private prefix?: { id: number; accept: (text: string) => void };
  private replay?: Presentation;
  private unspoken?: { text: string; heard?: string };
  private profileRevision?: number;
  private current?: Response;
  private previous?: { response: Response; stoppedAt: number };
  private turn = 0;
  private generation = 0;
  private closed = false;

  private recognitionAfter = -Infinity;
  private sight?: ScreenCompanion;
  private initiative?: HeardTurn;
  private lastActivity = -Infinity;

  configureSight(settings: unknown) {
    if (this.closed) return;
    this.planner.discard();
    if (this.current?.initiative || this.current?.visual) this.stopCurrent('interruption');
    if (!this.sight && this.model.observeScreen) {
      this.sight = new ScreenCompanion({
        observe: this.model.observeScreen.bind(this.model),
        open: this.openDisplay,
        associate: this.context.associate?.bind(this.context),
        emit: (event) => {
          if (event.type === 'sight.status' && !event.settings) {
            this.planner.discard();
            if (this.current?.initiative || this.current?.visual) this.stopCurrent('interruption');
            this.initiative = undefined;
          }
          this.publish(event);
        },
        context: (q) => {
          const { history, character, recollection } = this.context.snapshot(this.history, q);
          return {
            history: history
              .slice(-3)
              .map((t) => ({ user: t.user.slice(-160), said: t.assistant.join('').slice(-160) })),
            character,
            recollection,
            last: this.initiative?.assistant,
          };
        },
        idle: () =>
          !this.closed &&
          !this.working &&
          !this.turns.active &&
          !this.dshPending.size &&
          this.now() - this.lastActivity >= 3000 &&
          this.context.revision === this.profileRevision,
        say: (text) => {
          if (this.voice && !this.working && !this.turns.active) {
            this.begin('', 'voice', this.now(), this.now(), text, undefined, true);
          }
        },
      });
    }
    void this.sight?.configure(settings);
  }

  constructor(
    readonly session: number,
    readonly mode: Mode,
    private readonly model: DialogueModel,
    private synth: Synthesizer | undefined,
    private readonly context: ContextProvider,
    private readonly events: ConversationEventSink,
    private readonly asr: (message: AsrInput) => void,
    private readonly pcm: SendPcm,
    private acting?: ActingWorker,
    private openDisplay?: typeof openScreen,
  ) {
    this.planner = new ReplyPlanner(model, (e) => this.publish(e));
  }

  setPreview(enabled: boolean) {
    this.preview = enabled;
    if (!enabled) this.planner.discard();
  }
  avatarState(input: unknown, turnId?: unknown, generation?: unknown) {
    const pending = this.pendingLook;
    const initial = turnId === undefined && generation === undefined;
    if (initial ? this.look !== undefined : !pending || pending.turnId !== turnId || pending.generation !== generation)
      return;
    try {
      this.look = input === null ? null : readLookState(input);
    } catch {
      return;
    }
    if (!initial) pending!.finish(this.look);
  }

  private changeLook({ key, abort }: Response, patch: Partial<AvatarLook>) {
    abort.signal.throwIfAborted();
    if (this.look === null) throw Error('页面没有加载 Live2D。');
    if (this.pendingLook) throw Error('正在等待上一条换装指令。');
    return new Promise<AvatarLook>((resolve, reject) => {
      const cancel = () => finish();
      const finish = (state?: AvatarLook | null) => {
        clearTimeout(timer);
        abort.signal.removeEventListener('abort', cancel);
        this.pendingLook = undefined;
        if (!state || !Object.entries(patch).every(([k, v]) => state[k as keyof AvatarLook] === v)) {
          reject(Error('没有收到匹配的 Live2D 外观回执。'));
        } else resolve(state);
      };
      const timer = setTimeout(cancel, 2500);
      this.pendingLook = { ...key, finish };
      abort.signal.addEventListener('abort', cancel, { once: true });
      this.publish({ ...key, type: 'avatar.appearance', patch });
    });
  }
  setActing(worker: ActingWorker | undefined) {
    this.acting = worker;
  }
  taskRead(id: string) {
    this.announcements.read(id);
  }
  heardPrefix(session: number, id: number, text: string) {
    if (
      this.closed ||
      session !== this.session ||
      this.prefix?.id !== id ||
      this.profileRevision !== this.context.revision
    )
      return;
    this.prefix.accept(text);
    this.prefix = undefined;
  }
  syncProfile() {
    const revision = this.context.revision;
    if (this.profileRevision !== revision) {
      this.sight?.stop('记忆已更新，已停止观察');
      this.initiative = undefined;
      this.history.length = 0;
      this.previous = undefined;
      this.interrupted = undefined;

      this.replay = undefined;
      this.unspoken = undefined;
      this.prefix = undefined;
      this.announcements.clear();
      this.planner.discard();
      this.profileRevision = revision;
    }
    this.tasks.sync(revision);
  }

  now() {
    return performance.now() - this.origin;
  }

  private publish(event: ConversationEvent, at = this.now()) {
    this.announcements.record(event);
    this.events.publish({ ...event, at: Math.round(at) });
  }

  start(temporary = false) {
    this.context.beginSession?.(temporary);
    this.syncProfile();
    this.publish({ type: 'session.ready', mode: this.mode });
  }

  get voice() {
    return this.synth !== undefined;
  }
  get working() {
    return !!this.current || this.tasks.busy;
  }

  setVoice(synth: Synthesizer | undefined) {
    if (this.closed || this.synth === synth) return;
    if (!synth) {
      this.announcements.clear();
      if (this.current?.initiative) this.stopCurrent('interruption');
    }
    this.synth = synth;
    this.resetRecognition();
  }

  // An input outage need not cut off an already playing answer. Losing output
  // cancels only the audio branch, never the model stream or the task.
  voiceUnavailable(message: string, outputFailed: boolean) {
    if (this.closed) return;
    if (outputFailed) this.current?.audio.abort();
    if (!this.voice) return;
    this.setVoice(undefined);
    this.publish({ type: 'session.voice', requested: true, enabled: false, failure: message });
  }

  submit(raw: string) {
    const text = raw.trim();
    if (this.closed || raw.length > MAX_TEXT_LENGTH || !text) return;
    this.sight?.interrupt();
    if (this.voice) this.resetRecognition();
    const at = this.now();
    this.tasks.hold(true);
    this.stopCurrent('interruption', at);
    this.begin(text, 'text', at, at);
  }

  cancelTask(id: string) {
    const owner = this.tasks.active.find((j) => j.id === id)?.key;
    if (this.tasks.cancel(id) && this.current?.key === owner) this.stopCurrent('interruption');
  }

  answerDsh(id: string, answer: unknown) {
    const pending = this.dshPending.get(id);
    if (!pending || !answer || typeof answer !== 'object') return;
    if (pending.taskId ? !this.tasks.owns(pending.taskId) : pending.response !== this.current) return;
    const value = answer as Record<string, unknown>;
    if (value.cancelled === true) return pending.finish({ cancelled: true });
    if (pending.prompt.kind === 'approval') {
      if (typeof value.approved === 'boolean') pending.finish({ approved: value.approved });
      return;
    }
    const provided = value.answers;
    if (!Array.isArray(provided) || provided.length !== pending.prompt.questions.length) return;
    const answers = pending.prompt.questions.map((question) => {
      const row = provided.find(
        (item: unknown) => item && typeof item === 'object' && (item as { id?: unknown }).id === question.id,
      );
      if (
        !row ||
        !Array.isArray(row.selected) ||
        row.selected.length > (question.multiSelect ? question.options.length : 1) ||
        !row.selected.every((label: unknown) => question.options.some((option) => option.label === label))
      )
        return;
      const custom = question.allowCustom && typeof row.custom === 'string' ? row.custom.trim().slice(0, 2000) : '';
      if (!row.selected.length && !custom) return;
      return { id: question.id, selected: row.selected as string[], ...(custom ? { custom } : {}) };
    });
    if (answers.every((answer) => answer !== undefined)) pending.finish({ answers });
  }

  private askDsh(response: Response, prompt: DshPrompt, signal: AbortSignal, taskId?: string): Promise<DshAnswer> {
    if (signal.aborted || (taskId ? !this.tasks.owns(taskId) : this.current !== response))
      return Promise.resolve({ cancelled: true });
    return new Promise((resolve) => {
      const abort = () => finish({ cancelled: true });
      const finish = (answer: DshAnswer) => {
        this.dshPending.delete(prompt.id);
        signal.removeEventListener('abort', abort);
        this.publish({ ...response.key, type: 'dsh.prompt.closed', id: prompt.id });
        resolve(answer);
      };
      this.dshPending.set(prompt.id, {
        prompt,
        response,
        finish,
        taskId,
        version: taskId ? this.tasks.snapshot(taskId)[0]?.version : undefined,
      });
      signal.addEventListener('abort', abort, { once: true });
      this.publish({ ...response.key, type: 'dsh.prompt', prompt, taskId });
    });
  }

  private resetRecognition() {
    if (this.turns.active && !this.current) this.tasks.hold(false);
    this.turns.reset();
    this.planner.discard();
    this.interrupted = undefined;
    if (this.current?.presentation) {
      this.current.presentation.hold(false);
      this.publish({ ...this.current.key, type: 'speech.resume' });
    }
    this.publish({ type: 'listening.state', state: 'idle' });
    // Observations queued before this reset can still arrive from the worker.
    this.recognitionAfter = this.now();
    this.asr({ type: 'reset', session: this.voice ? this.session : 0 });
  }

  resume(session: number, segment: number) {
    if (this.session === session) this.turns.resume(segment);
  }

  observe(o: Observation) {
    if (this.closed || !this.voice || o.session !== this.session || o.at <= this.recognitionAfter) return;
    const current = this.current;
    const state = this.turns.observe(o, {
      active: !!current,
      audible: !!current?.presentation?.audible,
      reference: this.echoReference(),
      question: false,
    });
    if (!state) return;
    if (state.started) {
      this.lastActivity = this.now();
      this.sight?.interrupt();
      if (current?.initiative) this.stopCurrent('interruption', o.onsetAt);
      this.tasks.hold(true);
      this.interrupted = undefined;
      this.publish({ type: 'user.started', onsetAt: Math.round(o.onsetAt) });
      this.announcements.activity();
    }
    if (state.notify) this.publish({ type: 'listening.state', state: state.state, nod: state.nod });
    if (state.obsolete || this.context.revision !== this.profileRevision) this.planner.discard();
    if (state.final) this.planner.confirm(state.id, state.revision);
    if (!state.final && state.partial !== undefined)
      this.publish({ type: 'user.partial', text: state.partial, utteranceId: state.id, revision: state.revision });
    if (current && this.current === current && state.action) {
      if (state.action === 'cancel') {
        this.interrupted = current;
        this.stopCurrent('interruption', o.onsetAt);
      } else if (current.presentation) {
        current.presentation.hold(state.action === 'hold');
        this.publish({
          ...current.key,
          type: state.action === 'hold' ? 'speech.hold' : state.action === 'duck' ? 'speech.duck' : 'speech.resume',
          onsetAt: Math.round(o.onsetAt),
        });
      }
    }
    if (!state.final) {
      if (
        this.preview &&
        !this.initiative &&
        this.mode === 'auto' &&
        this.context.revision === this.profileRevision &&
        !this.tasks.busy &&
        !this.tasks.receiptId &&
        !this.interrupted?.executing &&
        state.speculative
      ) {
        this.planner.prepare(state.id, state.revision, state.text, () => ({
          ...this.context.snapshot(this.history, state.text),
          visual: this.sight?.preview(),
        }));
      }
      if (state.finish !== undefined)
        this.asr({
          type: 'finish',
          session: this.session,
          segment: o.segment,
          minimumSilenceMs: state.finish,
          recheckShortAudio: state.recheckShortAudio,
        });
      return;
    }
    this.publish({
      type: 'recognition.final',
      engine: 'fun-asr-nano',
      changed: state.changed,
      decodeMs: o.decodeMs,
    });

    this.interrupted = undefined;
    this.announcements.activity();
    if (state.ignore) {
      this.tasks.hold(false);
      this.planner.discard();
      this.publish({ type: 'user.ignored', reason: state.ignore });
      return;
    }
    const end = Math.max(o.onsetAt, o.lastVoiceAt - 120);
    if (state.invalid && this.tasks.heldWriter)
      this.tasks.suspend('语音未识别完整，写任务已暂停', this.tasks.heldWriter);
    this.begin(state.text, 'voice', o.lastVoiceAt, end, state.invalid ? '刚才有一段没听清，能再说一遍吗？' : undefined);
  }

  receipt(receipt: PlaybackReceipt) {
    const response = this.current?.generation === receipt.generation ? this.current : this.previous?.response;
    if (!response || response.generation !== receipt.generation || response.turnId !== receipt.turnId) return;
    if (response.abort.signal.aborted && receipt.phase !== 'finished' && receipt.phase !== 'stopped') return;
    const clip = response.presentation?.ledger.lines[receipt.sentenceId - 1];
    const pending = clip && !clip.finished && !clip.stopped;
    response.presentation?.receipt(receipt);
    if (pending && (clip.finished || clip.stopped)) this.context.delivered?.(response.history, 'interrupted');
  }

  act(sample: ActingSample) {
    this.current?.presentation?.act(sample);
  }

  end() {
    if (this.closed) return;
    this.sight?.stop();
    this.closed = true;
    this.announcements.clear();
    this.planner.discard();
    this.prefix = undefined;
    this.tasks.cancel();
    this.stopCurrent('ended');
    this.publish({ type: 'session.ended' });
  }

  private echoReference() {
    if (this.current?.presentation) return this.current.presentation.reference;
    if (this.previous && this.now() - this.previous.stoppedAt < 900)
      return this.previous.response.presentation?.reference ?? '';
    return '';
  }

  private stopCurrent(reason: 'interruption' | 'ended' | 'error', onsetAt?: number) {
    const response = this.current;
    if (!response) return;
    this.current = undefined;
    this.context.delivered?.(response.history, 'interrupted');
    this.previous = { response, stoppedAt: this.now() };
    if (response.presentation) {
      this.publish({
        ...response.key,
        type: 'speech.cancel',
        onsetAt: onsetAt === undefined ? undefined : Math.round(onsetAt),
      });
      if (response.presentation.ledger.lines.length && this.profileRevision === this.context.revision) {
        this.replay = response.presentation;
        this.unspoken = undefined;
      }
    }
    this.publish({
      ...response.key,
      type: 'turn.stop',
      reason,
      ...(onsetAt === undefined ? {} : { onsetAt: Math.round(onsetAt) }),
    });
    response.abort.abort();
  }

  private begin(
    text: string,
    source: InputSource,
    userAt: number,
    endOfSpeechAt: number,
    forced?: string,
    announcement?: string,
    initiative = false,
  ) {
    this.lastActivity = this.now();
    if (!initiative) this.sight?.interrupt();
    if (
      !forced &&
      !announcement &&
      this.sight?.enabled &&
      /^(?:大肥鱼[，, ]*)?(?:别看了|停止看屏|关闭(?:自主)?视觉|停止观察|不要再看屏幕了)[。！! ]*$/u.test(text)
    ) {
      this.sight.stop();
      forced = '好，我已经停止观察了。';
    }
    const key = { turnId: ++this.turn, generation: ++this.generation };
    const abort = new AbortController();
    const audio = new AbortController();
    const audioSignal = AbortSignal.any([abort.signal, audio.signal]);
    const history: HeardTurn = { turnId: key.turnId, user: text, assistant: [] };
    let local: string | undefined;
    let actingHistory: readonly HeardTurn[] = [];
    try {
      this.syncProfile();
      if (forced) local = forced;
      else if (!announcement) this.context.confirm?.(history, source);
      if (this.synth && this.acting) actingHistory = this.context.visibleHistory?.(this.history) ?? this.history;
    } catch (error) {
      console.warn('[人格与记忆] ' + String(error));
      local = '本机记忆暂时没读到。你可以再试一次。';
    }
    if (
      local ||
      announcement ||
      source === 'text' ||
      this.tasks.busy ||
      this.replay?.ledger.lines.some((l) => l.stopped)
    )
      this.planner.discard();
    this.announcements.activity();
    const semantic = this.mode === 'auto' && !local && process.env.AUTO_AGENT_SEMANTIC_ACTING !== '0';
    const actorInputAllowed = !sensitive(text);
    const acting =
      this.synth &&
      this.acting &&
      new ActingTurn(
        this.acting,
        key,
        actorInputAllowed ? text : '',
        actingHistory,
        audioSignal,
        (event) => this.publish(event),
        semantic && actorInputAllowed ? this.model.choreograph?.bind(this.model) : undefined,
      );
    const presentation =
      this.synth &&
      new Presentation(
        key,
        history,
        this.synth,
        audioSignal,
        (event) => this.publish(event),
        this.pcm,
        acting,
        (line, samples, accept) => {
          if (this.closed || this.profileRevision !== this.context.revision) return;
          this.prefix = {
            id: line.generation,
            accept: (text) => {
              accept(text);
              this.context.delivered?.(history, 'interrupted');
              if (history.interrupted?.prefix)
                this.publish({
                  type: 'speech.prefix',
                  turnId: line.turnId,
                  sentenceId: line.sentenceId,
                  text: history.interrupted.prefix,
                });
            },
          };
          this.asr({ type: 'heard', session: this.session, id: line.generation, samples });
        },
      );
    const response = {
      ...key,
      key,
      abort,
      audio,
      presentation,
      acting,
      history,
      userAt,
      source,
      announcement,
      initiative,
    };
    this.current = response;
    if (initiative) this.initiative = history;

    if (!forced && !announcement && this.history.length >= 24) this.history.shift();
    if (!forced && !announcement) this.history.push(history);
    this.publish({
      ...key,
      type: 'turn.confirmed',
      ...(initiative ? { initiative: true } : {}),
      text,
      ...(history.memory ? { memory: history.memory } : {}),
      source,
      strategy: local ? 'single' : this.mode,
      endpointAt: Math.round(this.now()),
      endOfSpeechAt: Math.round(endOfSpeechAt),
    });
    if (announcement) this.publish({ ...key, type: 'task.announcement', id: announcement });
    void this.run(response, local);
  }

  private async *reply(response: Response, context: DialogueContext, draft?: ReturnType<ReplyPlanner['take']>) {
    const { key, abort, history } = response;
    let spoke = false;
    for await (const update of this.model.reply(
      {
        context,
        draft,
        user: history.user,
        signal: abort.signal,
        source: response.source,
        voiceOutput: !!response.presentation,
        announcement: response.announcement,
        eyes: response.announcement ? undefined : this.eyesFor(response, context),
        state: () => this.announcements.snapshot(),
        playback: () => ({
          previous: this.unspoken ?? this.replay?.ledger.snapshot(),
          current: response.presentation?.ledger.snapshot() ?? { heard: history.assistant },
        }),
        read: (id) => {
          response.reviewId = id;
        },
        memory: this.context.memory
          ? (name, args) => {
              abort.signal.throwIfAborted();
              const result = this.context.memory!(history, name, args);
              this.syncProfile();
              if (history.memory || name === 'memory_skip') response.acting?.forgetContext();
              if (history.memory) {
                this.publish({ ...key, type: 'memory.updated', memory: history.memory });
                Object.assign(
                  context,
                  this.context.snapshot(
                    this.history.filter((h) => h !== history),
                    history.user,
                    history,
                  ),
                );
                delete context.speechMemories;
                delete context.recollection;
              }
              return result;
            }
          : undefined,
        avatar: { state: this.look, apply: (patch) => this.changeLook(response, patch) },
        dsh: {
          sessionId: this.tasks.session,
          busy: this.tasks.busy,
          tasks: this.tasks,
          release: () => {
            if (this.current === response && !this.turns.active) this.tasks.hold(false);
          },
          task: (execute, work) => {
            response.executing = true;
            return this.tasks.run(
              key,
              abort.signal,
              (id, prompt, signal) => this.askDsh(response, prompt, signal, id),
              (signal, scope) =>
                execute(signal, {
                  ...scope,
                  tool: (name) => {
                    if (!signal.aborted) this.publish({ ...key, type: 'dsh.tool', name });
                    scope.tool(name);
                  },
                }),
              work,
            );
          },
          tool: (name) => {
            if (!abort.signal.aborted) this.publish({ ...key, type: 'dsh.tool', name });
          },
          ask: (prompt, signal) => this.askDsh(response, prompt, signal),
        },
      },
      this.mode,
    )) {
      abort.signal.throwIfAborted();
      if (update.type === 'retract') {
        await response.presentation?.retract();
        continue;
      }
      if (update.type === 'listen') {
        response.silent = true;
        continue;
      }
      if (update.type === 'text') {
        if (!spoke && update.text.trim()) {
          this.publish({ ...key, type: 'model.first', role: 'speech' });
          spoke = true;
        }
        yield update.text;
      } else if (update.type === 'analysis.started') {
        if (update.tools?.some((name) => name === 'dsh_agent' || name === 'web_search'))
          this.context.excludeResult?.(history);
        response.acting?.stopPlanning();
        yield '\n';
        this.publish({ ...key, type: 'model.first', role: 'analysis' });
        if (update.tools?.length) this.publish({ ...key, type: 'thought.tools', tools: update.tools });
      } else if (update.type === 'avatar.direct') {
        response.acting?.stopPlanning();
        this.publish({
          ...key,
          type: 'avatar.direct',
          direction: update.direction,
          immediate: !response.presentation,
        });
      } else if (update.type === 'reply.sources') {
        history.sources = update.sources;
        this.publish({ ...key, type: 'reply.sources', sources: update.sources });
      } else if (update.type === 'dsh.result') {
        this.context.excludeResult?.(history);
        this.publish({ ...key, type: 'dsh.result', text: update.text });
      } else {
        if (update.calculation) history.calculation = update.calculation;
        this.publish(
          {
            ...key,
            type: 'analysis.ready',
            sourced: update.sourced ?? !!update.calculation,
            ...(update.calculation ? { calculation: update.calculation } : {}),
          },
          update.readyAt === undefined ? undefined : update.readyAt - this.origin,
        );
      }
    }
  }

  private eyesFor(response: Response, context: DialogueContext) {
    const eyes = this.sight?.front(response.history.user, {
      character: context.character,
      memories: context.speechMemories,
      events: context.recollection,
      history: context.history.slice(-3),
      last: context.lastInitiative,
    });
    if (!eyes) return;
    const look = eyes.look;
    eyes.look = (name, args, signal) => {
      response.visual = true;
      return look(name, args, signal);
    };
    return eyes;
  }

  private async *output(response: Response, local?: string) {
    const { history } = response;
    if (local) {
      yield local;
      return;
    }
    const snapshot = this.context.snapshot(
      this.history.filter((h) => h !== history),
      history.user,
      history,
    );
    if (!response.announcement) snapshot.visual = this.sight?.preview();
    if (this.initiative && response.turnId - this.initiative.turnId <= 5) {
      const t = this.initiative;
      const text = t.assistant.join('') + (t.interrupted?.prefix ?? '');
      if (text) snapshot.lastInitiative = { text, afterTurn: t.turnId };
    } else this.initiative = undefined;
    if (!response.announcement && !local) await this.context.enrich?.(snapshot, history, response.abort.signal);
    response.abort.signal.throwIfAborted();
    this.tasks.sync(snapshot.revision ?? this.context.revision);
    const prepared = this.planner.take(history.user, snapshot, response.abort.signal);
    if (prepared && this.model.consumeDraft) {
      yield* this.reply(response, snapshot, prepared);
      return;
    }
    if (prepared) {
      let used = false;
      try {
        for await (const part of prepared) {
          response.abort.signal.throwIfAborted();
          this.tasks.hold(false);
          if (!used) this.publish({ ...response.key, type: 'model.first', role: 'speech' });
          used = true;
          yield part;
        }
      } catch (error) {
        if (used || response.abort.signal.aborted) throw error;
      }
      if (used) return;
    }
    yield* this.reply(response, snapshot);
  }

  private async deliverSpeech(response: Response, presentation: Presentation, output: AsyncIterable<string>) {
    const { key, history, abort } = response;
    const pending: string[] = [];
    const display = (text: string) => {
      abort.signal.throwIfAborted();
      history.assistant.push(text);
      this.publish({ ...key, type: 'reply.delta', text });
    };
    const fallback = (error: unknown) => {
      abort.signal.throwIfAborted();
      console.warn('[语音转文字]', error instanceof Error ? error.message : String(error));
      response.presentation = undefined;
      response.acting = undefined;
      this.publish({ ...key, type: 'speech.cancel' });
      this.voiceUnavailable('语音播放失败，已切换到文字。', true);
      const clips = presentation.ledger.lines;
      const played = clips.reduce((sum, line) => sum + line.played, 0);
      this.publish({ ...key, type: 'speech.fallback', playedMs: Math.round(played / 24) });
      // Include a sentence blocked before canWrite() created its clip. Never
      // repeat a completed sentence or feed the original request to DSH again.
      for (const [i, text] of pending.entries()) if (!clips[i]?.finished && !clips[i]?.stopped) display(text);
    };
    for await (const line of sentences(output)) {
      abort.signal.throwIfAborted();
      pending.push(line);
      if (!response.presentation) display(line);
      else {
        try {
          await presentation.say(line, 'direct');
        } catch (error) {
          fallback(error);
        }
      }
    }
    if (response.presentation) {
      try {
        await presentation.drain();
      } catch (error) {
        fallback(error);
      }
    }
    if (!response.presentation && this.profileRevision === this.context.revision) {
      this.replay = undefined;
      this.unspoken = {
        text: pending
          .filter((_, i) => !presentation.ledger.lines[i]?.finished && !presentation.ledger.lines[i]?.stopped)
          .join(''),
        heard: presentation.ledger.lines.findLast((line) => line.finished)?.text,
      };
    }
  }

  private async run(response: Response, local?: string) {
    const { key, abort, history, presentation } = response;
    try {
      const old = this.previous?.response.presentation;
      const deadline = this.now() + 200;
      while (old?.awaitsStop && this.now() < deadline) {
        await sleep(20, undefined, { signal: abort.signal });
      }
      abort.signal.throwIfAborted();
      const output = this.output(response, local);
      if (presentation) {
        await this.deliverSpeech(response, presentation, output);
      } else {
        let answer = '';
        for await (const delta of output) {
          abort.signal.throwIfAborted();
          const text = answer ? delta : delta.trimStart();
          if (!text) continue;
          answer += text;
          this.publish({ ...key, type: 'reply.delta', text });
          if (answer.trim()) history.assistant[0] = answer.trim();
        }
      }
      if (!response.silent && !history.assistant.length) throw Error('本轮没有收到回复。');
      if (this.current === response) {
        this.context.delivered?.(history, 'complete');
        if (response.announcement) this.taskRead(response.announcement);
        if (response.reviewId) this.taskRead(response.reviewId);
        if (response.presentation && history.assistant.length && this.context.revision === this.profileRevision) {
          this.replay = response.presentation;
          this.unspoken = undefined;
        }
        this.announcements.activity();
        if (!this.turns.active) this.publish({ type: 'listening.state', state: 'idle' });
        if (!this.turns.active) this.tasks.hold(false);
        this.current = undefined;
        this.previous = { response, stoppedAt: this.now() };
        this.lastActivity = this.now();
        this.publish({ ...key, type: 'turn.done' });
        if (!local && !response.announcement)
          void this.context.heard?.(history).catch((error) => console.warn('[记忆] ' + String(error)));
      }
    } catch (error) {
      if (this.current !== response || abort.signal.aborted) return;
      if (response.announcement) this.taskRead(response.announcement);
      if (!this.turns.active && this.tasks.heldWriter)
        this.tasks.suspend('本轮判断失败，已暂停任务', this.tasks.heldWriter);
      if (!this.turns.active) this.tasks.hold(false);
      this.stopCurrent('error');
      this.publish({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }
}
