import type { SentenceKey, TurnKey } from './protocol.js';
import type { SemanticBeat } from './semantic-acting.js';
import type { AvatarLook } from './appearance.js';

export const motionAxes = ['look_x','look_y','turn','pitch','tilt','lean','shift','shoulders','brow','smile'] as const;
export type MotionStep = Partial<Record<typeof motionAxes[number],number>> & { ms:number };

export function readMotion(value:unknown): MotionStep[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.length || value.length>5) throw Error('动作需要 1 到 5 个阶段。');
  let duration = 0;
  const steps = value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        !Number.isInteger(item.ms) || item.ms < 240 || item.ms > 2400) throw Error('每个动作阶段需要 240 到 2400 毫秒。');
    const step:MotionStep = {ms:item.ms};
    duration += item.ms;
    for (const [field,number] of Object.entries(item)) {
      if (field === 'ms') continue;
      const axis = motionAxes.find(axis => axis===field);
      if (!axis || typeof number!=='number' || !Number.isFinite(number) || Math.abs(number)>1) throw Error('动作参数超出范围。');
      step[axis] = number;
    }
    return step;
  });
  if (duration>8000 || !steps.some(step=>Object.keys(step).length>1)) throw Error('动作轨迹不能为空或超过 8 秒。');
  return steps;
}

export type Direction = {
  motion?: MotionStep[];
  expression?: string;
  emotion?: string;
  action_id?: string;
  param_act?: string;
  intensity?: number;
  hold_ms?: number;
  variant?: number;
  action_strength?: number;
  action_hold_ms?: number;
  param_act_strength?: number;
  release?: true;
};

export type ActingClause = { clause: number; text: string; start_fraction: number };
export type ActingTrack = SentenceKey & {
  type: 'avatar.track';
  text: string;
  clauses: ActingClause[];
  timeline: unknown;
  estimatedMs: number;
  expectScore?: boolean;
};

export type ActingSample = SentenceKey & {
  type: 'avatar.sample';
  clause: number;
  audioMs: number;
  motionMs: number;
  committedMs: number;
  reach?: { elapsedMs:number; durationMs:number };
  affect: number[];
  planner: unknown;
  values: number[];
  history: number[][];
};

export type ActingEvent = ActingTrack
  | (TurnKey & { type: 'avatar.appearance'; patch: Partial<AvatarLook> })
  | (SentenceKey & { type: 'avatar.score'; beats?: SemanticBeat[]; fallback?: 'timeout'|'invalid'|'unavailable' })
  | (TurnKey & { type: 'avatar.direct'; direction: Direction; immediate?: boolean })
  | (SentenceKey & { type: 'avatar.plan'; clause: number; plan: unknown })
  | (SentenceKey & { type: 'avatar.motion'; startMs: number; channels: string[]; values: number[][] });
