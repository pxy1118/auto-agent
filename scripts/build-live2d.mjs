import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const modules = resolve(root, 'modules', 'live2d');
const framework = resolve(modules, 'upstream', 'vendor', 'cubism', 'Framework', 'src', 'live2dcubismframework.ts');
if (existsSync(framework)) {
  await build({ entryPoints: [resolve(modules, 'browser.ts')], outfile: resolve(root, 'dist', 'client', 'avatar-renderer.js'),
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022' });
}
