import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { MIC_RATE } from '../shared/protocol.js';

export const nanoDirectory = 'sherpa-onnx-funasr-nano-int8-2025-12-30';
export const nanoFiles = [
  'encoder_adaptor.int8.onnx', 'llm.int8.onnx', 'embedding.int8.onnx',
  'Qwen3-0.6B/tokenizer.json', 'Qwen3-0.6B/merges.txt', 'Qwen3-0.6B/vocab.json',
];

export type NanoInput = { id: number; samples: Float32Array };
export type NanoResult =
  | { type: 'ready' }
  | { type: 'decoded'; id: number; text: string; decodeMs: number }
  | { type: 'error'; message: string };

export function createNanoRecognizer(directory: string, threads = 4) {
  const { OfflineRecognizer } = createRequire(import.meta.url)('sherpa-onnx-node');
  const recognizer = new OfflineRecognizer({
    featConfig: { sampleRate: MIC_RATE, featureDim: 80 },
    modelConfig: {
      funasrNano: {
        encoderAdaptor: join(directory, 'encoder_adaptor.int8.onnx'),
        llm: join(directory, 'llm.int8.onnx'),
        embedding: join(directory, 'embedding.int8.onnx'),
        tokenizer: join(directory, 'Qwen3-0.6B'),
        language: '中文',
        itn: true,
        maxNewTokens: 192,
        temperature: 0.000001,
      },
      numThreads: threads,
      provider: 'cpu',
    },
    decodingMethod: 'greedy_search',
  });
  return (samples: Float32Array): string => {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: MIC_RATE, samples });
    recognizer.decode(stream);
    return (recognizer.getResult(stream).text as string).trim();
  };
}

if (parentPort) {
  const port = parentPort;
  try {
    const { directory, threads } = workerData as { directory: string; threads: number };
    const decode = createNanoRecognizer(directory, threads);
    decode(new Float32Array(MIC_RATE / 4));
    port.on('message', ({ id, samples }: NanoInput) => {
      const started = performance.now();
      try {
        const text = decode(samples);
        port.postMessage({ type: 'decoded', id, text, decodeMs: Math.round(performance.now() - started) } satisfies NanoResult);
      } catch (error) {
        port.postMessage({ type: 'error', message: 'Fun-ASR-Nano 解码失败。' + String(error) } satisfies NanoResult);
      }
    });
    port.postMessage({ type: 'ready' } satisfies NanoResult);
  } catch (error) {
    port.postMessage({ type: 'error', message: String(error) } satisfies NanoResult);
  }
}
