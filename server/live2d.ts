import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join } from 'node:path';

type FileRoute = { file: string; size: number; type: string; cache: string };
const contentTypes: Record<string, string> = {
  '.json': 'application/json', '.moc3': 'application/octet-stream', '.png': 'image/png',
};

/** Serve the imported character pack and renderer under a dedicated local route. */
export function live2dAssets(root: string, continuousBody = true) {
  const files = new Map<string, FileRoute>();
  const assets = join(root, 'models', 'live2d');
  const pack = join(assets, 'asset-pack.json');
  const core = join(root, 'modules', 'live2d', 'upstream', 'vendor', 'cubism', 'Core', 'live2dcubismcore.min.js');
  const renderer = join(root, 'dist', 'client', 'avatar-renderer.js');
  let description: string | undefined;
  function add(route: string, file: string, type: string, cache = 'no-cache') {
    const stat = statSync(file);
    if (!stat.isFile()) throw Error('角色资源不是文件。');
    files.set(route, { file, size: stat.size, type, cache });
  }

  if ([pack, core, renderer].every(existsSync)) {
    try {
      const { manifest, files: entries } = JSON.parse(readFileSync(pack, 'utf8')) as {
        manifest: { name: string; baseUrl: string; modelUrl: string }; files: string[];
      };
      if (!/^\/live2d\/model\/[a-f0-9]{16}\/$/u.test(manifest.baseUrl)) throw Error('角色资源地址无效。');
      for (const entry of entries) {
        const parts = entry.split('/');
        const type = contentTypes[extname(entry)];
        if (!type || parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part))) {
          throw Error('角色资源名称无效。');
        }
        add(manifest.baseUrl + parts.map(encodeURIComponent).join('/'), join(assets, ...parts), type,
          'private, max-age=31536000, immutable');
      }
      if (!files.has(manifest.modelUrl)) throw Error('角色配置缺少模型文件。');
      add('/live2d/core.js', core, 'text/javascript; charset=utf-8');
      add('/live2d/renderer.js', renderer, 'text/javascript; charset=utf-8');
      const semantic = process.env.AUTO_AGENT_SEMANTIC_ACTING !== '0';
      description = JSON.stringify(continuousBody ? { ...manifest, bodyController: 'v8', ...(semantic && { semanticController: 'v9' }) } : manifest);
    } catch (error) {
      files.clear();
      console.warn('[Live2D] ' + String(error));
    }
  }

  return (path: string, response: ServerResponse) => {
    if (path === '/live2d/manifest.json' && description) {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(description);
      return true;
    }
    const resource = files.get(path);
    if (!resource) return false;
    // The renderer can be rebuilt while the server keeps serving model files.
    // Let HTTP frame that stream instead of truncating it to its startup size.
    response.writeHead(200, { 'Content-Type': resource.type,
      ...(resource.file === renderer ? {} : { 'Content-Length': resource.size }),
      'Cache-Control': resource.cache, 'X-Content-Type-Options': 'nosniff' });
    const stream = createReadStream(resource.file);
    response.once('close', () => stream.destroy());
    stream.once('error', () => response.destroy());
    stream.pipe(response);
    return true;
  };
}
