import assert from 'node:assert/strict';
import { lstat, mkdtemp, realpath, rm, rmdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';

const tmpfs = '/dev/shm';
const tmpfsMagic = 0x01021994;
const prefix = 'insignia-shop-restore-';

export async function validateRestoreScratch(path: string) {
  assert.match(path, /^\/dev\/shm\/insignia-shop-restore-[a-zA-Z0-9]+$/, 'Expected an owned restore scratch directory');
  const info = await lstat(path);
  assert(
    info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700,
    'Private restore scratch required',
  );
  assert.equal(await realpath(path), path, 'Restore scratch path must be canonical');
  assert.equal((await statfs(path)).type, tmpfsMagic, 'Restore scratch must be on tmpfs');
  return info;
}

export async function createRestoreScratch() {
  assert.equal(await realpath(tmpfs), tmpfs, 'Restore scratch mount must be canonical');
  assert.equal((await statfs(tmpfs)).type, tmpfsMagic, 'Restore scratch mount must be tmpfs');
  const path = await mkdtemp(join(tmpfs, prefix));
  try {
    const { dev, ino } = await validateRestoreScratch(path);
    return {
      path,
      async clean() {
        const current = await validateRestoreScratch(path);
        assert(current.dev === dev && current.ino === ino, 'Restore scratch identity changed');
        await rm(path, { recursive: true });
      },
    };
  } catch (error) {
    await rmdir(path);
    throw error;
  }
}
