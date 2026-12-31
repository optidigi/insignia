import type { Print } from '@insignia/designer';
import { centimetres } from '@insignia/visualizer/fit';
import type { PositionGeometry } from '../../../../../frontend/designer/src/position-geometry';
import type { Translate } from '../navigation';
import { methodIds, position, positions } from '../product';

/** Middle and size, in percent of the photo. */
export type Rect = { x: number; y: number; width: number; height: number };
/** `percent` of the artwork area. Without a price, a method is not offered in this size. */
export type Size = { name: string; percent: number; prices: Record<string, number | null> };
export type Placement = {
  id: string;
  name: string;
  area: Rect;
  movable: boolean;
  sizes: Size[];
  methods: string[];
  later: boolean;
};
export type Setup = { view: string; placements: Placement[] };
/** What the Designer needs to show the setup. */
export type Store = ReturnType<typeof storeOf>;

export const at = ({ x, y, width, height }: Rect) => ({
  left: `${x - width / 2}%`,
  top: `${y - height / 2}%`,
  width: `${width}%`,
  height: `${height}%`,
});
export const between = (value: number, least: number, most: number) => Math.min(most, Math.max(least, value));
export const smallest = 2;
/** Keeps the size and moves the area onto the photo. */
export const inside = (area: Rect): Rect => ({
  ...area,
  x: between(area.x, area.width / 2, 100 - area.width / 2),
  y: between(area.y, area.height / 2, 100 - area.height / 2),
});

/** The photo is measured: this many millimetres are one percent of it. */
const scale = position.printAreasMm[0].width / position.width;
const millimetres = ({ width, height }: Rect, percent = 100) => ({
  width: (width * percent * scale) / 100,
  height: (height * percent * scale) / 100,
});
export const cm = (t: Translate, area: Rect, percent?: number) =>
  centimetres(millimetres(area, percent), t('en', 'nl')) + ' cm';
/** The example's movement area, or as much more as the artwork area needs: it has to contain that. */
export function movementArea({ area }: Placement): Rect {
  const side = (middle: 'x' | 'y', size: 'width' | 'height') => {
    const edge = (way: number) =>
      way * Math.max(...[area, position.movementArea].map((r) => way * r[middle] + r[size] / 2));
    return [(edge(1) + edge(-1)) / 2, edge(1) - edge(-1)];
  };
  const [[x, width], [y, height]] = [side('x', 'width'), side('y', 'height')];
  return { x, y, width, height };
}
export function placeOf(placement: Placement) {
  const { area, movable, sizes } = placement;
  return {
    x: area.x,
    y: area.y,
    width: (area.width * sizes[0].percent) / 100,
    maximumHeight: (area.height * sizes[0].percent) / 100,
    ...(movable && { movementArea: movementArea(placement) }),
    printAreasMm: sizes.map(({ percent }) => millimetres(area, percent)),
    dimensions: sizes.map(({ percent }) => millimetres(area, percent).width / 10),
  } satisfies PositionGeometry & { printAreasMm: object };
}
const offered = ({ methods, sizes }: Placement) =>
  methods.filter((id) => sizes.some(({ prices }) => prices[id] != null));
export const complete = (placement: Placement) => offered(placement).length > 0;
/** Like in the app, only these placements are in the preview. */
export function ready(placement: Placement) {
  const { name, sizes } = placement;
  const names = sizes.map((size) => size.name.trim().toLowerCase());
  const each = (values: unknown[]) => new Set(values).size === sizes.length;
  return (
    complete(placement) && !!name.trim() && names.every(Boolean) && each(names) && each(sizes.map((s) => s.percent))
  );
}
export function storeOf({ view, placements }: Setup, selected: string | undefined, color: number, t: Translate) {
  const shown = placements.filter(ready);
  const first = shown.find(({ id }) => id === selected) ?? shown[0];
  const [method] = offered(first);
  const size = first.sizes.reduce(
    (best, { percent, prices }, i) =>
      prices[method] != null && (best < 0 || percent > first.sizes[best].percent) ? i : best,
    -1,
  );
  return {
    view,
    notice:
      shown.length < placements.length
        ? t(
            `Showing ${shown.length} of ${placements.length} placements; unfinished ones are left out.`,
            `Je ziet ${shown.length} van de ${placements.length} decoratieplekken; wat niet af is, ontbreekt.`,
          )
        : undefined,
    places: shown.map((placement) => {
      const { id, name, sizes, later } = placement;
      const methodIds = offered(placement);
      return {
        id,
        name,
        view: 'front',
        ...placeOf(placement),
        sizeLabels: sizes.map((entry) => entry.name),
        methodIds,
        methodSizePrices: Object.fromEntries(
          methodIds.map((method) => [method, sizes.map(({ prices }) => prices[method] ?? null)]),
        ),
        artworkLater: later,
      };
    }),
    shown: { color, print: { id: first.id, artworkId: 'custom', size, method } satisfies Print },
  };
}
/** `Size 1`, or the first number that is free. */
export function nextName(base: string, used: { name: string }[]) {
  let number = 1;
  while (used.some(({ name }) => name === `${base} ${number}`)) number++;
  return `${base} ${number}`;
}
export function startOf(t: Translate): Setup {
  const size = (name: string, percent: number, print: number, embroidery: number): Size => ({
    name,
    percent,
    prices: { print, embroidery },
  });
  const [front, sleeve] = positions;
  return {
    view: t('Front', 'Voorkant'),
    placements: [
      {
        id: front.id,
        name: t(...front.name),
        area: { x: 50, y: 41, width: 36, height: 36 },
        movable: true,
        sizes: [size(t('Small', 'Klein'), 50, 500, 900), size(t('Large', 'Groot'), 100, 1000, 1800)],
        methods: methodIds,
        later: false,
      },
      {
        id: sleeve.id,
        name: t(...sleeve.name),
        area: { x: 85, y: 43, width: 12, height: 12 },
        movable: false,
        sizes: [size(t('Standard', 'Standaard'), 100, 450, 750)],
        methods: methodIds,
        later: false,
      },
    ],
  };
}
