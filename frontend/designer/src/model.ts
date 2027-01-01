import type { ProductConfig } from './config';
import { type PercentPoint, printWidthPercent, resolvePrintCenter } from './position-geometry';
import { priceFormatter } from './price-format';

export type View = string;
export type PositionId = string;
export type Method = string;
export type ColorId = string;
export type Position = ProductConfig['positions'][number];

export interface Artwork {
  id: string;
  name: string;
  url: string;
  width: number;
  height: number;
  /** Only for a raster image; `width` and `height` may keep just its shape. */
  pixels?: { width: number; height: number };
  sample?: boolean;
  previewExpiresAt?: string;
  assetExpiresAt?: string;
}

export interface Print {
  id: PositionId;
  artworkId: string | null;
  deferredIntentId?: string;
  size: number;
  method: Method;
  position?: PercentPoint | undefined;
}

export const samples: Artwork[] = [
  {
    id: 'north',
    name: 'North outdoor club.svg',
    url: '/club-logo.svg',
    width: 300,
    height: 180,
    sample: true,
  },
  {
    id: 'trail',
    name: 'Take the long way.svg',
    url: '/trail-logo.svg',
    width: 300,
    height: 320,
    sample: true,
  },
];

export type Quantities = Partial<Record<string, number>>;

export interface ProductPageSelection {
  variantId: string;
  quantity: number;
}

/** A number input rewrites or drops typed separators ("1,5" becomes 15), so the field is text. Thousands may be grouped
 * as the page's language does it. */
export function enteredQuantity(text: string, locale: string): number {
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (!/^[1-9]\d{0,2}(?:([^\d])\d{3})(?:\1\d{3})*$/.test(trimmed)) return Number.NaN;
  // French groups with a narrow space, which no keyboard has.
  const plainSpace = (value: string | undefined) => value?.replace(/[\u00a0\u202f]/, ' ');
  const separator = new Intl.NumberFormat(locale).formatToParts(1_000_000).find(({ type }) => type === 'group')?.value;
  return plainSpace(trimmed.match(/\D/)?.[0]) === plainSpace(separator)
    ? Number(trimmed.replace(/\D/g, ''))
    : Number.NaN;
}

export function isValidQuantity(quantity: number, maximum: number): boolean {
  return Number.isSafeInteger(quantity) && quantity >= 0 && quantity <= maximum;
}

export interface VariantMatrixCell {
  rowId: string;
  columnId: string;
  variantId: string;
  available: boolean;
  soldOut?: boolean | undefined;
  /** The store's option names and values, in its order. */
  options?: [name: string, value: string][] | undefined;
}

interface SelectedVariant {
  variantId: string;
  quantity: number;
}

export interface Design {
  id: string;
  options?: { optionId: string; valueId: string }[];
  prints: Print[];
  quantities: Quantities;
  variants?: SelectedVariant[];
}

export const totalQuantity = (quantities: Quantities): number =>
  Object.values(quantities).reduce<number>((sum, quantity) => sum + (quantity ?? 0), 0);

// State belongs to one config: width indexes are not portable between configs.
export function createProductModel(config: ProductConfig, moneyLocale = config.locale, activeColor?: ColorId) {
  const money = priceFormatter(config.currency, moneyLocale);

  function positionFor(id: PositionId, colorId = activeColor): Position {
    const position = config.positions.find((entry) => entry.id === id);
    if (!position) throw new Error(`Unknown position: ${id}`);
    const override = colorId ? config.positionOverrides?.[colorId]?.[id] : undefined;
    return override ? { ...position, ...override } : position;
  }

  function methodFor(id: Method): ProductConfig['methods'][number] {
    const method = config.methods.find((entry) => entry.id === id);
    if (!method) throw new Error(`Unknown method: ${id}`);
    return method;
  }

  function isCombinationAvailable(positionId: PositionId, sizeIndex: number, methodId: Method): boolean {
    return typeof positionFor(positionId).methodSizePrices[methodId]?.[sizeIndex] === 'number';
  }

  function printPrice(print: Print): number {
    const price = positionFor(print.id).methodSizePrices[print.method]?.[print.size];
    if (typeof price !== 'number')
      throw new Error(`Unavailable print option: ${print.id}/${print.method}/${print.size}`);
    return price;
  }

  function unitPrice(prints: Print[]): number {
    return config.basePrice + prints.reduce((sum, print) => sum + printPrice(print), 0);
  }

  // The model is reused between edits. Index the matrix when a priced quantity first needs it.
  let variantsByQuantityKey: Map<string, VariantMatrixCell> | undefined;
  /** Exact, also where a large order passes the safe integers. */
  function totalPrice(prints: Print[], quantities: Quantities): bigint {
    if (!config.variantBasePrices) return BigInt(unitPrice(prints)) * BigInt(totalQuantity(quantities));
    const decoration = prints.reduce((sum, print) => sum + printPrice(print), 0);
    let total = 0n;
    for (const [key, quantity] of Object.entries(quantities)) {
      if (!quantity) continue;
      variantsByQuantityKey ??= new Map(config.variantMatrix?.map((cell) => [`${cell.rowId}:${cell.columnId}`, cell]));
      const cell = variantsByQuantityKey.get(key);
      const base = cell ? config.variantBasePrices[cell.variantId] : undefined;
      if (!cell?.available || base === undefined || !isValidQuantity(quantity, config.maxQuantity))
        throw new Error('Invalid priced variant quantity');
      total += BigInt(base + decoration) * BigInt(quantity);
    }
    return total;
  }
  function basePriceRange(quantities?: Quantities): [number, number] {
    if (!config.variantBasePrices) return [config.basePrice, config.basePrice];
    const selected =
      config.variantMatrix?.filter(
        (cell) =>
          cell.available &&
          (!quantities ||
            Object.values(quantities).every((quantity) => !quantity) ||
            (quantities[`${cell.rowId}:${cell.columnId}`] ?? 0) > 0),
      ) ?? [];
    const amounts = selected
      .map((cell) => config.variantBasePrices?.[cell.variantId])
      .filter((amount): amount is number => amount !== undefined);
    return amounts.length ? [Math.min(...amounts), Math.max(...amounts)] : [config.basePrice, config.basePrice];
  }
  function moneyRange(range: [number, number]): string {
    return range[0] === range[1] ? money(range[0]) : `${money(range[0])}–${money(range[1])}`;
  }

  function printPriceRange(positionId: PositionId): [number, number] {
    const position = positionFor(positionId);
    const prices = position.dimensions.flatMap((_, size) =>
      position.methodIds.flatMap((method) =>
        isCombinationAvailable(positionId, size, method)
          ? [printPrice({ id: positionId, artworkId: null, size, method })]
          : [],
      ),
    );
    if (!prices.length) throw new Error(`No priced print options configured for ${positionId}`);
    return [Math.min(...prices), Math.max(...prices)];
  }

  function imageFor(colorId: ColorId, viewId: View): string | undefined {
    return config.colors.find((color) => color.id === colorId)?.images?.[viewId];
  }

  function initialPrint(id: PositionId): Print {
    const position = positionFor(id);
    const size = position.dimensions.findIndex((_, index) =>
      position.methodIds.some((method) => isCombinationAvailable(id, index, method)),
    );
    if (size < 0) throw new Error(`No priced print options configured for ${id}`);
    const method = position.methodIds.find((candidate) => isCombinationAvailable(id, size, candidate));
    if (method === undefined) throw new Error(`No method configured for ${id}`);
    return { id, artworkId: null, size, method };
  }

  function updatePrintOption(print: Print, change: Partial<Pick<Print, 'size' | 'method'>>): Print | null {
    const updated = { ...print, ...change };
    if (isCombinationAvailable(updated.id, updated.size, updated.method)) return updated;
    if (change.method !== undefined && change.size === undefined) {
      const nextSize = positionFor(updated.id).dimensions.findIndex((_, index) =>
        isCombinationAvailable(updated.id, index, updated.method),
      );
      return nextSize < 0 ? null : { ...updated, size: nextSize };
    }
    return null;
  }

  function isSizeAvailable(colorId: ColorId, sizeId: string): boolean {
    const color = config.colors.find((entry) => entry.id === colorId);
    if (config.variantMatrix !== undefined)
      return Boolean(
        color &&
          config.sizes.some((size) => size.id === sizeId) &&
          config.variantMatrix.some((cell) => cell.rowId === colorId && cell.columnId === sizeId && cell.available),
      );
    return Boolean(
      color && config.sizes.some((size) => size.id === sizeId) && color.availableSizeIds?.includes(sizeId),
    );
  }

  function canDeferArtwork(positionId: PositionId): boolean {
    return positionFor(positionId).artworkLater ?? config.artworkLater;
  }

  function canMoveArtwork(positionId: PositionId): boolean {
    return positionFor(positionId).movementArea !== undefined;
  }

  function printCenter(print: Print): PercentPoint {
    return resolvePrintCenter(positionFor(print.id), print);
  }

  function artworkWidthPercent(print: Print): number | null {
    return printWidthPercent(positionFor(print.id), print.size);
  }

  return {
    positionFor,
    methodFor,
    printPrice,
    isCombinationAvailable,
    unitPrice,
    totalPrice,
    basePriceRange,
    moneyRange,
    printPriceRange,
    money,
    imageFor,
    initialPrint,
    updatePrintOption,
    isSizeAvailable,
    canDeferArtwork,
    canMoveArtwork,
    printCenter,
    artworkWidthPercent,
  };
}
