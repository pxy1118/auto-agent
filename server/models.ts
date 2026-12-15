import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { nanoDirectory, nanoFiles } from './nano.js';

const release = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/';

function command(file: string, args: string[], signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { stdio: 'inherit', windowsHide: true, signal });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(Error(file + ' 返回状态 ' + code)));
  });
}

async function download(filename: string, destination: string, sha256: string, signal: AbortSignal, base = release) {
  const partial = destination + '.download';
  try {
    await command('curl.exe', ['--fail', '--silent', '--show-error', '--location', '--retry', '2',
      '--max-time', '240', '--output', partial, base + filename], signal);
    const hash = createHash('sha256');
    for await (const data of createReadStream(partial)) hash.update(data);
    if (hash.digest('hex') !== sha256) throw Error(filename + ' 的 SHA-256 校验失败。');
    await rename(partial, destination);
  } finally {
    await rm(partial, { force: true });
  }
}

export async function asrAssets(root: string, signal: AbortSignal) {
  const directory = join(root, 'models');
  const vadDir = join(directory, 'fsmn-vad');
  const vadPath = process.env.AUTO_AGENT_VAD_MODEL || join(vadDir, 'model_quant.onnx');
  await mkdir(directory, { recursive: true });
  if (process.env.AUTO_AGENT_VAD_MODEL) {
    if (!existsSync(vadPath) || !existsSync(join(dirname(vadPath), 'am.mvn')))
      throw Error('请提供 FunASR FSMN-VAD ONNX 文件和同目录下的 am.mvn。');
  } else {
    await mkdir(vadDir, { recursive: true });
    const base = 'https://www.modelscope.cn/models/iic/speech_fsmn_vad_zh-cn-16k-common-onnx/resolve/master/';
    for (const [file, hash] of Object.entries({
      'model_quant.onnx': '5289eb2aa3c9af2d7a4284bcfa7c3ceb81d360814ed4203239b6c5d0569da8a1',
      'am.mvn': '6820fef9687708c4fc3fab2530179c8fcea6262daa25514380056cd8f6eb1754',
    })) {
      const path = join(vadDir, file);
      if (!existsSync(path)) await download(file, path, hash, signal, base);
    }
  }
  return { modelDir: await nanoAssets(directory, signal), vadPath };
}

async function nanoAssets(directory: string, signal: AbortSignal) {
  const override = process.env.AUTO_AGENT_NANO_MODEL;
  const modelDir = override || join(directory, nanoDirectory);
  const complete = () => nanoFiles.every(file => existsSync(join(modelDir, file)));
  if (complete()) return modelDir;
  if (override) throw Error('配置的 Fun-ASR-Nano 权重目录不完整。');
  console.log('正在准备 Fun-ASR-Nano INT8 权重（约 842 MB）…');
  const filename = nanoDirectory + '.tar.bz2';
  const archive = join(directory, filename);
  await download(filename, archive, 'eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b', signal);
  await command('tar.exe', ['-xf', archive, '-C', directory], signal);
  if (!complete()) throw Error('Fun-ASR-Nano 权重目录不完整。');
  await rm(archive, { force: true });
  return modelDir;
}
