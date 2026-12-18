import type { ActingSample, ActingTrack, Direction, MotionStep } from '../../shared/acting.js';
import type { SemanticBeat } from '../../shared/semantic-acting.js';
import type { AvatarFrame } from '../../shared/avatar.js';
import { readLook, type AvatarLook } from '../../shared/appearance';
import { Attention } from './attention';
import { ACTION_CATALOG } from './upstream/src/action-catalog';
import { actingVariants } from './upstream/src/gesture-choreography';
import { bodyMotionVariants, type BodyMotionName } from './upstream/src/body-motion';
import type { ConversationEvent, TurnKey } from '../../shared/protocol.js';
import { Live2DEngine } from './upstream/src/engine';
import type { Manifest } from './upstream/src/controller';

type Utterance = { speechId: string; track?: ActingTrack; durationMs?: number; bound?: boolean; score?: {beats?:SemanticBeat[]} };
type Turn = {
  session: string;
  lines: Map<number, Utterance>;
  directions: Direction[];
  directed?: boolean;
  end?: 'done' | 'stopped';
};

const turnKey = (key: TurnKey) => key.turnId + ':' + key.generation;
const id = () => crypto.randomUUID().replaceAll('-', '');
const rest = { mouth: 0, energy: 0, beat: 0, bodyBeat: 0 };
const mounted = new WeakMap<HTMLCanvasElement, { engine: Live2DEngine; frame: () => AvatarFrame | undefined }>();

export async function mountLive2D(canvas: HTMLCanvasElement, manifest: unknown, clock: () => AvatarFrame | undefined,
  onProgress: (text: string, percent: number) => void, report: (sample: ActingSample) => void) {
  const turns = new Map<string, Turn>();
  let frame: AvatarFrame | undefined;
  let active: Turn | undefined;
  let lastReport = -Infinity;
  let lastSpeech: string | null = null;
  let lastAudioMs = 0;
  const attention = new Attention();

  const finish = () => {
    if (!active) return;
    const controller = engine.performance;
    controller.endPlayback(active.session, active.end === 'done');
    active = undefined;
    lastSpeech = null;
    lastAudioMs = 0;
  };

  const direct = (direction:Direction, session_id?:string) => {
    try {
      const controller = engine.performance;
      if (direction.release) controller.release({});
      else controller.direct({ ...direction, session_id, cue_id:'voice:'+id() });
    } catch (error) { console.warn('[Live2D 导演]', error); }
  };

  const engine:Live2DEngine = new Live2DEngine(canvas, onProgress, {
    manifest: manifest as Manifest,
    listening(dt): Record<string,number> {
      return attention.tick(frame?.phase === 'buffering' ? 0 : dt, !!active || engine.performance.hasActions());
    },
    sample: () => {
      frame = clock();
      const turn = frame && turns.get(turnKey(frame));
      if (active && active.end && turn !== active) finish();
      if (!frame || !turn) {
        return { ...rest, speech_id: lastSpeech, phase: active ? 'buffering' : 'idle', audio_time_ms: lastAudioMs };
      }
      const line = turn.lines.get(frame.sentenceId);
      if (!line) return { ...frame, speech_id: null, audio_time_ms: frame.audioMs };
      const controller = engine.performance;
      if (frame.phase === 'playing' && turn.end !== 'stopped') {
        if (turn !== active) {
          finish();
          const base = Object.fromEntries(engine.control.parameters.map((parameter, i) => [parameter.id, engine.control.lastFinal[i]]));
          controller.start({ session_id: turn.session, motion_style: 'natural' }, base);
          active = turn;
          attention.set('idle');
        }
        if (line.track && !line.bound) {
          try {
            controller.utterance({ session_id: turn.session, speech_id: line.speechId, text: line.track.text,
              clauses: line.track.clauses, affect_timeline: line.track.timeline,
              expect_score: !turn.directed && line.track.expectScore,
              audio_duration_ms: line.durationMs ?? line.track.estimatedMs, audio_duration_final: line.durationMs !== undefined });
            if (line.score) controller.offerScore(line.speechId,line.score.beats);
          } catch (error) {
            console.warn('[Live2D 情绪曲线]', error);
            line.track = undefined;
          }
          line.bound = true;
        }
        for (const direction of turn.directions.splice(0)) direct(direction,turn.session);
        if (line.track && line.bound && performance.now() - lastReport >= 100) {
          const state = controller.state();
          if (state.speech_id === line.speechId && state.clause_started && state.affect_vector) {
            lastReport = performance.now();
            const arm=state.gestures;
            // The final 200ms blend belongs to the background again.
            const reach=state.speech_body && arm.active && arm.phase!=='blend'
              ? {elapsedMs:arm.elapsed_ms!,durationMs:arm.duration_ms!-200} : undefined;
            report({ type: 'avatar.sample', turnId: frame.turnId, generation: frame.generation, sentenceId: frame.sentenceId,
              clause: state.clause, audioMs: frame.audioMs, motionMs: state.motion_ms, committedMs: state.committed_until_ms,
              reach, affect: state.affect_vector, planner: state.planner_state, values: state.values, history: state.history });
          }
        }
      }
      lastSpeech = line.speechId;
      lastAudioMs = frame.audioMs;
      return { ...frame, speech_id: line.speechId, audio_time_ms: frame.audioMs };
    },
  });
  let framing: AvatarLook['framing'] = 'portrait';
  engine.onFramingChanged = value => { framing = value; };
  engine.setFraming(framing);
  await engine.initialize();
  mounted.set(canvas, { engine, frame: () => frame });

  const inConversation = () => !!active || [...turns.values()].some(turn => !turn.end);
  const pointAt = (event:PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const u = (event.clientX-rect.left)/rect.width, v = (event.clientY-rect.top)/rect.height;
    engine.pointAt(u,v);
    attention.point((u-.5)/.34,(.29-v)/.4);
  };
  canvas.addEventListener('pointermove', event => {
    if (event.isPrimary && (engine.performance.tracking || !inConversation() && !engine.performance.hasActions())) pointAt(event);
  });
  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    const controller=engine.performance;
    if (!controller.tracking) {
      if (inConversation() || controller.hasActions()) return;
      controller.direct({action_id:'trace',cue_id:'touch'});
    }
    canvas.setPointerCapture(event.pointerId);
    pointAt(event);
  });

  const examples:MotionStep[][]=[
    [{ms:420,look_x:-.84,look_y:.7},{ms:650,turn:-.6,pitch:.5,brow:.52},{ms:400,look_x:0,look_y:0},
      {ms:850,turn:0,pitch:0,brow:0,tilt:.74,smile:.88,lean:.36}],
    [{ms:600,shift:.84,tilt:-.54,turn:-.3},{ms:480,look_x:-.8,shoulders:.78},{ms:680,lean:.91,smile:.92,look_x:0,shoulders:0}],
    [{ms:420,look_y:-.87,pitch:-.69},{ms:820,shoulders:.64,turn:.65,look_x:.64},
      {ms:360,look_y:.78,look_x:-.52,brow:.52},{ms:680,pitch:.24,look_y:0,turn:0,look_x:0,smile:1,shoulders:0}],
  ];
  const previews = ACTION_CATALOG.actions
    .filter(action => action.kind === 'body' || action.kind === 'gesture')
    .map(action => ({ id:action.id, label:action.label, added:!!action.planner_alias || action.id==='wave',
      variants:action.kind === 'gesture' ? actingVariants[action.id] : bodyMotionVariants[action.id as BodyMotionName] }))
    .sort((a,b) => Number(b.added) - Number(a.added));

  previews.unshift({id:'free',label:'自由编排示例',added:true,variants:['看左上方，回头歪头笑','侧身探头，耸肩靠近','低头侧望，抬眼笑']});
  return {
    previews,
    look: (): AvatarLook => ({ ...engine.performance.getAppearance(), framing }),
    preview(action_id:string, variant:number) {
      if (inConversation()) return false;
      const controller = engine.performance;
      controller.release({});
      if (action_id==='free') controller.direct({motion:examples[variant],cue_id:'preview'});
      else controller.direct({action_id, variant, cue_id:'preview', hold_ms:action_id==='trace'?7900:4200});
      return true;
    },
    receive(event: ConversationEvent) {
      if(event.type==='sight.reaction'){
        if(!active)engine.performance.direct(event.cue==='ponder'?{action_id:'ponder',cue_id:'sight',hold_ms:1900}:
          {cue_id:'sight',motion:[{ms:360,look_x:-.45,tilt:.17,smile:event.cue==='smile'?.95:0},{ms:680,look_x:0,tilt:0,smile:0}]});
        return;
      }
      if(event.type==='listening.state') {
        attention.set(event.state, event.nod && !active);
        return;
      }
      if (event.type === 'session.ended' || event.type === 'session.ready') {
        attention.set('idle');
        finish();
        engine.performance.release({});
        engine.performance.clearConversationHistory();
        turns.clear();
        return;
      }
      if (event.type === 'turn.confirmed') {
        engine.performance.release({});
        attention.set('thinking');
        for (const [key, turn] of turns) if (turn !== active) turns.delete(key);
        turns.set(turnKey(event), { session: id(), lines: new Map(), directions: [] });
        return;
      }
      if (!('turnId' in event) || !('generation' in event)) return;
      const turn = turns.get(turnKey(event));
      if (!turn || turn.end === 'stopped') return;
      switch (event.type) {
        case 'avatar.appearance': {
          if (turn.end) return;
          const { framing: next, ...outfit } = readLook(event.patch);
          if (Object.keys(outfit).length) {
            engine.performance.updateAppearance(outfit);
            engine.performance.appearanceOwned = true;
          }
          if (next) engine.setFraming(next);
          return;
        }
        case 'turn.stop':
          attention.set('idle');
          turn.end = 'stopped';
          if (active === turn) finish();
          else if (!active) engine.performance.release({});
          return;
        case 'turn.done':
          if (!active || active === turn) attention.set('idle');
          turn.end = 'done';
          return;
        case 'sentence.ready':
          turn.lines.set(event.sentenceId, { speechId: id() });
          return;
        case 'avatar.direct':
          if (turn.end) return;
          turn.directed = true;
          if (event.immediate) direct(event.direction);
          else turn.directions.push(event.direction);
          return;
      }
      if (!('sentenceId' in event) || turn.end) return;
      const line = turn.lines.get(event.sentenceId);
      if (!line) return;
      const controller = engine.performance;
      try {
        if (event.type === 'avatar.track') line.track = event;
        if (event.type === 'avatar.score' && !turn.directed && !line.score) {
          line.score = {beats:event.beats};
          if (active===turn && line.bound)
            controller.offerScore(line.speechId,event.beats);
        }
        if (event.type === 'audio.end') {
          line.durationMs = Math.min(90000, Math.max(1, event.totalSamples / 24));
          if (active === turn && line.bound) controller.finishSpeech(line.speechId, line.durationMs);
        }
        if (active !== turn || frame?.sentenceId !== event.sentenceId || !line.bound) return;
        if (event.type === 'avatar.plan') controller.offerPlan({ session_id: turn.session, speech_id: line.speechId, clause: event.clause, plan: event.plan });
        if (event.type === 'avatar.motion') controller.chunk({ session_id: turn.session, start_ms: event.startMs, channels: event.channels, values: event.values });
      } catch (error) { console.warn('[Live2D 表演]', error); }
    },
  };
}

export function avatarSnapshot(canvas: HTMLCanvasElement) {
  const avatar = mounted.get(canvas);
  if (!avatar) return;
  const { engine } = avatar;
  const pose = Object.fromEntries(['ParamMouthOpenY', 'AngleX', 'AngleY', 'AngleZ', 'PositionY', 'key7', 'ParamEyeBallX', 'ParamEyeBallY',
    'Clothes1','Clothes2','Clothes3','Clothes4','Clothes5','key10','key11','key12',
    'LeanInput', 'ShoulderYy', 'Param36', 'Param41', 'Param42', 'Param43', 'Param62', 'Param59', 'Param60', 'Param61', 'Movement2', 'Movement3'].map(key =>
    [key, engine.control.lastFinal[engine.control.indices.get(key)!]]));
  const acting = engine.performance.state();
  return { frame: avatar.frame(), pose, emotion: acting.automatic_emotion, affect: acting.affect,
    action: acting.motion_actions, body: acting.body_action, speechBody: acting.speech_body, semantic:acting.semantic, planHistory: acting.plan_history,
    directives: acting.directives, committedMs: acting.committed_until_ms, fps: engine.fps };
}
