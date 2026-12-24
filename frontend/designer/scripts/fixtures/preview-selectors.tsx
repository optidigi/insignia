import { render } from 'preact';
import { configSchema } from '../../src/config';
import { Designer } from '../../src/designer';
import type { Artwork } from '../../src/model';
import { createProductModel } from '../../src/model';
import type { DesignerPorts } from '../../src/runtime';
import '../../src/style.css';
import '../../src/theme.css';
import '../../src/polish.css';
import '../../src/review.css';

const parameters = new URLSearchParams(location.search);
const named = parameters.get('palette') === 'named';
const missingSwatches = parameters.get('palette') === 'missing';
// A one-option product (e.g. only "Color"): its single row is the generic "Selection" and the option is the column.
const oneOption = parameters.get('palette') === 'one-option';
const count = Number(parameters.get('views') ?? 3);
const viewNames = parameters.getAll('name');
const longPickers = parameters.has('longPickers');
// Four sizes switch the quantity step from the compact stepper layout to the plain grid.
const sizes = (
  oneOption
    ? [
        { id: 'small', label: 'Ice' },
        { id: 'medium', label: 'Navy' },
      ]
    : [
        { id: 'small', label: 'Small' },
        { id: 'medium', label: 'Medium' },
        { id: 'large', label: 'Large' },
        { id: 'xl', label: 'XL' },
      ]
).slice(0, Number(parameters.get('sizes') ?? 1));
const sizeIds = sizes.map((size) => size.id);
const missingSize = parameters.get('missingSize');
const whiteSizeIds = missingSize ? sizeIds.filter((id) => id !== 'xl') : sizeIds;
const config = configSchema.parse({
  id: 'preview-selector-fixture',
  name: 'Preview selector fixture',
  description: 'Product preview selector regression fixture.',
  storeName: 'Fixture store',
  productName: 'Fixture product',
  productDescription: 'Product preview selector regression fixture.',
  basePrice: 1000,
  currency: 'EUR',
  locale: 'en-GB',
  garment: 'tshirt',
  preview: 'illustration',
  maxQuantity: 99,
  artworkLater: false,
  artworkOnly: parameters.has('artworkOnly'),
  optionPresentation: oneOption
    ? {
        rowOption: { label: 'Selection', display: 'named-choice', labelSource: 'generic-selection' },
        columnOption: { label: 'Color' },
      }
    : {
        rowOption: { label: 'Colour', display: named ? 'named-choice' : 'swatch' },
        columnOption: { label: 'Size' },
      },
  sizes,
  colors: oneOption
    ? [{ id: 'white', name: 'Selection', nameSource: 'generic-selection', availableSizeIds: sizeIds }]
    : [
        {
          id: 'white',
          name: 'Warm white with a very long merchant supplied finish name',
          ...(!named && !missingSwatches && { hex: '#ffffff' }),
          availableSizeIds: whiteSizeIds,
        },
        {
          id: 'navy',
          name: 'Midnight navy with a very long merchant supplied finish name',
          ...(!named && !missingSwatches && { hex: '#102030' }),
          availableSizeIds: sizeIds,
        },
        ...Array.from({ length: longPickers ? 24 : 0 }, (_, index) => ({
          id: `color-${index + 1}`,
          name: `Colour ${index + 1}`,
          hex: '#447799',
          availableSizeIds: sizeIds,
        })),
      ],
  // Variant prices that differ make the per-item price a "from" price (T3a-2).
  ...(parameters.has('variedPrices') && { variantBasePrices: { '100': 1000, '110': 1200 } }),
  // A production choice adds its own Edit button on Review (T4-5).
  ...(parameters.has('productionOption') && {
    productionOptions: [{ id: 'finish', label: 'Finish', values: [{ id: 'matte', label: 'Matte' }] }],
  }),
  ...(missingSize === 'matrix' && {
    variantMatrix: (
      [
        ['white', whiteSizeIds],
        ['navy', sizeIds],
      ] as const
    ).flatMap(([rowId, ids], row) =>
      ids.map((columnId, column) => ({ rowId, columnId, variantId: String(100 + 10 * row + column), available: true })),
    ),
  }),
  views: Array.from({ length: count }, (_, index) => ({
    ...([
      { id: 'front', label: 'Front with a very long merchant supplied view name', illustration: 'front' },
      { id: 'back', label: 'Back with a very long merchant supplied view name', illustration: 'back' },
      { id: 'left', label: 'Left sleeve', illustration: 'left' },
      { id: 'right', label: 'Right sleeve', illustration: 'right' },
    ][index] ?? { id: `view-${index + 1}`, label: `Side ${index + 1}` }),
    ...(viewNames[index] && { label: viewNames[index] }),
  })),
  positions: [
    {
      id: 'front-print',
      name: 'Front print',
      view: 'front',
      x: 50,
      y: 45,
      width: 20,
      movementArea: { x: 50, y: 45, width: 40, height: 40 },
      price: 100,
      dimensions: [10],
      sizePrices: [100],
      methodIds: ['screen'],
    },
    ...Array.from({ length: longPickers ? 12 : 0 }, (_, index) => ({
      id: `print-${index + 1}`,
      name: `Print ${index + 1}`,
      view: 'front',
      x: 50,
      y: 45,
      width: 20,
      price: 100,
      dimensions: [10],
      sizePrices: [100],
      methodIds: ['screen'],
    })),
  ],
  methods: [{ id: 'screen', label: 'Screen printing', surcharge: 0 }],
});
const artwork: Artwork = {
  id: 'fixture-artwork',
  name: 'fixture-logo.svg',
  width: 10,
  height: 10,
  url: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'%3E%3Cpath fill='red' d='M0 0h10v10H0z'/%3E%3C/svg%3E",
};
const ports: DesignerPorts = {
  artwork: {
    upload: async () => {
      throw new Error('Not used by selector checks');
    },
  },
  cart: {
    commit: async () => {
      throw new Error('Not used by selector checks');
    },
  },
};
render(
  <Designer
    config={config}
    ports={ports}
    isOpen
    onOpenChange={() => undefined}
    initialPrints={[{ ...createProductModel(config).initialPrint('front-print'), artworkId: artwork.id }]}
    initialArtworks={[artwork]}
    locale="en-GB"
  />,
  document.getElementById('root')!,
);
