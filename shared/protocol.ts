import type { ActingEvent, ActingSample } from './acting.js';
import type { AvatarLook } from './appearance.js';
import type { DshAnswer, DshPrompt } from './dsh.js';

export const MIC_RATE = 16_000;
export const MIC_FRAME_MS = 20;
export const MIC_FRAME_BYTES = MIC_RATE * MIC_FRAME_MS / 1000 * 2;
export const SPEECH_RATE = 24_000;
export const AUDIO_HEADER_BYTES = 16;
export const MAX_TEXT_LENGTH = 4_000;

export type Mode = 'auto' | 'native' | 'single';
export type InputSource = 'voice' | 'text';
export type Calculation = { expression: string; value: number };
export type WebSource = { title: string; url: string };
export type TurnKey = { turnId: number; generation: number };
export type TaskState = TurnKey & {
  type: 'task.state'; id: string; state: 'running' | 'waiting' | 'ended' | 'cancelled';
  version?: number; silent?: boolean; stage?: string;
  operation?: 'dispatch'|'result'|'consumed'|'continue_task'|'steer_task'|'pause_task'|'resume_task'|'cancel_task'|'set_delivery';
  tool?:string; ok?:boolean;
  message: string; result?: string; sources?: WebSource[]; background?: boolean;
};
export type SentenceKey = TurnKey & { sentenceId: number };
export type PlaybackPhase = 'started' | 'progress' | 'finished' | 'stopped' | 'underrun' | 'held' | 'resumed';
export type Listening = 'idle' | 'listening' | 'hesitating' | 'thinking';
export type PlaybackReceipt = SentenceKey & {
  type: 'playback';
  phase: PlaybackPhase;
  playedSamples: number;
};
export type ClientMessage =
  | import('./sight.js').SightControl
  | { type: 'avatar.state'; state: AvatarLook | null; turnId?: number; generation?: number }
  | { type: 'start'; mode?: Mode; voice?: boolean; preview?: boolean; temporary?: boolean }
  | { type: 'preview'; enabled: boolean }
  | { type: 'task.read'; id: string }
  | { type: 'voice'; enabled: boolean }
  | { type: 'user.text'; text: string }
  | { type: 'task.cancel'; id: string }
  | { type: 'dsh.answer'; id: string; answer: DshAnswer }
  | { type: 'stop' }
  | PlaybackReceipt | ActingSample;

export type ConversationEvent =
  | import('./sight.js').SightStatus | import('./sight.js').SightReaction
  | { type: 'listening.state'; state: Listening; nod?: boolean }
  | ({ type: 'speech.duck' | 'speech.hold' | 'speech.resume' | 'speech.cancel' | 'speech.retract'; onsetAt?: number } & TurnKey)
  | ({ type: 'task.announcement'; id: string } & TurnKey)
  | { type:'preview.state'; state:'started'|'reused'|'discarded'|'failed'; utteranceId:number; revision:number }
  | { type:'speech.prefix'; turnId:number; sentenceId:number; text:string }
  | ActingEvent
  | ({type:'memory.updated';memory:'saved'|'changed'|'forgotten'}&TurnKey)
  | TaskState
  | { type: 'session.ready'; mode: Mode }
  | { type: 'session.voice'; enabled: boolean; requested: boolean; failure?: string }
  | { type: 'user.started'; onsetAt: number }
  | { type: 'user.partial'; text: string; utteranceId?: number; revision?: number }
  | { type: 'user.ignored'; reason: 'backchannel' | 'echo' | 'empty' | 'uncertain' }
  | { type: 'recognition.final'; engine: 'fun-asr-nano'; changed: boolean; decodeMs?: number }
  | ({ type: 'turn.confirmed'; text: string; source: InputSource; initiative?: boolean; endpointAt: number; endOfSpeechAt: number; strategy: Mode;
       memory?: 'saved' | 'changed' | 'forgotten' } & TurnKey)
  | ({ type: 'speech.fallback'; playedMs: number } & TurnKey)
  | ({ type: 'turn.stop'; reason: 'interruption' | 'ended' | 'error'; onsetAt?: number } & TurnKey)
  | ({ type: 'turn.done' } & TurnKey)
  | ({ type: 'model.first'; role: 'analysis' | 'speech' } & TurnKey)
  | ({ type: 'thought.tools'; tools: string[] } & TurnKey)
  | ({ type: 'analysis.ready'; sourced: boolean; calculation?: Calculation } & TurnKey)
  | ({ type: 'reply.sources'; sources: WebSource[] } & TurnKey)
  | ({ type: 'dsh.tool'; name: string } & TurnKey)
  | ({ type: 'dsh.prompt'; prompt: DshPrompt; taskId?: string } & TurnKey)
  | ({ type: 'dsh.prompt.closed'; id: string } & TurnKey)
  | ({ type: 'dsh.result'; text: string } & TurnKey)
  | ({ type: 'sentence.ready'; text: string; kind: 'setup' | 'answer' | 'direct' } & SentenceKey)
  | ({ type: 'reply.delta'; text: string } & TurnKey)
  | ({ type: 'audio.first' } & SentenceKey)
  | ({ type: 'audio.end'; totalSamples: number; pauseMs: number } & SentenceKey)
  | ({ type: 'playback'; phase: PlaybackPhase; playedSamples: number; audioMs: number } & SentenceKey)
  | { type: 'error'; message: string; fatal?: boolean }
  | { type: 'session.ended' };

export type TimedEvent = ConversationEvent & { at: number };

export interface ConversationEventSink {
  publish(event: TimedEvent): void;
}
