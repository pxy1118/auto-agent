import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as ort from 'onnxruntime-node';

export const assets = {
  'vocab.txt': '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
  'model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
};
export const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
export interface Encoder {
  encode(text: string): Promise<Float32Array>;
  close?(): void;
}

// BertTokenizer, case-sensitive Chinese WordPiece. CLS pooling as in BGE.
export function tokenize(text: string, vocab: Map<string, number>) {
  const ids = [vocab.get('[CLS]')!];
  for (const [word] of text
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .matchAll(/[\p{Script=Han}\p{P}\p{S}]|[^\s\p{Script=Han}\p{P}\p{S}]+/gu)) {
    const parts: number[] = [];
    let start = 0;
    while (start < word.length) {
      let end = Math.min(start + 100, word.length),
        id: number | undefined;
      while (end > start) {
        id = vocab.get((start ? '##' : '') + word.slice(start, end));
        if (id !== undefined) break;
        end--;
      }
      if (id === undefined) {
        parts.splice(0, parts.length, vocab.get('[UNK]')!);
        break;
      }
      parts.push(id);
      start = end;
    }
    ids.push(...parts);
    if (ids.length >= 159) break;
  }
  return [...ids.slice(0, 159), vocab.get('[SEP]')!];
}

export class Bge implements Encoder {
  private constructor(
    private readonly session: ort.InferenceSession,
    private readonly vocab: Map<string, number>,
  ) {}
  static async open(path: string) {
    const [words, model] = await Promise.all(
      Object.entries(assets).map(async ([file, sha]) => {
        const bytes = await readFile(join(path, file));
        if (digest(bytes) !== sha) throw Error('记忆模型校验失败 ' + file);
        return bytes;
      }),
    );
    const vocab = new Map(
      words
        .toString('utf8')
        .split(/\r?\n/)
        .map((w, i) => [w, i]),
    );
    return new Bge(await ort.InferenceSession.create(model, { intraOpNumThreads: 2, interOpNumThreads: 1 }), vocab);
  }
  async encode(text: string) {
    const ids = tokenize(text, this.vocab);
    const tensor = (values: number[]) => new ort.Tensor('int64', BigInt64Array.from(values, BigInt), [1, ids.length]);
    const outputs = await this.session.run({
      input_ids: tensor(ids),
      attention_mask: tensor(ids.map(() => 1)),
      token_type_ids: tensor(ids.map(() => 0)),
    });
    const cls = (outputs.last_hidden_state.data as Float32Array).slice(0, 512);
    const norm = Math.hypot(...cls);
    if (!norm || !Number.isFinite(norm)) throw Error('无效记忆向量');
    return cls.map((x) => x / norm);
  }
  close() {
    void this.session.release().catch(() => {});
  }
}
