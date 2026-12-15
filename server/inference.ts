import { createBreeze, prewarmSpeech, startBreeze } from './breeze.js';
import { loadCharacterVoice } from '../modules/character/voice.js';
import { startActingWorker } from '../modules/live2d/worker.js';

export type InferenceEvent =
  | { service: 'synthesis'; loadMs: number; voiceMs: number; reused: boolean }
  | { service: 'performance'; address: string; version: string }
  | { service: 'synthesis' | 'performance'; error: string };

const detail = (error: unknown) => error instanceof Error ? error.message : String(error);

// Close only processes we launched. Pre-existing endpoints can belong to another project.
export async function launchInference(root: string, signal: AbortSignal, notify: (event: InferenceEvent) => void) {
  try {
    const voice = await loadCharacterVoice(root);
    const start = performance.now();
    const child = await startBreeze(root, signal);
    const loaded = performance.now();
    if (child) {
      const close = () => child.stdin?.end();
      if (signal.aborted) close();
      else signal.addEventListener('abort', close, { once: true });
      child.once('exit', () => {
        if (!signal.aborted) notify({ service: 'synthesis', error: 'Breeze 服务已退出。' });
      });
    }
    signal.throwIfAborted();
    // Do not occupy another running instance's single synthesis slot for warmup.
    if (child) await prewarmSpeech(createBreeze(voice), signal);
    notify({ service: 'synthesis', loadMs: Math.round(loaded - start),
      voiceMs: Math.round(performance.now() - loaded), reused: !child });
  } catch (error) {
    if (!signal.aborted) notify({ service: 'synthesis', error: detail(error) });
  }
  if (signal.aborted) return;
  // Breeze needs its temporary CUDA allocations before the actor is loaded.
  try {
    const actor = await startActingWorker(root, signal);
    if (signal.aborted) return actor.close();
    signal.addEventListener('abort', () => actor.close(), { once: true });
    actor.onExit(() => {
      if (!signal.aborted) notify({ service: 'performance', error: 'Auto Live2D 表演服务已退出。' });
    });
    notify({ service: 'performance', address: actor.address, version: actor.version });
  } catch (error) {
    if (!signal.aborted) notify({ service: 'performance', error: detail(error) });
  }
}
