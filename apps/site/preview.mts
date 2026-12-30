import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
};
export function preview(port = 0) {
  const root = resolve(import.meta.dirname, 'dist');
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== '/' && path.endsWith('/')) return res.writeHead(307, { Location: path.slice(0, -1) }).end();
    const file = resolve(root, '.' + (path === '/' ? '/index.html' : extname(path) ? path : path + '.html'));
    if (!file.startsWith(root + sep)) return res.writeHead(404).end();
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return server.listen(port, '127.0.0.1');
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = preview(Number(process.env.PORT ?? 4690));
  server.once('listening', () =>
    console.log('http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port),
  );
}
