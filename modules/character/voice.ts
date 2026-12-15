import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type ReferenceVoice = { speaker: 'da_fei_yu'; audio: Blob; text: string };

export async function loadCharacterVoice(root: string): Promise<ReferenceVoice> {
  const directory = process.env.AUTO_AGENT_VOICE_DIR || join(root, 'models', 'voices', 'da_fei_yu');
  const [audio, transcript, description] = await Promise.all(['ref.wav', 'ref_text.txt', 'source.json']
    .map(file => readFile(join(directory, file)))).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw Error('缺少大肥鱼参考音色，请运行 npm run character:voice。');
    throw error;
  });
  const source = JSON.parse(description.toString('utf8')) as { sha256: string; text_sha256: string };
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const text = transcript.toString('utf8').trim();
  if (hash(audio) !== source.sha256 || hash(transcript) !== source.text_sha256 || !text) {
    throw Error('项目里的大肥鱼参考音频或参考文本校验失败。');
  }
  return { speaker: 'da_fei_yu', audio: new Blob([Uint8Array.from(audio)], { type: 'audio/wav' }), text };
}
