import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type BuyerDesiredGroup, rectInImage, type SelectedProductSetup } from '@insignia/contracts';
import { type GeometryV1, projectScene } from '@insignia/visualizer/geometry';
import { clampArtworkCenter, isPrintAllowed } from '../../../frontend/designer/src/position-geometry.ts';
import {
  type PositionValidationPorts,
  validateBuyerProductionPositions,
} from '../src/server/buyer/production-position.ts';

function fixture() {
  const selectedSetup: SelectedProductSetup = {
    version: 'selected-product-setup-v1',
    methodBindings: {},
    product: {
      id: '11',
      title: 'Shirt',
      images: [],
      methods: [{ id: 'print', name: 'Print', pricing: 'fixed', amount: '3.50' }],
      views: [
        {
          id: 'front',
          name: 'Front',
          imageUrl: 'https://assets.test/frozen.png',
          imageWidth: 1000,
          imageHeight: 1000,
          placements: [
            {
              id: 'chest',
              name: 'Chest',
              rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.4 },
              widthCm: '20',
              heightCm: '20',
              methodIds: ['print'],
              sizes: [{ id: 'small', name: 'Small', widthPercent: '50', prices: {} }],
              logoLaterAllowed: true,
              customPlacementAllowed: true,
              movementRect: { centerX: 0.5, centerY: 0.5, width: 0.6, height: 0.6 },
            },
          ],
        },
      ],
    },
  };
  const group: BuyerDesiredGroup = {
    productId: '11',
    configRevisionId: 'revision',
    revisionContentHash: 'a'.repeat(64),
    design: {
      placements: [
        {
          placementId: 'chest',
          methodId: 'print',
          stepId: 'chest:small',
          artwork: { kind: 'revision', revisionId: 'asset' },
          position: { xMicros: 650000, yMicros: 500000 },
        },
      ],
      options: [],
    },
    variants: [{ variantId: '101', quantity: 2 }],
  };
  const ports: PositionValidationPorts = {
    presentation: async () => ({ selectedSetup }),
    geometry: async () => ({
      value: {
        version: 'm5-geometry-v1',
        views: [
          {
            id: 'front',
            image: { revisionId: 'photo', width: 1000, height: 1000 },
            variantImages: [],
            placements: [{ id: 'chest', rect: { centerX: 0.5, centerY: 0.5, width: 0.4, height: 0.4 } }],
          },
        ],
        steps: [{ id: 'chest:small', widthFraction: 0.5, heightFraction: 0.5 }],
      },
    }),
    artwork: async () => ({
      state: 'USABLE',
      expiresAt: new Date(Date.now() + 60000),
      manifest: { width: 200, height: 100 },
    }),
    now: () => new Date(),
  };
  return { group, ports, selectedSetup };
}
test('server permits allowed production movement and rejects a footprint outside the immutable movement area', async () => {
  const { group, ports } = fixture();
  await validateBuyerProductionPositions([group], ports);
  const selected = group.design.placements[0];
  assert(selected);
  selected.position = { xMicros: 750000, yMicros: 500000 };
  await assert.rejects(validateBuyerProductionPositions([group], ports), /outside allowed production area/);
});
test('movement requires merchant permission and usable owned artwork, not a browser-supplied center alone', async () => {
  const { group, ports, selectedSetup } = fixture();
  const placement = selectedSetup.product.views[0]?.placements[0];
  assert(placement);
  placement.customPlacementAllowed = false;
  await assert.rejects(validateBuyerProductionPositions([group], ports), /Movement not allowed/);
  placement.customPlacementAllowed = true;
  await assert.rejects(
    validateBuyerProductionPositions([group], { ...ports, artwork: async () => null }),
    /Production artwork unavailable/,
  );
});
test('old fixed-position groups need no new publication/asset lookup and retain their old semantics', async () => {
  const { group, ports } = fixture();
  delete group.design.placements[0]?.position;
  await validateBuyerProductionPositions([group], {
    ...ports,
    presentation: async () => {
      throw new Error('no lookup expected');
    },
  });
});
test('buyer-correctable position failures are typed rejections, not outages (#336)', async () => {
  const rejected = (code: string) => ({ name: 'BuyerRejectedError', code });
  const outside = fixture();
  const selected = outside.group.design.placements[0];
  assert(selected);
  selected.position = { xMicros: 750000, yMicros: 500000 };
  await assert.rejects(validateBuyerProductionPositions([outside.group], outside.ports), rejected('POSITION_INVALID'));
  const disallowed = fixture();
  const placement = disallowed.selectedSetup.product.views[0]?.placements[0];
  assert(placement);
  placement.customPlacementAllowed = false;
  await assert.rejects(
    validateBuyerProductionPositions([disallowed.group], disallowed.ports),
    rejected('POSITION_INVALID'),
  );
  const expired = fixture();
  await assert.rejects(
    validateBuyerProductionPositions([expired.group], { ...expired.ports, artwork: async () => null }),
    rejected('ARTWORK_EXPIRED'),
  );
});

test('a position the Designer allows at any edge is accepted, allowed again when it comes back, and drawn', async () => {
  // Fixed random numbers, so a failure repeats.
  let seed = 1;
  const random = (from: number, to: number) => {
    seed = (seed * 48271) % 2147483647;
    return from + (seed / 2147483647) * (to - from);
  };
  const { group, ports, selectedSetup } = fixture();
  const placement = selectedSetup.product.views[0]?.placements[0];
  const selection = group.design.placements[0];
  const geometry = (await ports.geometry('revision'))?.value as GeometryV1;
  const view = geometry.views[0];
  const step = geometry.steps[0];
  assert(placement && selection && view?.image && view.placements[0] && step);
  // A second colour, whose photo has another shape and its own print area.
  view.variantImages = [{ variantId: '102', image: { revisionId: 'photo-2', width: 1, height: 1 } }];
  const other = view.variantImages[0]?.image;
  assert(other);
  group.variants.push({ variantId: '102', quantity: 1 });
  const edges = { left: [-1, 50], right: [101, 50], top: [50, -1], bottom: [50, 101] } as const;
  const failed: Record<string, number> = {};
  const count = (what: string) => {
    failed[what] = (failed[what] ?? 0) + 1;
  };
  let checked = 0;
  for (let shape = 0; shape < 2000; shape++) {
    const movement = { width: random(0.2, 1), height: random(0.2, 1), centerX: 0.5, centerY: 0.5 };
    // Half of the areas end at the edges of the photo itself.
    const side = shape % 4;
    movement.centerX = [movement.width / 2, 1 - movement.width / 2][side] ?? random(movement.width / 2, 0.5);
    movement.centerY = [movement.height / 2, 1 - movement.height / 2][side] ?? random(movement.height / 2, 0.5);
    const rect = { ...movement, width: movement.width * random(0.2, 0.9), height: movement.height * random(0.2, 0.9) };
    placement.movementRect = movement;
    placement.rect = view.placements[0].rect = rect;
    view.image.width = Math.round(random(300, 4000));
    view.image.height = Math.round(random(300, 4000));
    step.widthFraction = random(0.2, 1);
    step.heightFraction = random(0.2, 1);
    const manifest = { width: Math.round(random(50, 4000)), height: Math.round(random(50, 4000)) };
    other.width = Math.round(random(300, 4000));
    other.height = Math.round(random(300, 4000));
    const scale = random(0.8, 1.2);
    const otherRect = {
      centerX: rect.centerX + random(-0.05, 0.05),
      centerY: rect.centerY + random(-0.05, 0.05),
      width: rect.width * scale,
      height: rect.height * scale,
    };
    // As live-config.ts does it: the movement area goes along with the print area.
    const otherMovement = {
      centerX: otherRect.centerX + (movement.centerX - rect.centerX) * scale,
      centerY: otherRect.centerY + (movement.centerY - rect.centerY) * scale,
      width: movement.width * scale,
      height: movement.height * scale,
    };
    // Every fourth shape keeps the shared area, and so does one whose own area would leave the photo.
    const own = shape % 4 !== 3 && rectInImage(otherMovement);
    view.placements[0].variantOverrides = own ? [{ variantId: '102', rect: otherRect }] : [];
    const artworkAspect = manifest.width / manifest.height;
    const photoOf = (image: { width: number; height: number }, print: typeof rect, area: typeof rect) => ({
      imageAspectRatio: image.width / image.height,
      position: {
        x: print.centerX * 100,
        y: print.centerY * 100,
        width: print.width * step.widthFraction * 100,
        dimensions: [1],
        sizeBounds: [
          { width: print.width * step.widthFraction * 100, maximumHeight: print.height * step.heightFraction * 100 },
        ],
        movementArea: {
          x: area.centerX * 100,
          y: area.centerY * 100,
          width: area.width * 100,
          height: area.height * 100,
        },
      },
    });
    const photos = [
      photoOf(view.image, rect, movement),
      photoOf(other, own ? otherRect : rect, own ? otherMovement : movement),
    ];
    for (const [edge, [x, y]] of Object.entries(edges)) {
      // What the browser does with a drag: clamp it, then round it to a millionth of the photo (live-config.ts).
      const center = clampArtworkCenter({ x, y }, photos, 0, artworkAspect);
      if (!center) {
        if (!own) count('no room in the area');
        continue;
      }
      checked++;
      const micros = { xMicros: Math.round(center.x * 10000), yMicros: Math.round(center.y * 10000) };
      selection.position = micros;
      await validateBuyerProductionPositions([group], {
        ...ports,
        geometry: async () => ({ value: geometry }),
        artwork: async () => ({ state: 'USABLE', expiresAt: new Date(Date.now() + 60000), manifest }),
      }).catch((error: { code?: string }) => {
        assert.equal(error.code, 'POSITION_INVALID', String(error));
        count(`refused at the ${edge}`);
      });
      const saved = { x: micros.xMicros / 10000, y: micros.yMicros / 10000 };
      if (!isPrintAllowed({ size: 0, position: saved }, photos, artworkAspect)) count('not allowed on a photo');
      for (const variantId of ['101', '102'])
        try {
          // The order page and the print sheet.
          const scene = projectScene(
            {
              version: 0,
              geometry,
              viewId: 'front',
              variantId,
              selectedPlacementId: 'chest',
              selectedStepId: 'chest:small',
              artworkPosition: micros,
              artwork: { kind: 'raster', url: 'blob:artwork', aspectRatio: artworkAspect },
            },
            { width: 1000, height: 1000, pixelRatio: 1 },
          );
          const { artwork, contentRect: photo } = scene;
          assert(artwork && photo);
          const drawn = artwork.bounds;
          // Whole on the photo, in its own shape, and less than a hundredth of a pixel from where the shopper put it.
          assert(drawn.x >= photo.x && drawn.x + drawn.width <= photo.x + photo.width + 1e-9);
          assert(drawn.y >= photo.y && drawn.y + drawn.height <= photo.y + photo.height + 1e-9);
          assert(Math.abs(drawn.width / drawn.height / artworkAspect - 1) < 1e-9);
          assert(Math.abs(drawn.x + drawn.width / 2 - photo.x - (center.x / 100) * photo.width) < 0.01);
          assert(Math.abs(drawn.y + drawn.height / 2 - photo.y - (center.y / 100) * photo.height) < 0.01);
        } catch (error) {
          assert.equal((error as Error).message, 'production artwork outside image');
          count('not drawn');
        }
    }
  }
  assert.deepEqual(failed, {});
  assert.ok(checked > 6000, `${checked} positions checked`);
  view.placements[0].variantOverrides = [];
  // The room is for rounding only: two millionths past the edge is still refused.
  selection.position = { xMicros: 700000, yMicros: 500000 };
  Object.assign(placement, fixture().selectedSetup.product.views[0]?.placements[0]);
  await validateBuyerProductionPositions([group], ports);
  selection.position.xMicros += 2;
  await assert.rejects(validateBuyerProductionPositions([group], ports), { code: 'POSITION_INVALID' });
});
