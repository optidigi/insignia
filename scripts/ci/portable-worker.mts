import assert from 'node:assert/strict';
import { cp, lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { jsonRecord } from './validation.mts';

const privateName =
  /(?:^\.env(?:\.|$)|\.env$|^(?:auth|session|context|credentials|inspection|m6-r2)\.json$|\.pem$|\.key$)/i;

export async function validatePortableWorker(workerPackage: string) {
  const worker = await realpath(workerPackage);
  assert.equal(jsonRecord(await readFile(join(worker, 'package.json'), 'utf8')).name, '@insignia/worker');
  async function validate(directory: string) {
    for (const name of await readdir(directory)) {
      assert.ok(!privateName.test(name), 'Private file cannot enter runtime artifact');
      const path = join(directory, name),
        info = await lstat(path);
      if (info.isSymbolicLink()) {
        assert.ok((await realpath(path)).startsWith(`${worker}/`), 'Worker dependency escaped portable package');
        assert.ok(!(await readlink(path)).startsWith('/'), 'Absolute worker dependency escaped relocation');
      } else if (info.isDirectory()) await validate(path);
      else assert.ok(info.isFile(), 'Only regular runtime files are supported');
    }
  }
  for (const item of ['dist', 'node_modules']) await validate(join(worker, item));
  return worker;
}

export async function copyPortableWorker(worker: string, destination: string) {
  for (const name of ['dist', 'node_modules', 'package.json'])
    await cp(join(worker, name), join(destination, name), {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
    });
}
