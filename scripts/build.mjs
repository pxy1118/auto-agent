import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

process.chdir(resolve(import.meta.dirname, '..'));
const stamp = 'dist/.build.sha256';

// Include outputs so an interrupted build or a deleted bundle cannot produce a cache hit.
function fingerprint(directories, files = []) {
  const hash = createHash('sha256');
  for (const dir of directories) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.(?:ts|js|json|map)$/.test(entry.name)) files.push(join(entry.parentPath, entry.name));
    }
  }
  for (const name of files.sort()) hash.update(name).update('\0').update(readFileSync(name)).update('\0');
  return hash.digest('hex');
}

const inputs = fingerprint(['server', 'client', 'shared', 'modules', 'tests'], [
  'tsconfig.json', 'package.json', 'package-lock.json', 'scripts/build.mjs', 'scripts/build-live2d.mjs',
  'node_modules/typescript/package.json', 'node_modules/esbuild/package.json',
]);
const signature = () => inputs + ':' + fingerprint(['dist']);
if (process.argv.includes('--if-needed') && existsSync(stamp) && readFileSync(stamp, 'utf8') === signature()) {
  console.log('[启动] 复用已验证的构建产物。');
} else {
  const result = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  await import('./build-live2d.mjs');
  writeFileSync(stamp, signature());
}
