import type { Parameter } from './controller';

/** Slow sine applied to physics SOURCE inputs while the character is idle.
 * These are additive offsets; Controller.evaluate() owns the base pose.
 * Phase is in radians. Amplitudes are absolute parameter units. */
export interface IdlePhysicsEntry { id: string; hz: number; amp: number; phase: number }

/** Post-physics sine applied to physics OUTPUT parameters (skirt/chest/hair/tail).
 * `amp` is a fraction of the parameter's half range (±1 params: 0.14 = 0.14).
 * `spread` offsets the phase per group member so the wave travels root -> tip. */
export interface PhysicsWaveEntry { prefix: string; amp: number; hz: number; phase: number; spread: number }

export interface ResolvedPhysicsWave {
  index: number; min: number; max: number;
  amp: number; hz: number; phase: number; spread: number; order: number;
}

export interface PhysicsModelPort {
  getParameterValueByIndex(index: number): number;
  setParameterValueByIndex(index: number, value: number): void;
}

/** ParamBreath already has its own breath sine in Controller.evaluate(), so
 * idle physics only adds the slow weight-shift channels here. Amplitudes were
 * softened after the first visual pass (the pack values read as too floaty on
 * the full-height stage). */
export const IDLE_PHYSICS: readonly IdlePhysicsEntry[] = [
  { id: 'PositionZ', hz: 0.09, amp: 1.4, phase: 0.3 },
  { id: 'PositionY', hz: 0.17, amp: 1.0, phase: 0.4 },
];

/** Measured against the same model the Coo pack uses; reimplemented from its
 * documented values (no AGPL code copied). Skirt amplitudes were halved after
 * the first visual pass: the pack is tuned for a ~200 px desktop pet, while
 * this stage renders the full body, so the same percentages look exaggerated. */
export const PHYSICS_WAVES: readonly PhysicsWaveEntry[] = [
  { prefix: 'SkirtX', amp: 0.07, hz: 0.11, phase: 0, spread: 0.05 },
  { prefix: 'SkirtLayerX', amp: 0.06, hz: 0.11, phase: 0.05, spread: 0.04 },
  { prefix: 'SkirtY', amp: 0.05, hz: 0.25, phase: 0.50, spread: 0.06 },
  { prefix: 'SkirtLayerY', amp: 0.04, hz: 0.25, phase: 0.55, spread: 0.05 },
  { prefix: 'ChestX', amp: 0.10, hz: 0.11, phase: 0.03, spread: 0.03 },
  { prefix: 'ChestY', amp: 0.08, hz: 0.25, phase: 0.10, spread: 0.03 },
  { prefix: 'FrontHair', amp: 0.05, hz: 0.13, phase: 0, spread: 0.07 },
  { prefix: 'LateHair', amp: 0.06, hz: 0.11, phase: 0.20, spread: 0.07 },
  { prefix: 'ShortPonytailX', amp: 0.13, hz: 0.14, phase: 0.35, spread: 0.08 },
  { prefix: 'ShortPonytailY', amp: 0.09, hz: 0.19, phase: 0.55, spread: 0.07 },
];

const TAU = Math.PI * 2;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const sine = (timeSec: number, amp: number, hz: number, phase: number) => amp * Math.sin(TAU * hz * timeSec + phase);

const parameterMap = (parameters: Parameter[]) => {
  const map = new Map<string, Parameter>();
  for (const parameter of parameters) map.set(parameter.id, parameter);
  return map;
};

/** Additive offsets for idle physics inputs. Only real physicsInput channels
 * with an explicit manual/action override are skipped (the override wins). */
export function idlePhysicsOffsets(parameters: Parameter[], indices: ReadonlyMap<string, number>, timeSec: number, blocked?: ReadonlySet<string>): [number, number][] {
  const map = parameterMap(parameters);
  const offsets: [number, number][] = [];
  for (const entry of IDLE_PHYSICS) {
    const parameter = map.get(entry.id);
    const index = indices.get(entry.id);
    if (!parameter || index === undefined || !parameter.physicsInput) continue;
    if (blocked?.has(entry.id)) continue;
    offsets.push([index, sine(timeSec, entry.amp, entry.hz, entry.phase)]);
  }
  return offsets;
}

/** Resolve prefix groups to the model's actual physics OUTPUT parameters. */
export function resolvePhysicsWaves(parameters: Parameter[]): ResolvedPhysicsWave[] {
  const resolved: ResolvedPhysicsWave[] = [];
  for (const entry of PHYSICS_WAVES) {
    const members = parameters
      .map((parameter, index) => ({ parameter, index }))
      .filter(({ parameter }) => parameter.physicsOutput && parameter.id.startsWith(entry.prefix));
    members.forEach(({ parameter, index }, order) => {
      resolved.push({ index, min: parameter.min, max: parameter.max, amp: entry.amp, hz: entry.hz, phase: entry.phase, spread: entry.spread, order });
    });
  }
  return resolved;
}

/** Add the post-physics sine on top of the value physics already wrote.
 * Physics rewrites its outputs every frame, so this never accumulates. */
export function applyPhysicsWaves(model: PhysicsModelPort, waves: readonly ResolvedPhysicsWave[], timeSec: number): number {
  let written = 0;
  for (const wave of waves) {
    const halfRange = (wave.max - wave.min) / 2;
    const offset = sine(timeSec, wave.amp * halfRange, wave.hz, wave.phase + wave.spread * wave.order);
    model.setParameterValueByIndex(wave.index, clamp(model.getParameterValueByIndex(wave.index) + offset, wave.min, wave.max));
    written++;
  }
  return written;
}

/** Capability report for `capabilities.get`. */
export function physicsEffectCapabilities(parameters: Parameter[]) {
  const present = new Set(parameters.map(parameter => parameter.id));
  return {
    idle: IDLE_PHYSICS.map(entry => ({ ...entry, available: present.has(entry.id) })),
    waves: PHYSICS_WAVES.map(entry => ({
      ...entry,
      members: parameters.filter(parameter => parameter.physicsOutput && parameter.id.startsWith(entry.prefix)).map(parameter => parameter.id),
    })),
  };
}
