import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

type Scratch = { restoreScratch: string; postgresScratch: string };
const launcher = fileURLToPath(new URL('./rehearse.mts', import.meta.url));
// CI sets INSIGNIA_REQUIRE_PG_TOOLS_TEST so that missing tools fail instead of skipping.
const optIn =
  process.env.INSIGNIA_PG_BIN || process.env.INSIGNIA_REQUIRE_PG_TOOLS_TEST === '1'
    ? false
    : 'Set INSIGNIA_PG_BIN to installed PostgreSQL18 tools';

for (const cancel of [false, true]) {
  test(cancel
    ? 'cancelled restore rehearsal clears its private tmpfs and owned cluster'
    : 'completed restore rehearsal clears its private tmpfs and owned cluster', {
    skip: optIn,
    timeout: 100_000,
  }, async () => {
    const child = spawn(process.execPath, [launcher, '--restore-only'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (text: string) => {
        output = (output + text).slice(-65_536);
      });
    }
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    let scratch: Scratch | undefined;
    try {
      for (let attempt = 0; attempt < 1600; attempt++) {
        const line = output.split('\n').find((item) => item.startsWith('{"kind":"SHOP_ERASURE_SCRATCH",'));
        if (line) {
          scratch = JSON.parse(line) as Scratch;
          assert.match(scratch.restoreScratch, /^\/dev\/shm\/insignia-shop-restore-[a-zA-Z0-9]+$/);
          if (
            !cancel ||
            (existsSync(`${scratch.restoreScratch}/identity.pem`) &&
              existsSync(`${scratch.restoreScratch}/guarded.dump`) &&
              existsSync(`${scratch.restoreScratch}/objects`) &&
              ((await lstat(scratch.restoreScratch)).mode & 0o777) === 0o700)
          )
            break;
        }
        if (child.exitCode !== null || child.signalCode !== null) break;
        await delay(50);
      }
      assert(scratch, output);
      if (cancel) {
        assert(
          existsSync(`${scratch.restoreScratch}/identity.pem`),
          'Wait for private restored data before cancellation',
        );
        assert(existsSync(`${scratch.restoreScratch}/guarded.dump`));
        assert(existsSync(`${scratch.restoreScratch}/objects`));
        assert(child.kill('SIGTERM'), 'Restore launcher must still own the active rehearsal');
      }
      const result = await exited;
      assert.deepEqual(result, { code: cancel ? 143 : 0, signal: null }, output);
      assert.equal(existsSync(scratch.restoreScratch), false);
      assert.equal(existsSync(scratch.postgresScratch), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    }
  });
}
