export type Display = { id: string; width: number; height: number; primary: boolean };
export type SightSettings = { display: string; auto: boolean; speak: boolean };
export type SightCounts = { images: number; requests: number; tokens: number; looks: number };
export type Reading = { at: number; automatic: boolean; images: number; tokens: number; requests: number };
export type SightStatus = {
  type: 'sight.status';
  settings?: SightSettings;
  message: string;
  manual: SightCounts;
  automatic: SightCounts;
  left: { images: number; requests: number };
  recent: Reading[];
  busy: boolean;
};
export type SightControl = { type: 'sight.set'; settings?: SightSettings };
export type SightReaction = { type: 'sight.reaction'; cue: 'glance' | 'smile' | 'ponder' };
