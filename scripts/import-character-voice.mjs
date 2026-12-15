import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const checkout = resolve(process.argv[2] ?? join(root, '..', 'auto-live2d'));
const manifest = JSON.parse(await readFile(join(checkout, 'speech', 'model-source.json'), 'utf8'));
const directory = join(checkout, 'speech', 'voices', 'da_fei_yu');
const [audio, text] = await Promise.all(['ref.wav', 'ref_text.txt'].map(file => readFile(join(directory, file))));
const hash = value => createHash('sha256').update(value).digest('hex');
if (hash(audio) !== manifest.reference.sha256 || hash(text) !== manifest.reference.text_sha256) {
    throw Error('大肥鱼参考语音与 Auto Live2D 的校验记录不一致。');
}
const destination = join(root, 'models', 'voices', 'da_fei_yu');
await mkdir(destination, { recursive: true });
await Promise.all([writeFile(join(destination, 'ref.wav'), audio), writeFile(join(destination, 'ref_text.txt'), text)]);
await writeFile(join(destination, 'source.json'), JSON.stringify(manifest.reference, null, 2));
console.log('已导入大肥鱼音色 · ' + destination);
