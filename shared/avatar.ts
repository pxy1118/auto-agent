import type { SentenceKey } from './protocol.js';

export type SpeechPose = {
  mouth: number;
  energy: number;
  beat: number;
  bodyBeat: number;
};

export type AvatarFrame = SentenceKey & SpeechPose & {
  audioMs: number;
  phase: 'playing' | 'buffering';
};

