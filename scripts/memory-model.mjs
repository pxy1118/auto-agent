import { assets, digest } from '../dist/modules/character/embedding.js';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
const dir = 'models/bge-small-zh-v1.5';
const repo = 'https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781/';
await mkdir(dir, { recursive: true });
for (const [name, hash] of Object.entries(assets)) {
  const path = join(dir, name);
  if (
    await readFile(path).then(
      (data) => digest(data) === hash,
      () => false,
    )
  ) {
    console.log('已校验', path);
    continue;
  }
  const res = await fetch(repo + (name.endsWith('onnx') ? 'onnx/' : '') + name, {
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw Error('下载失败 ' + res.status);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (digest(bytes) !== hash) throw Error('SHA-256 不一致 ' + path);
  const temp = path + '.' + process.pid + '.tmp';
  await writeFile(temp, bytes, { flag: 'wx' });
  await rename(temp, path);
  console.log('已安装', path);
}
