import type { Artwork, Print } from '@insignia/designer';

export type Art = Omit<Artwork, 'id'>;
type Text = [en: string, nl: string];
export const samples: Art[] = [
  { url: '/assets/sun.webp', name: 'Sun Club.png', width: 1024, height: 1024, pixels: { width: 1024, height: 1024 } },
  { url: '/assets/ridge.svg', name: 'Ridgeline.svg', width: 240, height: 182 },
  { url: '/assets/flower.svg', name: 'Good Days.svg', width: 240, height: 222 },
];
export const productName: Text = ['Classic T-shirt', 'Klassiek T-shirt'];
export const currency = 'EUR';
/** In cents, like every price here. */
export const basePrice = 1995;
export const sizes = ['S', 'M', 'L', 'XL'];
export const colors = ['#ffffff', '#bcdaf7', '#fee5b0', '#9fcab9'];
export const colorNames: Text[] = [
  ['White', 'Wit'],
  ['Sky blue', 'Lichtblauw'],
  ['Butter', 'Geel'],
  ['Mint', 'Mintgroen'],
];
/** Drawn beforehand: a mask and blend mode over one photo cost a phone too much on every redraw. */
export const shirts = ['white', 'sky', 'butter', 'mint'].map((name) => '/assets/tee-' + name + '.webp');
export const methods: { id: string; label: Text }[] = [
  { id: 'print', label: ['Screen print', 'Zeefdruk'] },
  { id: 'embroidery', label: ['Embroidery', 'Borduren'] },
];
export const methodIds = methods.map(({ id }) => id);
const squares = (sizes: number[]) => sizes.map((mm) => ({ width: mm, height: mm }));
export const position = {
  id: 'front',
  name: ['Centre front', 'Middenvoor'] as Text,
  view: 'front',
  x: 50,
  y: 41,
  width: 16,
  maximumHeight: 16,
  movementArea: { x: 50, y: 49, width: 49, height: 62 },
  dimensions: [12, 20, 28],
  printAreasMm: squares([120, 200, 280]),
  methodIds,
  methodSizePrices: { print: [500, 750, 1000], embroidery: [900, 1300, 1800] },
};
const sleeve = (id: string, name: Text, x: number): typeof position => ({
  id,
  name,
  view: 'front',
  x,
  y: 43,
  width: 8,
  maximumHeight: 8,
  movementArea: { x, y: 43, width: 14, height: 15 },
  dimensions: [6, 8],
  printAreasMm: squares([60, 80]),
  methodIds,
  methodSizePrices: { print: [350, 450], embroidery: [600, 750] },
});
export const positions = [
  position,
  sleeve('left-sleeve', ['Left sleeve', 'Linkermouw'], 85),
  sleeve('right-sleeve', ['Right sleeve', 'Rechtermouw'], 15),
];
export const positionOf = (print: Print) => positions.find(({ id }) => id === print.id) ?? position;
export const initial: Print = { id: 'front', artworkId: 'custom', size: 2, method: 'print' };
