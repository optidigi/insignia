import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { shardFiles, weightOf } from './test-shard.mts';

const root = resolve(import.meta.dirname, '../..');

test('storefront shards run every test file exactly once and split the slow browser files evenly', () => {
  const files = readdirSync(join(root, 'apps/storefront/test'))
    .filter((file) => file.endsWith('.test.mts'))
    .map((file) => `test/${file}`);
  const shards = [1, 2, 3].map((index) => shardFiles(files, index, 3));
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  const loads = shards.map((shard) => shard.reduce((sum, file) => sum + weightOf(file), 0));
  assert.ok(Math.max(...loads) <= 1.25 * Math.min(...loads), `unbalanced storefront shards: ${loads.join(', ')}`);
  assert.throws(() => shardFiles(files, 4, 3), /Invalid shard 4\/3/);
  const workspaceChecks = readFileSync(join(root, 'scripts/ci/check-workspace.sh'), 'utf8');
  assert.match(workspaceChecks, /node \.\.\/\.\.\/scripts\/ci\/test-shard\.mts "\$SHARD" test\/\*\.test\.mts/);
});
