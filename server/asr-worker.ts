import { FsmnVad } from './fsmn-vad.js';
import { availableParallelism } from 'node:os';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { MIC_FRAME_MS, MIC_RATE } from '../shared/protocol.js';
import { PlaybackEcho } from './echo.js';
import { candidateText } from './dialogue-policy.js';
import { SpeechSegmenter, type Window } from './speech-segmenter.js';
import type { NanoInput, NanoResult } from './nano.js';

export type AsrInput =
  | { type: 'heard'; session: number; id: number; samples: Float32Array }
  | { type: 'frame'; pcm: ArrayBuffer; session: number; receivedAt: number }
  | { type: 'finish'; session: number; segment: number; minimumSilenceMs: number; recheckShortAudio?: boolean }
  | { type: 'reset'; session: number };

export type Observation = {
  type: 'observation' | 'final';
  session: number;
  segment: number;
  text: string;
  at: number;
  onsetAt: number;
  lastVoiceAt: number;
  elapsedMs: number;
  voicedMs: number;
  silenceMs: number;
  stableMs: number;
  echoRatio: number;
  decodeMs?: number;
  revision?: number;
  recentEcho?: number;
  independentMs?: number;
  pendingVoiceMs?: number;
  unreliable?: boolean;
  rolling?: boolean;
  diagnostics?: string;
};

export type AsrOutput =
  | { type: 'heard'; session: number; id: number; text: string }
  | Observation
  | { type: 'ready' | 'error'; message?: string }
  | { type: 'resumed'; session: number; segment: number };

type FrameInput = Extract<AsrInput, { type: 'frame' }>;
const frameSamples = (MIC_RATE * MIC_FRAME_MS) / 1000;
const preRoll = 20;
type AudioFrame = { samples: Float32Array; echoLikely: boolean; at: number; votes: number };
const tail = 6;

async function run() {
  const port = parentPort!;
  const { modelDir, vadPath } = workerData as { modelDir: string; vadPath: string };
  const vad = await FsmnVad.open(vadPath);
  const delayed: AudioFrame[] = [];
  const threads = Math.min(8, Math.max(2, availableParallelism() - 3));
  const decoder = new Worker(new URL('./nano.js', import.meta.url), { workerData: { directory: modelDir, threads } });

  let session = 0;
  const echo = new PlaybackEcho();
  let segment = 0;
  let frame = 0;
  let lead: AudioFrame[] = [];
  let nextId = 0;
  let decoding:
    | { id: number; session: number; segment: number; window?: Window; heard?: number; checking?: number }
    | undefined;
  let pending: Extract<AsrInput, { type: 'heard' }> | undefined;
  let active:
    | {
        onsetAt: number;
        firstFrame: number;
        lastVoiceFrame: number;
        lastVoiceAt: number;
        voiced: number;
        echo: number;
        text: string;
        stableFrame: number;
        lastFrameAt: number;
        speech: SpeechSegmenter;
        recent: number[];
        independent: number;
        lastContentFrame: number;
        decodeMs?: number;
        finishing: boolean;
        recheckShortAudio?: boolean;
      }
    | undefined;

  function timing() {
    const a = active!;
    return {
      session,
      segment,
      onsetAt: a.onsetAt,
      lastVoiceAt: a.lastVoiceAt,
      at: a.lastFrameAt,
      elapsedMs: (frame - a.firstFrame + 1) * MIC_FRAME_MS,
      voicedMs: a.voiced * MIC_FRAME_MS,
      silenceMs: (frame - a.lastVoiceFrame) * MIC_FRAME_MS,
      stableMs: (frame - a.stableFrame) * MIC_FRAME_MS,
      echoRatio: a.echo / Math.max(a.voiced, 1),
      independentMs: a.independent * MIC_FRAME_MS,
      pendingVoiceMs: Math.max(0, a.lastContentFrame - a.speech.through) * MIC_FRAME_MS,
      recentEcho: a.recent.reduce((v, b) => v + b, 0) / Math.max(1, a.recent.length),
      revision: a.speech.revision,
      unreliable: a.speech.unreliable,
      rolling: a.speech.rolling,
      diagnostics: a.speech.diagnostics,
    };
  }

  function observe() {
    port.postMessage({ type: 'observation', text: active!.text, ...timing() } satisfies AsrOutput);
  }

  function resume() {
    active!.finishing = false;
    active!.recheckShortAudio = false;
    port.postMessage({ type: 'resumed', session, segment } satisfies AsrOutput);
  }

  function through() {
    const a = active!;
    // FSMN-VAD already includes its closing hangover. A pending decode can
    // cover all speech before we collect the optional padding. Don't decode
    // the whole window again just to append a few silent frames.
    if (a.speech.through >= a.lastVoiceFrame && !a.speech.unreliable && !/[a-z]\s*$/iu.test(a.text))
      return a.speech.through;
    return Math.min(frame, a.lastVoiceFrame + tail);
  }

  function complete() {
    const { text, decodeMs } = active!;
    port.postMessage({ type: 'final', text, decodeMs, ...timing() } satisfies AsrOutput);
    active = undefined;
    // Keep streaming context and pending lookahead across dialogue turns.
    queueDecode();
  }

  function queueDecode() {
    const a = active;
    if (decoding) return;
    if (!a) {
      if (pending) {
        const { samples, id } = pending;
        pending = undefined;
        decoding = { id: ++nextId, session, segment, heard: id };
        decoder.postMessage({ id: decoding.id, samples } satisfies NanoInput, [samples.buffer]);
      }
      return;
    }
    const head = through();
    if (a.speech.through >= head) {
      if (a.finishing && a.recheckShortAudio) {
        a.recheckShortAudio = false;
        const samples = a.speech.shortClip(a.lastContentFrame);
        if (samples) {
          decoding = { id: ++nextId, session, segment, checking: a.lastVoiceFrame };
          decoder.postMessage({ id: decoding.id, samples } satisfies NanoInput, [samples.buffer]);
          return;
        }
      }
      if (a.finishing) complete();
      return;
    }
    const first = a.decodeMs === undefined;
    const elapsed = frame - a.firstFrame;
    const quiet = frame - a.lastVoiceFrame >= tail;
    const refresh = first ? elapsed >= 8 : head - a.speech.through >= Math.min(32, 11 + Math.floor(elapsed / 18));
    const pureEcho = a.echo >= 5 && a.independent < 3 && a.recent.every(Boolean);
    if (pureEcho && !a.finishing) return;
    if (pureEcho && a.finishing) {
      a.text = '';
      complete();
      return;
    }
    const batch = a.speech.next(head, a.finishing || quiet || refresh);
    if (!batch) return;
    const { samples, window } = batch;
    decoding = { id: ++nextId, session, segment, window };
    decoder.postMessage({ id: decoding.id, samples } satisfies NanoInput, [samples.buffer]);
  }

  const fail = (message: string) => port.postMessage({ type: 'error', message } satisfies AsrOutput);
  // ONNX runs asynchronously. Serialize both ports so a reset, finish or
  // decoder completion cannot overtake a microphone packet in flight.
  let chain = Promise.resolve();
  let failed = false;
  function enqueue(job: () => void | Promise<void>) {
    chain = chain.then(() => failed ? undefined : job()).catch(error => {
      failed = true;
      fail(String(error));
    });
  }
  decoder.on('message', (result: NanoResult) => enqueue(() => {
    if (result.type === 'ready') {
      port.postMessage({ type: 'ready' } satisfies AsrOutput);
      return;
    }
    if (result.type === 'error') return fail(result.message);
    const job = decoding;
    if (!job || job.id !== result.id) return;
    decoding = undefined;
    const a = active;
    if (job.heard !== undefined && job.session === session) {
      port.postMessage({ type: 'heard', id: job.heard, text: result.text, session } satisfies AsrOutput);
    } else if (a && job.session === session && job.segment === segment && job.checking !== undefined) {
      if (a.finishing && a.lastVoiceFrame === job.checking && result.text.trim() && !a.text.trim()) {
        a.text = result.text;
        a.decodeMs = result.decodeMs;
      }
    } else if (a && job.session === session && job.segment === segment && job.window) {
      a.speech.accept(job.window, result.text);
      const changed = a.text !== a.speech.text;
      if (changed && candidateText(a.text) !== candidateText(a.speech.text)) a.stableFrame = frame;
      a.text = a.speech.text;
      a.decodeMs = result.decodeMs;
      if (a.finishing && changed) resume();
      observe();
    }
    queueDecode();
  }));
  decoder.on('error', error => fail(error.message));
  decoder.on('exit', () => fail('Fun-ASR-Nano 解码线程已退出。'));

  port.on('message', (input: AsrInput) => enqueue(() => {
    if (input.type === 'reset') {
      session = input.session;
      frame = 0;
      pending = undefined;
      lead = [];
      active = undefined;
      delayed.length = 0;
      vad.reset();
      echo.reset();
      return;
    }
    if (input.session !== session) return;
    if (input.type === 'heard') {
      pending = input;
      queueDecode();
      return;
    }
    if (input.type === 'finish') {
      if (!active || input.segment !== segment) return;
      if (timing().silenceMs + MIC_FRAME_MS < input.minimumSilenceMs) {
        resume();
        return;
      }
      active.finishing = true;
      active.recheckShortAudio = input.recheckShortAudio;
      queueDecode();
      return;
    }
    return acceptFrame(input);
  }));

  async function acceptFrame(input: FrameInput) {
    const pcm = new Int16Array(input.pcm);
    const samples = Float32Array.from(pcm.subarray(0, frameSamples), value => value / 32768);
    const echoLikely = echo.filter(samples, pcm.length > frameSamples ? pcm.subarray(frameSamples) : undefined);
    delayed.push({ samples, echoLikely, at: input.receivedAt, votes: 0 });
    const result = await vad.accept(samples);
    if (!result) return;
    const { speaking, votes } = result;
    const packet = delayed.shift()!;
    packet.votes = votes;
    frame++;
    if (!speaking) {
      lead.push(packet);
      if (lead.length > preRoll) lead.shift();
      if (!active) return;
    }
    if (!active) {
      const audioStart = frame - lead.length;
      const onset = lead.slice(-9);
      active = {
        onsetAt: onset.find(f => f.votes)?.at ?? packet.at,
        firstFrame: frame - onset.length,
        lastVoiceFrame: frame,
        lastVoiceAt: packet.at,
        lastFrameAt: packet.at,
        voiced: 0,
        echo: 0,
        text: '',
        stableFrame: frame,
        speech: new SpeechSegmenter(audioStart, lead.map(f => f.samples)),
        recent: [],
        independent: 0,
        lastContentFrame: frame,
        finishing: false,
      };
      segment++;
    }
    active.lastFrameAt = packet.at;
    if (speaking) {
      // Count the evidence used to confirm each onset, including after a
      // pause. The PCM itself is already in SpeechSegmenter.
      if (lead.length) {
        const onset = lead.slice(-9);
        onset.forEach((f, i) => {
          if (f.votes) evidence(f, frame - onset.length + i);
        });
        lead = [];
      }
      active.lastVoiceFrame = frame;
      active.lastVoiceAt = packet.at;
      evidence(packet, frame);
      if (active.finishing) resume();
    }
    active.speech.append(frame, packet.samples, frame - active.lastVoiceFrame);
    if (frame % 2 === 0 || active.voiced <= 12) observe();
    queueDecode();
  }

  function evidence({ samples, echoLikely, votes }: AudioFrame, index: number) {
    const a = active!;
    a.voiced++;
    // Count only model-positive, energetic, non-echo 10 ms intervals for
    // interruption. The release tail is still included in the ASR audio.
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const independent = votes > 0 && !echoLikely && energy > samples.length * 0.006 ** 2;
    if (independent) {
      a.independent += votes / 2;
      a.lastContentFrame = index;
    }
    if (echoLikely || independent) {
      a.recent.push(Number(echoLikely));
      if (a.recent.length > 12) a.recent.shift();
    }
    if (echoLikely) a.echo++;
  }
}

if (parentPort) {
  run().catch(error => parentPort!.postMessage({ type: 'error', message: String(error) } satisfies AsrOutput));
}
