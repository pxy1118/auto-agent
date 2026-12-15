import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const source = resolve(process.argv[2] ?? join(root, '..', 'auto-live2d'));
const snapshot = join(root, 'modules', 'live2d', 'upstream');
const sdk = 'vendor/cubism/';
const assetRoot = join(root, 'models', 'live2d');
const modelRoot = join(source, 'live2d', 'DeepSeek', 'DeepSeek');

async function copy(from, to) {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
}

const { loadModelManifest, readJsonFile } = await import(pathToFileURL(join(source, 'server', 'model-manifest.ts')).href);
const manifest = loadModelManifest(modelRoot, join(source, 'latent', 'runtime-profile.json'));
const model = decodeURIComponent(manifest.modelUrl.split('/').at(-1));
const { FileReferences } = readJsonFile(join(modelRoot, model));
const files = [model, FileReferences.Moc, ...FileReferences.Textures];
manifest.baseUrl = '/live2d/model/' + manifest.assetHash.slice(0, 16) + '/';
manifest.modelUrl = manifest.baseUrl + encodeURIComponent(model);

const { metafile } = await build({ absWorkingDir: source, entryPoints: ['src/engine.ts'],
  bundle: true, write: false, metafile: true, format: 'esm' });
const sdkFiles = Object.keys(metafile.inputs).filter(path => path.startsWith(sdk));
// Type-only imports disappear from esbuild's runtime dependency graph.
sdkFiles.push(sdk + 'Core/live2dcubismcore.d.ts', sdk + 'Framework/src/icubismmodelsetting.ts',
  sdk + 'Framework/src/cubismdefaultparameterid.ts', sdk + 'Core/live2dcubismcore.min.js', sdk + 'Core/LICENSE.md', sdk + 'Framework/LICENSE.md',
  sdk + 'LICENSE.md', sdk + 'SOURCE.json');
await Promise.all([
  ...sdkFiles.map(file => copy(join(source, file), join(snapshot, file))),
  ...files.map(file => copy(join(modelRoot, file), join(assetRoot, file))),
]);
await writeFile(join(assetRoot, 'asset-pack.json'), JSON.stringify({ manifest, files }));
const bytes = await readFile(join(snapshot, sdk, 'SOURCE.json'), 'utf8');
console.log(manifest.name + ' · ' + JSON.parse(bytes).distribution + ' · ' + files.length + ' 个角色资源');
