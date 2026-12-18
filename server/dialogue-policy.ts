import type { Observation } from './asr-worker.js';
import type { Recollection, Delivery } from '../modules/character/experience.js';
import type { Calculation, WebSource } from '../shared/protocol.js';

export type HeardTurn = {
  turnId: number;
  memory?: 'saved' | 'changed' | 'forgotten';
  user: string;
  assistant: string[];
  calculation?: Calculation;
  sources?: WebSource[];
  interrupted?: { sentenceId: number; playedMs: number; prefix?: string };
};

export type DialogueContext = {
  visual?:{auto:boolean;scenes:string[]};
  lastInitiative?:{text:string;afterTurn:number};
  speechMemories?: NonNullable<DialogueContext['character']>['memories'];
  recollection?: Recollection;
  preferences?: string[];
  revision?: number;
  system: string;
  history: readonly HeardTurn[];
  character?: {
    persona: string;
    relationship: { self: string; bond: string; address?: string; nickname?: string };
    memories: readonly { kind: string; label: string; content: string; recordedAt?: string }[];
  };
};
export interface ContextProvider {
  readonly revision?: number;
  visibleHistory?(history: readonly HeardTurn[]): readonly HeardTurn[];
  beginSession?(temporary?: boolean): void;
  associate?(fact:string,signal:AbortSignal):Promise<{summary:string;when:string}[]>;
  snapshot(history: readonly HeardTurn[], latestUser: string, current?: HeardTurn): DialogueContext;
  enrich?(snapshot: DialogueContext, turn: HeardTurn, signal: AbortSignal): Promise<void>;
  memory?(turn: HeardTurn, action: string, args: Record<string, unknown>): unknown;
  confirm?(turn: HeardTurn, source?: 'voice' | 'text'): void;
  delivered?(turn: HeardTurn, delivery: Delivery): void;
  supersede?(turn: HeardTurn): void;
  excludeResult?(turn: HeardTurn): void;
  heard?(turn: HeardTurn): Promise<void>;
}

export const conversationContext: ContextProvider = {
  snapshot: (history) => ({
    system:
      '你是一个中文语音助手。用自然、简洁的普通话回答，优先用一到两句。' +
      '用户改口时，应用新条件并保留仍有效的旧条件。历史里的助手内容是用户实际看到或完整听到的回复。',
    history: structuredClone(history.slice(-12)),
  }),
};

export const clean = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

export const candidateText = (raw: string) => raw.trim().replace(/[。]+$/u, '');
export function normalizedForEcho(text: string) {
  return clean(text).replace(/[零一二三四五六七八九两]/gu, (number) =>
    String('零一二三四五六七八九'.indexOf(number === '两' ? '二' : number)),
  );
}

export function isEcho(
  observation: Pick<Observation, 'text' | 'echoRatio'>,
  reference: string,
  afterQuestion = false,
) {
  const heard = normalizedForEcho(observation.text);
  const spoken = normalizedForEcho(reference);
  if (!spoken) return observation.echoRatio >= 0.72;
  if (observation.echoRatio >= 0.65) return true;
  if (
    heard.length >= 2 &&
    (!afterQuestion || heard.length > 3 || observation.echoRatio > 0.3) &&
    spoken.includes(heard)
  )
    return true;
  if (heard.length < 4) return false;
  const minMatch = Math.max(3, Math.ceil(heard.length * 0.65));
  for (let i = 0; i <= heard.length - minMatch; i++) {
    if (spoken.includes(heard.slice(i, i + minMatch))) return true;
  }
  // A residual echo can change one or two ASR characters even when the timing
  // and the rest of the phrase match our playback.
  const allowed = Math.max(1, Math.floor(heard.length * 0.34));
  for (let offset = 0; offset <= spoken.length - heard.length; offset++) {
    let differences = 0;
    for (let i = 0; i < heard.length && differences <= allowed; i++) {
      if (heard[i] !== spoken[offset + i]) differences++;
    }
    if (differences <= allowed) return true;
  }
  return false;
}

export const timing = { duck: 100, hold: 190, stable: 200, maxPendingVoice: 240, brief: 1500, nod: 8000 };
export const nearVoiceMs = (o: Observation) => o.voicedMs * (1 - o.echoRatio);
export function endpointMs(o: Observation, _question = false, adjustment = 0) {
  // Only acoustic timing. The model may listen through an endpoint.
  return Math.max(350, Math.min(1030, (o.voicedMs < 1400 ? 920 : 790) + adjustment));
}
