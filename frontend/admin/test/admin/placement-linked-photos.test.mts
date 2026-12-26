import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PlacementProduct, placementProductSchema } from '@insignia/contracts';
import { placementPublicationIssues } from '../../src/islands/selected-product-publication.ts';
import {
  linkedPhotoGrouping,
  linkedPhotosOf,
  mainPhotoGroupKey,
  regroupWithLinkedPhotos,
  variantPhotoCards,
  withLinkedPhotos,
} from '../../src/placement/placement-linked-photos.mts';
import {
  confirmVariantPhotoAlignments,
  getVariantPhotoGroups,
  recheckChangedAreas,
  setVariantPhotoImage,
  setVariantPhotoPlacementRect,
  variantPhotoCoverageIssues,
} from '../../src/placement/placement-variant-photos.mts';

type Options = Record<string, string[]>;
type Choice = Record<string, string>;
const url = (photo: string) => `https://cdn.shopify.com/${photo}.jpg`;
const list = (count: number, name: string) => Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);

function shop(options: Options, photoOf: (choice: Choice, index: number) => string | null, main?: string) {
  const names = Object.keys(options);
  const choices = names.reduce<Choice[]>(
    (rows, name) => rows.flatMap((row) => options[name]!.map((value) => ({ ...row, [name]: value }))),
    [{}],
  );
  const photos = choices.map(photoOf);
  const shown = main ?? photos.find((photo) => photo !== null) ?? 'main';
  const all = [...new Set([shown, ...photos.filter((photo) => photo !== null), 'own'])];
  const product = placementProductSchema.parse({
    id: 'gid://shopify/Product/1',
    title: 'Mug',
    images: all.map((id) => ({ id, url: url(id), width: 1000, height: 1000, alt: '' })),
    methods: [],
    views: [
      {
        id: 'front',
        name: 'Front',
        imageUrl: url(shown),
        imageWidth: 1000,
        imageHeight: 1000,
        placements: [area('chest', 0.5)],
      },
    ],
    variantPhotos: {
      options: names.map((name) => ({
        id: name,
        name,
        values: options[name]!.map((value) => ({ id: value, label: value })),
      })),
      variants: choices.map((optionValues, index) => ({ id: `variant ${index}`, optionValues })),
      groupingOptionIds: [],
      assignments: [],
    },
  });
  const variants = photos.map((photo, index) => ({ id: `variant ${index}`, imageUrl: photo && url(photo) }));
  const linked = linkedPhotosOf(variants, product.images);
  return { product, linked, filled: withLinkedPhotos(product, 'front', linked) };
}
function area(id: string, centerX: number) {
  return {
    id,
    name: id,
    rect: { centerX, centerY: 0.5, width: 0.2, height: 0.2 },
    widthCm: '',
    heightCm: '',
    methodIds: [],
    sizes: [],
    logoLaterAllowed: false,
    customPlacementAllowed: false,
  };
}
const setupOf = (product: PlacementProduct) => product.variantPhotos!;
const photosOf = (product: PlacementProduct) =>
  Object.fromEntries(
    getVariantPhotoGroups(product).map(({ key, label }) => [
      label,
      setupOf(product).assignments.find((item) => item.groupKey === key)?.imageId,
    ]),
  );
const colours = list(10, 'Colour');
const sizes = list(6, 'Size');

test('a photo per colour is found, whatever comes first, and only other photos than the main one ask for a check', () => {
  for (const options of [
    { Colour: colours, Size: sizes },
    { Size: sizes, Colour: colours },
  ]) {
    const { filled } = shop(options, ({ Colour }) => Colour!);
    assert.deepEqual(setupOf(filled).groupingOptionIds, ['Colour']);
    assert.deepEqual(photosOf(filled), Object.fromEntries(colours.map((colour) => [colour, colour])));
    assert.equal(variantPhotoCoverageIssues(filled).length, 9);
  }
});

test('photos on 4 of 10 colours: the other six show the main photo and block nothing', () => {
  const { filled } = shop({ Colour: colours, Size: sizes }, ({ Colour }) =>
    colours.indexOf(Colour!) < 4 ? Colour! : null,
  );
  assert.equal(Object.values(photosOf(filled)).filter(Boolean).length, 4);
  const keys = variantPhotoCoverageIssues(filled).map(({ kind, groupKey }) => {
    assert.equal(kind, 'alignment-review');
    return groupKey;
  });
  assert.equal(keys.length, 3);
  assert.deepEqual(variantPhotoCoverageIssues(confirmVariantPhotoAlignments(filled, 'front', keys)), []);
});

test('photos per size, and per colour and material together, are grouped by those', () => {
  assert.deepEqual(linkedPhotoGrouping(...pair(shop({ Colour: colours, Size: sizes }, ({ Size }) => Size!))), ['Size']);
  const both = shop(
    { Colour: ['Red', 'Blue'], Size: sizes, Material: ['Cotton', 'Wool'] },
    ({ Colour, Material }) => `${Colour} ${Material}`,
  );
  assert.deepEqual(setupOf(both.filled).groupingOptionIds, ['Colour', 'Material']);
});
function pair({ product, linked }: ReturnType<typeof shop>) {
  return [product, linked] as const;
}

test('nothing changes when the photos do not follow the options', () => {
  const options = { Colour: colours, Size: sizes };
  const cases = {
    'one photo for all': shop(options, () => 'same'),
    'no photos': shop(options, () => null),
    'one variant': shop(options, (_, index) => (index === 3 ? 'one' : null)),
    'one wrong link': shop(options, ({ Colour }, index) => (index === 1 ? 'Colour 5' : Colour!)),
    'an unlinked main photo': shop(options, ({ Colour }) => Colour!, 'main'),
    'two options that disagree': shop({ Colour: ['Red', 'Blue'], Size: ['S', 'M'] }, ({ Colour, Size }) =>
      Colour === 'Red' && Size === 'S' ? 'a' : Colour === 'Blue' && Size === 'M' ? 'b' : null,
    ),
  };
  for (const [name, { product, filled }] of Object.entries(cases)) assert.equal(filled, product, name);
});

test('an earlier grouping or choice is never filled in again', () => {
  const { product, linked, filled } = shop({ Colour: colours }, ({ Colour }) => Colour!);
  assert.equal(withLinkedPhotos(filled, 'front', linked), filled);
  const ungrouped = regroupWithLinkedPhotos(filled, [], linked);
  assert.equal(withLinkedPhotos(ungrouped, 'front', linked), ungrouped, '"Same image for all variants" stays');
  assert.deepEqual(photosOf(regroupWithLinkedPhotos(ungrouped, ['Colour'], linked)), photosOf(filled));
  assert.notEqual(filled, product);
  const emptied = { ...filled, variantPhotos: { ...setupOf(filled), assignments: [] } };
  assert.deepEqual(photosOf(withLinkedPhotos(emptied, 'front', linked)), photosOf(filled));
});

test('grouping by hand fills in what the variants agree on and keeps the merchant’s own photos', () => {
  const { product, linked } = shop({ Colour: ['Red', 'Blue'], Size: ['S', 'M'] }, ({ Colour }) => Colour!, 'main');
  const byColour = regroupWithLinkedPhotos(product, ['Colour'], linked);
  assert.deepEqual(photosOf(byColour), { Red: 'Red', Blue: 'Blue' }, 'also with a main photo that is not linked');
  const red = getVariantPhotoGroups(byColour)[0]!.key;
  const own = setVariantPhotoImage(byColour, 'front', [red], 'own');
  const split = regroupWithLinkedPhotos(own, ['Colour', 'Size'], linked);
  assert.deepEqual(photosOf(split), { 'Red / S': 'own', 'Red / M': 'own', 'Blue / S': 'Blue', 'Blue / M': 'Blue' });
  const bySize = regroupWithLinkedPhotos(own, ['Size'], linked);
  assert.deepEqual(photosOf(bySize), { S: undefined, M: undefined });
  assert.deepEqual(photosOf(regroupWithLinkedPhotos(bySize, ['Colour'], linked)), { Red: 'own', Blue: 'Blue' });
  const small = getVariantPhotoGroups(split)[0]!.key;
  const mixed = setVariantPhotoImage({ ...split, variantPhotos: { ...setupOf(split) } }, 'front', [small], 'main');
  const fresh = {
    ...mixed,
    variantPhotos: {
      ...setupOf(mixed),
      assignments: setupOf(mixed).assignments.filter((item) => item.groupKey !== red),
    },
  };
  assert.equal(photosOf(regroupWithLinkedPhotos(fresh, ['Colour'], linked)).Red, undefined);
});

test('only the side with a linked photo is filled in; another side shows its own main photo', () => {
  const { product, linked } = shop({ Colour: colours }, ({ Colour }) => Colour!);
  const back = { ...product.views[0]!, id: 'back', imageUrl: url('own'), placements: [area('back-area', 0.5)] };
  const both = { ...product, views: [back, ...product.views] };
  const grouped = regroupWithLinkedPhotos(both, ['Colour'], linked);
  assert.ok(setupOf(grouped).assignments.every(({ viewId }) => viewId === 'front'));
  assert.ok(variantPhotoCoverageIssues(grouped).every(({ viewId }) => viewId === 'front'));
});

test('a new, moved or resized shared area asks again, except on a photo with its own area', () => {
  const { filled } = shop({ Colour: ['Red', 'Blue', 'Green'] }, ({ Colour }) => Colour!);
  const keys = getVariantPhotoGroups(filled).map(({ key }) => key);
  const confirmed = confirmVariantPhotoAlignments(filled, 'front', keys);
  setupOf(confirmed).assignments.find(({ groupKey }) => groupKey === keys[1])!.placementRects = {
    chest: { centerX: 0.4, centerY: 0.5, width: 0.2, height: 0.2 },
  };
  const change = (placements: ReturnType<typeof area>[]) =>
    recheckChangedAreas(confirmed, { ...confirmed, views: [{ ...confirmed.views[0]!, placements }] });
  const asked = (product: PlacementProduct) => variantPhotoCoverageIssues(product).map(({ groupLabel }) => groupLabel);
  assert.deepEqual(asked(confirmed), []);
  assert.deepEqual(asked(change([area('chest', 0.6)])), ['Green']);
  assert.deepEqual(asked(change([area('chest', 0.5), area('sleeve', 0.2)])), ['Blue', 'Green']);
  assert.deepEqual(asked(change([{ ...area('chest', 0.5), name: 'Renamed' }])), []);
});

test('another shape is more than 2% difference in width divided by height', () => {
  const { filled } = shop({ Colour: ['Red', 'Blue', 'Green'] }, ({ Colour }) => Colour!);
  const heights: Record<string, number> = { Blue: 985, Green: 1250 };
  const product = {
    ...filled,
    images: filled.images.map((image) => ({ ...image, height: heights[image.id] ?? image.height })),
  };
  const shapes = variantPhotoCards(product, 'front').map(({ otherShape }) => otherShape);
  assert.deepEqual(shapes, [false, false, true]);
});

test('a filled-in product starts on the group that shows the main photo, wherever that is in the list', () => {
  const { filled, linked } = shop({ Colour: ['Red', 'Blue', 'White'] }, ({ Colour }) => Colour!, 'White');
  assert.equal(mainPhotoGroupKey(filled, 'front'), JSON.stringify([['Colour', 'White']]));
  assert.equal(mainPhotoGroupKey(regroupWithLinkedPhotos(filled, [], linked), 'front'), undefined);
});

test('a replaced main photo is checked on the view; groups that show it have nothing of their own to confirm', () => {
  const { filled } = shop({ Colour: ['Red', 'Blue', 'White'] }, ({ Colour }) => Colour!, 'White');
  const [red, blue, white] = getVariantPhotoGroups(filled).map(({ key }) => key);
  const shared = setVariantPhotoImage(filled, 'front', [red!], null, { useShared: true });
  const replaced = {
    ...shared,
    views: [{ ...shared.views[0]!, imageUrl: url('own'), needsAlignmentReview: true }],
  };
  const asked = variantPhotoCoverageIssues(replaced).map(({ groupKey }) => groupKey);
  assert.deepEqual(asked, [blue, white]);
  assert.deepEqual(variantPhotoCoverageIssues(confirmVariantPhotoAlignments(replaced, 'front', asked)), []);
  const reasons = placementPublicationIssues(replaced, 'EUR').map(({ reason }) => reason);
  assert.ok(reasons.includes('alignment-review'), 'the view itself still blocks publishing');
});

test('a replaced main photo also asks for the check of a group with its own area on it', () => {
  const { filled } = shop({ Colour: ['Red', 'Blue', 'White'] }, ({ Colour }) => Colour!, 'White');
  const [red, blue] = getVariantPhotoGroups(filled).map(({ key }) => key);
  const shared = setVariantPhotoImage(filled, 'front', [red!, blue!], null, { useShared: true });
  const own = setVariantPhotoPlacementRect(shared, 'front', red!, 'chest', area('chest', 0.3).rect);
  const before = confirmVariantPhotoAlignments(
    own,
    'front',
    getVariantPhotoGroups(own).map(({ key }) => key),
  );
  const after = recheckChangedAreas(before, {
    ...before,
    views: [{ ...before.views[0]!, imageUrl: url('own'), needsAlignmentReview: true }],
  });
  const asked = (product: PlacementProduct) => variantPhotoCoverageIssues(product).map(({ groupLabel }) => groupLabel);
  assert.deepEqual(asked(before), []);
  assert.deepEqual(asked(after), ['Red']);
});

test('going through 250 groups groups the variants once, not once per group', () => {
  const { filled } = shop(
    { Colour: list(25, 'Colour'), Size: list(10, 'Size') },
    ({ Colour, Size }) => `${Colour} ${Size}`,
  );
  let reads = 0;
  const setup = setupOf(filled);
  const counted = {
    ...filled,
    variantPhotos: Object.defineProperty({ ...setup }, 'variants', { get: () => (reads++, setup.variants) }),
  };
  assert.equal(variantPhotoCards(counted, 'front').length, 250);
  assert.equal(variantPhotoCoverageIssues(counted).length, 249);
  assert.ok(reads <= 2, `${reads} times`);
});

test('250 variants are filled in quickly', () => {
  const started = performance.now();
  const { filled } = shop({ Colour: list(25, 'Colour'), Size: list(10, 'Size') }, ({ Colour }) => Colour!);
  assert.equal(Object.keys(photosOf(filled)).length, 25);
  assert.ok(performance.now() - started < 2000);
});

test('a size missing a photo for just one finish keeps the main image, even with shared links', () => {
  const { filled } = shop({ Size: ['Small', 'Large'], Finish: ['Matte', 'Gloss'] }, ({ Size, Finish }) =>
    Size === 'Small' ? 'main' : Finish === 'Gloss' ? 'large' : null,
  );
  assert.deepEqual(setupOf(filled).groupingOptionIds, ['Size', 'Finish']);
  assert.deepEqual(photosOf(filled), {
    'Small / Matte': 'main',
    'Small / Gloss': 'main',
    'Large / Matte': undefined,
    'Large / Gloss': 'large',
  });
  assert.equal(variantPhotoCoverageIssues(filled).length, 1);
});
