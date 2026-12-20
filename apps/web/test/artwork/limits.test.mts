import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ARTWORK_POLICY } from '@insignia/application';
import { ARTWORK_MAX_BYTES, ARTWORK_MAX_EDGE_PX, ARTWORK_MAX_PIXELS } from '@insignia/contracts';
import { decodeInspectionResult, INSPECTION_INPUT_LIMIT } from '../../../worker/dist/artwork/inspection-wire.js';
import { MAX_BYTES, MAX_EDGE, MAX_PIXELS } from '../../../worker/dist/artwork/limits.js';

test('the limits browsers show are the ones the server and the inspector enforce', () => {
  assert.equal(ARTWORK_POLICY.maxBytes, ARTWORK_MAX_BYTES);
  assert.equal(INSPECTION_INPUT_LIMIT, ARTWORK_MAX_BYTES);
  // The sandboxed decoder, the SVG policy and both result checks share these.
  assert.deepEqual([MAX_BYTES, MAX_EDGE, MAX_PIXELS], [ARTWORK_MAX_BYTES, ARTWORK_MAX_EDGE_PX, ARTWORK_MAX_PIXELS]);
  const original = new Uint8Array([1]);
  const inspected = (width: number, height: number) =>
    decodeInspectionResult(
      {
        version: 'm6-inspection-v1',
        mimeType: 'image/png',
        originalSha256: createHash('sha256').update(original).digest('hex'),
        previewMimeType: 'image/png',
        width,
        height,
        preview: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64'),
      },
      original,
    );
  const shortEdge = ARTWORK_MAX_PIXELS / 10_000;
  assert.equal(inspected(ARTWORK_MAX_EDGE_PX, 1).width, ARTWORK_MAX_EDGE_PX);
  assert.equal(inspected(10_000, shortEdge).height, shortEdge);
  for (const [width, height] of [
    [ARTWORK_MAX_EDGE_PX + 1, 1],
    [1, ARTWORK_MAX_EDGE_PX + 1],
    [10_000, shortEdge + 1],
  ] as const)
    assert.throws(() => inspected(width, height), `${width}x${height}`);
});
