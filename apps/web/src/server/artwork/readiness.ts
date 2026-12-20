import { lstat, realpath } from 'node:fs/promises';
import { request } from 'node:http';
import { dirname, isAbsolute } from 'node:path';

/** Deployment-owned Unix socket (`ARTWORK_WORKER_READY_SOCKET`); never buyer input. */
export async function ensureArtworkInspectionReady(input: { socketPath?: string }): Promise<void> {
  const { socketPath } = input;
  if (!socketPath || !isAbsolute(socketPath)) throw new Error('Artwork inspection configuration invalid');
  const directory = dirname(socketPath);
  const parent = await lstat(directory);
  const socket = await lstat(socketPath);
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid?.() ||
    (parent.mode & 0o777) !== 0o700 ||
    (await realpath(directory)) !== directory ||
    !socket.isSocket() ||
    socket.uid !== parent.uid ||
    (socket.mode & 0o777) !== 0o600
  )
    throw new Error('Artwork inspection configuration invalid');
  const body = await new Promise<string>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const req = request({ socketPath, path: '/artwork-ready', method: 'GET', agent: false }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error('Artwork inspection unavailable'));
        res.destroy();
        req.destroy();
        return;
      }
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) req.destroy(new Error('Artwork inspection unavailable'));
        else chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('aborted', () => reject(new Error('Artwork inspection unavailable')));
      res.once('end', () => {
        try {
          if (!res.complete) throw new Error('Artwork inspection unavailable');
          resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          reject(new Error('Artwork inspection unavailable'));
        }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('Artwork inspection unavailable')), 3000);
    req.once('close', () => {
      clearTimeout(timer);
      reject(new Error('Artwork inspection unavailable'));
    });
    req.once('error', reject);
    req.end();
  });
  if (body.length > 4096 || JSON.parse(body)?.ready !== true) throw new Error('Artwork inspection unavailable');
}
