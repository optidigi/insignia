import {
  ARTWORK_MAX_EDGE_PX,
  ARTWORK_MAX_PIXELS,
  PurchasePrivateUrlSchema,
  type PurchaseView,
} from '@insignia/contracts';
import { type AdminLocaleSnapshot, adminMessage, createAdminTranslator } from '@insignia/ui-localization/admin';
import { formatExactCount } from '@insignia/ui-localization/core';
import { type GeometryV1, type PixelRect, projectScene, validateGeometry } from '@insignia/ui-visualizer/geometry';
import { authenticatedJson, isShopifyBusy } from './admin-request.js';
import { artworkPlace } from './artwork-file-name.ts';
import {
  assertProductionSheetAvailable,
  type ExportMessage,
  holdForPlacements,
  lowResolutionPixels,
  ProductionSheetError,
  type ProductionWarning,
  productionArtworkAvailable,
  productionArtworkSize,
  productionOrderWarnings,
  productionSheetOrderMessage,
} from './production-sheet.js';
import { purchasedVariantLabel } from './purchase-presentation.ts';
import {
  designsToMake,
  nothingToMake,
  remainingQuantity,
  remainingTotal,
  variantsToMake,
} from './purchase-remaining.ts';

export interface ProductionSheetProgress {
  phase: 'design' | 'artwork' | 'garment' | 'page';
  design: number;
  designs: number;
  label: ExportMessage;
}

export interface ProductionSheetLimits {
  maxPages: number;
  maxBytes: number;
}

export interface ProductionSheetResult {
  pages: { url: string; label: string; selectorLabel?: string; png: Blob }[];
  expiresAt: number;
  hold: boolean;
  warnings: ProductionWarning[];
  generatedAt: string;
  documentTitle?: string;
  dispose(): void;
}

const english = createAdminTranslator('en');

const pageWidth = 1240,
  pageHeight = 1754,
  margin = 64,
  bottom = 114;
/** The only text sizes: the order number, a product's name and everything else. */
const ORDER = 42,
  NAME = 29,
  TEXT = 22;
/** The only distances: between blocks and inside one. */
const BLOCK = 48,
  INSIDE = 24;
const LINE = 31,
  ROW = 46;
/** Text in a table or a box starts this far inside its edge. */
const INSET = 12;
/** Light enough for black text, dark enough to be seen on paper. */
const BAND = '#e8ebed';
/** The columns of every side: the photo, the artwork, its explanation. */
const photoWidth = 454,
  photoHeight = 340,
  printX = margin + photoWidth + 44,
  factsX = 156,
  thumbWidth = 124,
  thumbHeight = 94,
  thumbTop = 46;
/** The order note in full up to this many characters, and never so many lines that it pushes the order off the page. */
const NOTE_CHARACTERS = 300,
  NOTE_LINES = 12;
type BoxLine = { value: string; weight: number; rtl?: boolean };
/** Rasterize the worksheet at 150dpi so browser Unicode/shaping matches its on-screen labels. */
export async function renderProductionSheet(
  purchase: PurchaseView,
  signal: AbortSignal,
  onProgress?: (progress: ProductionSheetProgress) => void,
  limits?: ProductionSheetLimits,
  localization: AdminLocaleSnapshot = english,
): Promise<ProductionSheetResult> {
  if (
    limits &&
    (!Number.isSafeInteger(limits.maxPages) ||
      limits.maxPages <= 0 ||
      !Number.isSafeInteger(limits.maxBytes) ||
      limits.maxBytes <= 0)
  )
    throw new ProductionSheetError('budgetInvalid', adminMessage('exports:productionSheet.errors.budgetInvalid'));
  const maxPages = Math.min(200, limits?.maxPages ?? 200);
  const maxBytes = Math.min(64 * 1024 * 1024, limits?.maxBytes ?? 64 * 1024 * 1024);
  const preparedAt = Date.now();
  assertProductionSheetAvailable(purchase, preparedAt);
  const designs = designsToMake(purchase.groups);
  const urls: string[] = [];
  const images = new Map<string, ImageBitmap>();
  let totalBytes = 0;
  let decodedPixels = 0;
  let encodedBytes = 0;
  // The sheet holds drawn pictures only, so it lasts until a design or logo is deleted, not until its link ends.
  const expiresAt = Math.min(
    ...designs.flatMap((group) => [
      Date.parse(group.payloadExpiresAt),
      ...group.placements
        .filter((placement) => productionArtworkAvailable(group, placement, preparedAt))
        .map((placement) => Date.parse(placement.currentExpiresAt ?? '')),
    ]),
  );
  let currentDesign = 0;
  function report(phase: ProductionSheetProgress['phase'], label: ExportMessage) {
    onProgress?.({
      phase,
      design: currentDesign,
      designs: purchase.groups.length,
      label,
    });
  }
  const generatedAt = new Date().toISOString();
  let warnings = productionOrderWarnings(purchase, false, localization.formatLocale);
  const geometries = new Map<number, GeometryV1>();
  for (const group of designs) {
    try {
      if (!group.geometry)
        throw new ProductionSheetError(
          'geometryMissing',
          adminMessage('exports:productionSheet.errors.geometryMissing'),
        );
      const geometry = validateGeometry(group.geometry as GeometryV1);
      if (
        group.placements.some(
          (placement) =>
            !geometry.views.some((view) => view.placements.some((area) => area.id === placement.id)) ||
            !geometry.steps.some((step) => step.id === placement.stepId),
        )
      )
        throw new ProductionSheetError(
          'placementDetailsMissing',
          adminMessage('exports:productionSheet.errors.placementDetailsMissing'),
        );
      geometries.set(group.index, geometry);
    } catch {
      warnings = holdForPlacements(warnings);
    }
  }
  const hold = warnings.some((warning) => warning.tone === 'caution');
  const check = () => {
    signal.throwIfAborted();
    if (Date.now() >= expiresAt)
      throw new ProductionSheetError('artworkExpired', adminMessage('exports:productionSheet.errors.artworkExpired'));
  };
  async function image(url: string): Promise<ImageBitmap> {
    check();
    const cached = images.get(url);
    if (cached) return cached;
    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok || !response.body)
      throw new ProductionSheetError(
        'imageUnavailable',
        adminMessage('exports:productionSheet.errors.imageUnavailable'),
      );
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        totalBytes += value.byteLength;
        if (size > 2 * 1024 * 1024 || totalBytes > 64 * 1024 * 1024)
          throw new ProductionSheetError(
            'imageDataTooLarge',
            adminMessage('exports:productionSheet.errors.imageDataTooLarge'),
          );
        chunks.push(new Uint8Array(value));
      }
    } finally {
      await reader.cancel();
    }
    check();
    const result = await createImageBitmap(new Blob(chunks));
    try {
      check();
    } catch (error) {
      result.close();
      throw error;
    }
    if (
      result.width > ARTWORK_MAX_EDGE_PX ||
      result.height > ARTWORK_MAX_EDGE_PX ||
      result.width * result.height > ARTWORK_MAX_PIXELS
    ) {
      result.close();
      throw new ProductionSheetError(
        'imageDimensionsUnsupported',
        adminMessage('exports:productionSheet.errors.imageDimensionsUnsupported'),
      );
    }
    decodedPixels += result.width * result.height;
    if (decodedPixels > 32_000_000) {
      result.close();
      throw new ProductionSheetError(
        'imageCountExceeded',
        adminMessage('exports:productionSheet.errors.imageCountExceeded'),
      );
    }
    images.set(url, result);
    return result;
  }
  const pages: ProductionSheetResult['pages'] = [];
  const contentWidth = pageWidth - margin * 2;
  const orderLabel = localization.message(productionSheetOrderMessage(purchase));
  const orderDate = new Intl.DateTimeFormat(localization.formatLocale, {
    dateStyle: 'medium',
    timeZone: purchase.timeZone ?? 'UTC',
  }).format(new Date(purchase.orderCreatedAt));
  function drawingSurface() {
    const canvas = document.createElement('canvas');
    canvas.width = pageWidth;
    canvas.height = pageHeight;
    const context = canvas.getContext('2d');
    if (!context)
      throw new ProductionSheetError(
        'renderUnavailable',
        adminMessage('exports:productionSheet.errors.renderUnavailable'),
      );
    return { canvas, context };
  }
  let { canvas, context } = drawingSurface();
  /** The lowest line drawn so far; every block starts one distance below it. */
  let y = 0;
  let productTitle = '';
  let quantity = 0n;
  let designPage = 0;
  /** Where a product's next page would start its content: the same page without the note. */
  let freshTop = 0;
  const ink = '#181818';
  const muted = '#555555';
  const right = pageWidth - margin;
  const words = {
    variant: localization.t('exports:productionSheet.pdf.variant'),
    quantity: localization.t('exports:productionSheet.pdf.quantity'),
    total: localization.t('exports:productionSheet.pdf.total'),
    method: `${localization.t('exports:productionSheet.pdf.methodLabel')} `,
    step: `${localization.t('exports:productionSheet.pdf.decorationSizeLabel')} `,
    artwork: `${localization.t('exports:productionSheet.pdf.artworkSizeLabel')} `,
    note: localization.t('exports:productionSheet.pdf.orderNote'),
  };
  function draw(value: string, x: number, baseline: number, size = TEXT, weight = 400, color = ink) {
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    context.fillStyle = color;
    context.fillText(value, x, baseline);
  }
  function capHeight(size: number, weight: number) {
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    return Math.round(context.measureText('P').actualBoundingBoxAscent);
  }
  function widthOf(value: string, size = TEXT, weight = 400) {
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    return context.measureText(value).width;
  }
  const digitWidth = (weight: number) =>
    Math.max(...Array.from({ length: 10 }, (_, digit) => widthOf(number.format(digit), TEXT, weight)));
  /** A number that ends at the table's right edge, with every figure as wide as the widest one. */
  function figures(value: string, baseline: number, weight = 700) {
    const cell = digitWidth(weight);
    let x = right - INSET;
    for (const letter of [...value].reverse()) {
      const width = widthOf(letter, TEXT, weight);
      const room = /\p{Nd}/u.test(letter) ? cell : width;
      x -= room;
      draw(letter, x + (room - width) / 2, baseline, TEXT, weight);
    }
  }
  const figuresWidth = (value: string) => [...value].length * digitWidth(700);
  const number = new Intl.NumberFormat(localization.formatLocale);
  /** As a reader counts them: an emoji of several code points is one. */
  const characters = (value: string) =>
    [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)].map(({ segment }) => segment);
  function wrapped(value: string, size = TEXT, weight = 400, width = contentWidth): string[] {
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    const lines: string[] = [];
    let line = '';
    // A line doesn't break at a no-break space, as before a French colon.
    for (const word of value.replace(/[\r\n\t]+/g, ' ').split(/(?<=[^\S\u00a0\u202f])/u)) {
      if (context.measureText(line + word).width <= width) {
        line += word;
        continue;
      }
      if (line) {
        lines.push(line.trimEnd());
        line = '';
      }
      for (const segment of characters(word)) {
        if (context.measureText(line + segment).width > width && line) {
          lines.push(line.trimEnd());
          line = '';
        }
        line += segment;
      }
    }
    if (line) lines.push(line.trimEnd());
    return lines;
  }
  function compact(value: string, size: number, weight: number, width: number): string {
    const lines = wrapped(value, size, weight, width);
    if (lines.length <= 1) return value;
    const first = characters(lines[0] ?? '');
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    while (first.length && context.measureText(`${first.join('')}…`).width > width) first.pop();
    return `${first.join('')}…`;
  }
  function line(top: number, color = '#d9dfe3', height = 1.5) {
    context.fillStyle = color;
    context.fillRect(margin, top, contentWidth, height);
  }
  // P references carry identity in monochrome; colour is a second, faster visual cue.
  const placementColors = ['#0072b2', '#b34f00', '#00805a', '#864994', '#91572e', '#007f8b'];
  const placementColor = (index: number) => placementColors[index % placementColors.length] ?? ink;
  function badge(value: string, x: number, top: number, index: number) {
    context.save();
    const color = placementColor(index);
    context.fillStyle = '#fff';
    context.fillRect(x, top, 56, 34);
    context.globalAlpha = 0.12;
    context.fillStyle = color;
    context.fillRect(x, top, 56, 34);
    context.globalAlpha = 1;
    context.strokeStyle = color;
    context.lineWidth = 2;
    context.setLineDash([2, 4]);
    context.strokeRect(x + 1, top + 1, 54, 32);
    context.restore();
    draw(value, x + (56 - widthOf(value, TEXT, 700)) / 2, top + 25, TEXT, 700);
  }
  /** Lines from `top` down; the top of the first capital is `top` itself. */
  function text(lines: string[], x: number, top: number, size = TEXT, weight = 400, color = ink) {
    const step = size === NAME ? 39 : LINE;
    const cap = capHeight(size, weight);
    for (const [index, value] of lines.entries()) draw(value, x, top + cap + index * step, size, weight, color);
    return top + cap + (lines.length - 1) * step;
  }
  /** One box: black for what holds the order, a border for the rest. */
  function box(lines: BoxLine[], solid: boolean) {
    const all = lines.flatMap(({ value, weight, rtl }) =>
      wrapped(value, TEXT, weight, contentWidth - INSET * 2).map((part) => ({ part, weight, rtl })),
    );
    const height = ROW + (all.length - 1) * LINE;
    const first = y + Math.round((ROW - capHeight(TEXT, 600)) / 2);
    context.fillStyle = solid ? ink : '#fff';
    context.fillRect(margin, y, contentWidth, height);
    if (!solid) {
      context.strokeStyle = '#8a8a8a';
      context.lineWidth = 2;
      context.strokeRect(margin + 1, y + 1, contentWidth - 2, height - 2);
    }
    context.textAlign = 'left';
    for (const [index, { part, weight, rtl }] of all.entries()) {
      context.direction = rtl ? 'rtl' : 'ltr';
      text([part], margin + INSET, first + index * LINE, TEXT, weight, solid ? '#fff' : ink);
    }
    context.direction = 'ltr';
    y += height;
  }
  /** The customer's note, only ever drawn as text. A server from before the note sends none: not loaded either. */
  function orderNote(): BoxLine[] {
    const title = { value: words.note, weight: 700 };
    const note = purchase.orderNote;
    if (typeof note !== 'string')
      return [title, { value: localization.t('exports:productionSheet.pdf.orderNoteUnread'), weight: 400 }];
    const value = note.trim();
    if (!value) return [];
    const all = characters(value);
    const lines = all
      .slice(0, NOTE_CHARACTERS)
      .join('')
      .split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/u)
      .map((line) => line.replace(/\p{Cc}+/gu, ' ').trimEnd())
      .filter((line) => line.trim())
      .flatMap((line) => {
        // The first letter decides the direction, as browsers do.
        const rtl = /^\P{L}*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(line);
        return wrapped(line, TEXT, 400, contentWidth - INSET * 2).map((value) => ({ value, weight: 400, rtl }));
      });
    const last = lines[NOTE_LINES - 1] ?? lines.at(-1);
    if (all.length <= NOTE_CHARACTERS && lines.length <= NOTE_LINES) return [title, ...lines];
    if (last) last.value = compact(`${last.value}…`, TEXT, 400, contentWidth - INSET * 2);
    const full = { value: localization.t('exports:productionSheet.pdf.orderNoteFull'), weight: 700 };
    return [title, ...lines.slice(0, NOTE_LINES), full];
  }
  function newPage() {
    designPage++;
    ({ canvas, context } = drawingSurface());
    context.fillStyle = '#fff';
    context.fillRect(0, 0, pageWidth, pageHeight);
    const dateWidth = widthOf(orderDate);
    y = text([compact(orderLabel, ORDER, 750, contentWidth - dateWidth - 40)], margin, margin, ORDER, 750);
    draw(orderDate, right - dateWidth, y, TEXT, 400, muted);
    y += INSIDE;
    line(y);
    y += BLOCK;
    const holds = warnings.filter(({ tone }) => tone === 'caution');
    const others = warnings.filter(({ tone }) => tone !== 'caution');
    const note = pages.length ? [] : orderNote();
    const start = y;
    const boxes = [
      { lines: holds.map(({ message }) => ({ value: localization.message(message), weight: 600 })), solid: true },
      { lines: others.map(({ message }) => ({ value: localization.message(message), weight: 600 })), solid: false },
      { lines: note, solid: false },
    ].filter(({ lines }) => lines.length);
    freshTop = y;
    boxes.forEach(({ lines, solid }, index) => {
      if (index) y += INSIDE;
      box(lines, solid);
      if (lines !== note) freshTop = y;
    });
    if (boxes.length) y += BLOCK;
    if (freshTop > start) freshTop += BLOCK;
    // The same number as in the names of the artwork files.
    const name = purchase.groups.length > 1 ? `${currentDesign}. ${productTitle}` : productTitle;
    const title =
      designPage > 1 ? localization.t('exports:productionSheet.pdf.continuedSection', { section: name }) : name;
    const titleTop = y;
    y = text(wrapped(title, NAME, 700), margin, y, NAME, 700);
    freshTop += y - titleTop + 39;
  }
  /** The grey band of the table's head and of its total. */
  function band() {
    context.fillStyle = BAND;
    context.fillRect(margin, y, contentWidth, ROW);
    y += ROW;
    return y - Math.round((ROW - capHeight(TEXT, 400)) / 2);
  }
  function tableHead() {
    y += INSIDE;
    const base = band();
    draw(words.variant, margin + INSET, base);
    draw(words.quantity, right - INSET - widthOf(words.quantity), base);
  }
  /** Always the last row, so it stands under the quantities it adds up. */
  function totalRow(first = false) {
    if (first) y += INSIDE;
    const base = band();
    draw(words.total, margin + INSET, base, TEXT, 700);
    figures(formatExactCount(quantity, localization.formatLocale).formatted, base);
  }
  /** The next page of the same product: its name and its total stand on every page. */
  async function nextPage() {
    await finishPage();
    newPage();
    totalRow(true);
  }
  async function finishPage() {
    check();
    if (pages.length >= maxPages)
      throw new ProductionSheetError(
        'pageBudgetExceeded',
        adminMessage('exports:productionSheet.errors.pageBudgetExceeded'),
      );
    const pageNumber = number.format(pages.length + 1);
    draw(pageNumber, right - widthOf(pageNumber), pageHeight - margin, TEXT, 400, muted);
    report(
      'page',
      adminMessage('exports:productionSheet.progress.page', {
        formattedDesignNumber: new Intl.NumberFormat(localization.formatLocale).format(currentDesign),
        formattedDesignCount: new Intl.NumberFormat(localization.formatLocale).format(purchase.groups.length),
        formattedPage: new Intl.NumberFormat(localization.formatLocale).format(pages.length + 1),
      }),
    );
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob
            ? resolve(blob)
            : reject(
                new ProductionSheetError(
                  'imageEncodeFailed',
                  adminMessage('exports:productionSheet.errors.imageEncodeFailed'),
                ),
              ),
        'image/png',
      ),
    );
    check();
    encodedBytes += blob.size;
    if (encodedBytes > maxBytes)
      throw new ProductionSheetError(
        'imageBudgetExceeded',
        adminMessage('exports:productionSheet.errors.imageBudgetExceeded'),
      );
    const url = URL.createObjectURL(blob);
    urls.push(url);
    pages.push({
      url,
      label: localization.t('exports:productionSheet.pageLabel', {
        formattedPage: new Intl.NumberFormat(localization.formatLocale).format(pages.length + 1),
      }),
      png: blob,
    });
  }
  type Variants = PurchaseView['groups'][number]['variants'];
  const garments = new Map<
    number,
    {
      view: GeometryV1['views'][number];
      viewName: string;
      variant: Variants[number];
      variants: Variants;
      background: ImageBitmap;
    }[]
  >();
  /** Photo links end a minute after the order was read, so every photo is loaded before the first logo. */
  async function loadGarments(group: PurchaseView['groups'][number]) {
    const previews: NonNullable<ReturnType<typeof garments.get>> = [];
    garments.set(group.index, previews);
    const views =
      geometries
        .get(group.index)
        ?.views.filter((view) =>
          view.placements.some((area) => group.placements.some((placement) => placement.id === area.id)),
        ) ?? [];
    for (const view of views) {
      const imageRefFor = (variantId: string) =>
        view.variantImages.find((entry) => entry.variantId === variantId)?.image ?? view.image;
      const viewName =
        group.presentation?.labels.views?.[view.id] ??
        localization.t('exports:productionSheet.pdf.garmentViewFallback');
      // The same view can be shared only when both the image and effective placement rectangles match.
      const batches = new Map<string, Variants>();
      for (const variant of variantsToMake(group.variants)) {
        const key = JSON.stringify([
          imageRefFor(variant.variantId),
          view.placements.map((area) => [
            area.id,
            area.variantOverrides?.find((entry) => entry.variantId === variant.variantId)?.rect ?? area.rect,
          ]),
        ]);
        const batch = batches.get(key);
        if (batch) batch.push(variant);
        else batches.set(key, [variant]);
      }
      for (const variants of batches.values()) {
        const variant = variants[0];
        if (!variant) continue;
        report(
          'garment',
          adminMessage('exports:productionSheet.progress.designGarmentPreview', {
            formattedDesignNumber: new Intl.NumberFormat(localization.formatLocale).format(currentDesign),
            formattedDesignCount: new Intl.NumberFormat(localization.formatLocale).format(purchase.groups.length),
            viewName,
          }),
        );
        try {
          const imageRef = imageRefFor(variant.variantId);
          const url = imageRef ? group.imageUrls[imageRef.revisionId] : undefined;
          if (!url)
            throw new ProductionSheetError(
              'garmentImageUnavailable',
              adminMessage('exports:productionSheet.errors.garmentImageUnavailable'),
            );
          previews.push({ view, viewName, variant, variants, background: await image(url) });
        } catch {
          check();
          throw new ProductionSheetError(
            'garmentImageLoadFailed',
            adminMessage('exports:productionSheet.errors.garmentImageLoadFailed', {
              designNumber: new Intl.NumberFormat(localization.formatLocale).format(currentDesign),
              viewName,
            }),
          );
        }
      }
    }
  }
  const tick = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  try {
    // A design keeps its own number when another one has nothing left to make.
    for (const group of designs) {
      currentDesign = purchase.groups.indexOf(group) + 1;
      await loadGarments(group);
    }
    for (const [position, group] of designs.entries()) {
      check();
      currentDesign = purchase.groups.indexOf(group) + 1;
      report(
        'design',
        adminMessage('exports:productionSheet.progress.designQuantities', {
          formattedDesignNumber: new Intl.NumberFormat(localization.formatLocale).format(currentDesign),
          formattedDesignCount: new Intl.NumberFormat(localization.formatLocale).format(purchase.groups.length),
        }),
      );
      productTitle =
        purchase.lines.find((line) => line.productId === group.productId)?.title ??
        localization.t('exports:productionSheet.pdf.customizedItem');
      quantity = remainingTotal(group.variants);
      if (position) await finishPage();
      designPage = 0;
      newPage();
      if (compact(orderLabel, ORDER, 750, contentWidth - 300) !== orderLabel)
        y = text(wrapped(orderLabel), margin, y + INSIDE);
      if (nothingToMake(group.variants))
        y = text(wrapped(localization.t('orders:items.nothingToMake'), TEXT, 700), margin, y + INSIDE, TEXT, 700);
      // Empty for a product without variants (Default Title): only its total is shown.
      const variantName = (variantId: string) =>
        purchasedVariantLabel(
          purchase.lines.find((line) => line.productId === group.productId && line.variantId === variantId),
          localization.t('exports:productionSheet.pdf.variantUnavailable'),
        ) ?? '';
      type Box = { label: string; variant: (typeof group.variants)[number] };
      const optionGroups = new Map<string, Box[]>();
      for (const variant of group.variants) {
        const name = variantName(variant.variantId) || productTitle;
        const split = name.indexOf(' / ');
        const option = split > 0 && name !== productTitle ? name.slice(0, split) : '';
        const boxes = optionGroups.get(option) ?? [];
        boxes.push({ label: option ? name.slice(split + 3) : name, variant });
        optionGroups.set(option, boxes);
      }
      const [only] = group.variants;
      const listed =
        group.variants.length > 1 || (only && (variantName(only.variantId) || only.refundedQuantity))
          ? group.variants
          : [];
      if (listed.length) tableHead();
      for (const [index, variant] of listed.entries()) {
        const count = number.format(remainingQuantity(variant));
        const width = contentWidth - Math.max(140, figuresWidth(count) + 40);
        const lines = wrapped(variantName(variant.variantId) || productTitle, TEXT, 400, width);
        const notes = variant.refundedQuantity
          ? wrapped(
              localization.t('orders:items.refundedCount', { formattedCount: number.format(variant.refundedQuantity) }),
              TEXT,
              400,
              width,
            )
          : [];
        const height = ROW + (lines.length + notes.length - 1) * LINE;
        // The last variant and the total stay together.
        if (y + height + (index === listed.length - 1 ? ROW : 0) > pageHeight - bottom) {
          await finishPage();
          newPage();
          tableHead();
        }
        const top = y + Math.round((ROW - capHeight(TEXT, 400)) / 2);
        const base = text(lines, margin + INSET, top);
        if (notes.length) text(notes, margin + INSET, base + LINE - capHeight(TEXT, 400), TEXT, 400, muted);
        figures(count, top + capHeight(TEXT, 400));
        y += height;
        // The total's band closes the last row.
        if (index < listed.length - 1) line(y - 1.5);
      }
      totalRow(!listed.length);
      const artwork = new Map<string, { image: ImageBitmap; ratio: number }>();
      const geometry = geometries.get(group.index) ?? null;
      const previews = garments.get(group.index) ?? [];
      for (const [placementIndex, placement] of group.placements.entries()) {
        if (!productionArtworkAvailable(group, placement, preparedAt)) continue;
        const label =
          group.presentation?.labels.placements?.[placement.id] ??
          localization.t('exports:productionSheet.pdf.placementFallback', {
            formattedNumber: new Intl.NumberFormat(localization.formatLocale).format(placementIndex + 1),
          });
        report(
          'artwork',
          adminMessage('exports:productionSheet.progress.designArtwork', {
            formattedDesignNumber: new Intl.NumberFormat(localization.formatLocale).format(currentDesign),
            formattedDesignCount: new Intl.NumberFormat(localization.formatLocale).format(purchase.groups.length),
            placementName: label,
          }),
        );
        try {
          const lease = PurchasePrivateUrlSchema.parse(
            await authenticatedJson(
              `/api/purchases/v1/${encodeURIComponent(purchase.purchaseId)}/artwork/${encodeURIComponent(placement.currentAssetId ?? '')}/preview?sheet=1&${artworkPlace(group, placement)}`,
              { signal },
            ),
          );
          check();
          const bitmap = await image(lease.url);
          check();
          artwork.set(placement.id, { image: bitmap, ratio: lease.aspectRatio ?? bitmap.width / bitmap.height });
        } catch (error) {
          check();
          if ([401, 403].includes((error as { status?: number }).status ?? 0)) throw error;
          if ((error as { status?: number }).status === 409 && !isShopifyBusy(error))
            throw new ProductionSheetError('orderChanged', adminMessage('exports:productionSheet.errors.orderChanged'));
          throw new ProductionSheetError(
            'artworkLoadFailed',
            adminMessage('exports:productionSheet.errors.artworkLoadFailed', {
              designNumber: new Intl.NumberFormat(localization.formatLocale).format(currentDesign),
              placementName: label,
            }),
          );
        }
      }
      type Print = { placement: (typeof group.placements)[number]; index: number };
      const factsFor = ({ placement, index }: Print, width: number) => {
        const label =
          group.presentation?.labels.placements?.[placement.id] ??
          localization.t('exports:productionSheet.pdf.placementFallback', {
            formattedNumber: number.format(index + 1),
          });
        const method =
          group.presentation?.labels.methods?.[placement.methodId] ??
          localization.t('exports:productionSheet.pdf.methodUnavailable');
        const step =
          group.presentation?.labels.steps?.[placement.stepId] ??
          localization.t('exports:productionSheet.pdf.sizeUnavailable');
        const size = geometry?.steps.find((entry) => entry.id === placement.stepId);
        const measured = productionArtworkSize(size, artwork.get(placement.id)?.ratio, localization);
        const low = artwork.has(placement.id) && lowResolutionPixels(size, placement.pixels, localization);
        const facts = [
          { label: '', value: label, weight: 700 },
          { label: words.method, value: method, weight: 400 },
          { label: words.step, value: step, weight: 400 },
          ...(measured
            ? [{ label: words.artwork, value: measured, weight: 700 }]
            : size && !size.physicalMm
              ? [{ label: words.artwork, value: localization.t('exports:productionSheet.pdf.noSize'), weight: 700 }]
              : []),
          ...(low
            ? [
                { label: '', value: localization.t('orders:purchaseArtwork.placement.lowResolution'), weight: 700 },
                { label: '', value: low, weight: 400 },
              ]
            : []),
          ...(!artwork.has(placement.id) && !nothingToMake(group.variants)
            ? [{ label: '', value: localization.t('exports:productionSheet.pdf.artworkNeeded'), weight: 700 }]
            : []),
        ].map(({ label, value, weight }) => ({ label, weight, lines: wrapped(label + value, TEXT, weight, width) }));
        // The name stands on the tag's line, the first explanation at the top of the artwork.
        const cap = capHeight(TEXT, 400);
        let base = Math.round((34 + cap) / 2);
        return facts.flatMap(({ label, weight, lines }, position) =>
          lines.map((part, index) => {
            if (position === 1 && !index) base = Math.max(thumbTop + cap, base + LINE);
            else if (position || index) base += LINE;
            return { label: index ? '' : label, part, weight, base };
          }),
        );
      };
      const printHeight = (print: Print, width: number) =>
        Math.max(thumbTop + thumbHeight, factsFor(print, width - factsX).at(-1)?.base ?? 0);
      /** The tag with the name on its line, then the artwork with its explanation. */
      const drawPrint = (print: Print, x: number, top: number, width: number) => {
        const current = artwork.get(print.placement.id);
        const box = top + thumbTop;
        badge(`P${print.index + 1}`, x, top, print.index);
        context.fillStyle = '#a8a8a8';
        context.fillRect(x, box, thumbWidth, thumbHeight);
        if (current) {
          const scale = Math.min((thumbWidth - 16) / current.ratio, thumbHeight - 16);
          const size = { width: scale * current.ratio, height: scale };
          context.drawImage(
            current.image,
            x + (thumbWidth - size.width) / 2,
            box + (thumbHeight - size.height) / 2,
            size.width,
            size.height,
          );
        } else {
          const missing = wrapped(
            localization.t('exports:productionSheet.pdf.missingArtwork'),
            TEXT,
            400,
            thumbWidth - 16,
          );
          const height = capHeight(TEXT, 400) + (missing.length - 1) * LINE;
          for (const [position, value] of missing.entries())
            text([value], x + (thumbWidth - widthOf(value)) / 2, box + (thumbHeight - height) / 2 + position * LINE);
        }
        for (const { label, part, weight, base } of factsFor(print, width - factsX)) {
          draw(label, x + factsX, top + base);
          draw(part.slice(label.length), x + factsX + (label ? widthOf(label) : 0), top + base, TEXT, weight);
        }
        return top + printHeight(print, width);
      };
      if (geometry && previews.length) {
        const printWidth = right - printX;
        type Section = (typeof previews)[number] & {
          placements: Print[];
          more: boolean;
          width: number;
          height: number;
          /** The variants this photo is for; empty when it is for all of them. */
          names: string[];
          /** How many lines of names fit above the photo on a page of their own. */
          namesRoom: number;
        };
        const stack = (prints: Print[]) =>
          prints.reduce((sum, print, index) => sum + (index ? BLOCK : 0) + printHeight(print, printWidth), 0);
        const namesOf = (variants: (typeof previews)[number]['variants']) => {
          const shown = new Set(variants.map(({ variantId }) => variantId));
          const list = [...optionGroups].flatMap(([option, boxes]) => {
            const own = boxes.filter(({ variant: { variantId } }) => shown.has(variantId));
            // Shopify joins one variant's options with " / ", so variants need another separator.
            return option && own.length === boxes.length
              ? [option]
              : own.map(({ label }) => (option ? `${option} / ${label}` : label));
          });
          return wrapped(list.join(' · '));
        };
        const continued = (section: string) =>
          localization.t('exports:productionSheet.pdf.continuedSection', { section });
        const sections = previews.flatMap((preview): Section[] => {
          // The whole photo, as large as its area allows.
          const ratio = preview.background.height / preview.background.width;
          const height = Math.round(Math.min(photoHeight, photoWidth * ratio));
          const names = preview.variants.length === group.variants.length ? [] : namesOf(preview.variants);
          const prints = [...group.placements.entries()]
            .filter(([, placement]) => preview.view.placements.some((area) => area.id === placement.id))
            .map(([index, placement]) => ({ placement, index }));
          // What fits below the title of a side on a page of its own.
          const title = wrapped(continued(preview.viewName), TEXT, 700).length;
          const room = pageHeight - bottom - freshTop - INSIDE - ROW - BLOCK - title * LINE - INSIDE;
          const tallest = Math.max(height, ...prints.map((print) => printHeight(print, printWidth)));
          const namesRoom = Math.max(0, Math.floor((room - tallest) / LINE));
          const fresh = room - Math.min(names.length, namesRoom) * LINE;
          const parts: Section[] = [];
          for (const print of prints) {
            const last = parts.at(-1);
            // Only a side with more prints than a page can hold is shown again, with the rest.
            if (last && stack([...last.placements, print]) <= fresh) last.placements.push(print);
            else
              parts.push({
                ...preview,
                placements: [print],
                more: !!last,
                width: Math.round(height / ratio),
                height,
                // A list longer than that is shown once.
                names: last && names.length > namesRoom ? [] : names,
                namesRoom,
              });
          }
          return parts;
        });
        for (const {
          view,
          viewName,
          variant,
          background,
          placements,
          more,
          width: imageWidth,
          height: imageHeight,
          names: allNames,
          namesRoom,
        } of sections) {
          let heading = wrapped(more ? continued(viewName) : viewName, TEXT, 700);
          let names = allNames;
          // More names than fit above the photo: they come first, over as many pages as they need.
          while (names.length > namesRoom) {
            const top = y + BLOCK + capHeight(TEXT, 700) + (heading.length - 1) * LINE;
            const lines = Math.floor((pageHeight - bottom - top) / LINE);
            if (lines > 0) {
              y = text(heading, margin, y + BLOCK, TEXT, 700);
              text(names.slice(0, lines), margin, y + LINE - capHeight(TEXT, 400));
              names = names.slice(lines);
              heading = wrapped(continued(viewName), TEXT, 700);
            }
            await nextPage();
          }
          const height =
            capHeight(TEXT, 700) +
            (heading.length + names.length - 1) * LINE +
            INSIDE +
            Math.max(imageHeight, stack(placements));
          if (y + BLOCK + height > pageHeight - bottom) await nextPage();
          y = text(heading, margin, y + BLOCK, TEXT, 700);
          if (names.length) y = text(names, margin, y + LINE - capHeight(TEXT, 400));
          const startY = y + INSIDE;
          const photoX = margin + Math.round((photoWidth - imageWidth) / 2);
          check();
          const viewport = { width: imageWidth, height: imageHeight, pixelRatio: 1 };
          const scene = projectScene(
            { version: 0, geometry, viewId: view.id, variantId: variant.variantId, artwork: { kind: 'none' } },
            viewport,
            group.imageUrls,
          );
          if (!scene.contentRect)
            throw new ProductionSheetError(
              'placementPreviewUnavailable',
              adminMessage('exports:productionSheet.errors.placementPreviewUnavailable'),
            );
          const rect = scene.contentRect;
          context.drawImage(background, photoX + rect.x, startY + rect.y, rect.width, rect.height);
          // Tint the configured area before drawing artwork, so the original proof stays visible.
          for (const { placement, index } of placements) {
            const area = scene.placements.find((area) => area.id === placement.id)?.bounds;
            if (!area) continue;
            context.save();
            context.fillStyle = placementColor(index);
            context.globalAlpha = 0.1;
            context.fillRect(photoX + area.x, startY + area.y, area.width, area.height);
            context.restore();
          }
          for (const { placement } of placements) {
            const current = artwork.get(placement.id);
            if (!current) continue;
            const decorated = projectScene(
              {
                version: 0,
                geometry,
                viewId: view.id,
                variantId: variant.variantId,
                selectedPlacementId: placement.id,
                selectedStepId: placement.stepId,
                ...(placement.position ? { artworkPosition: placement.position } : {}),
                artwork: { kind: 'raster', url: 'blob:worksheet', aspectRatio: current.ratio },
              },
              viewport,
              group.imageUrls,
            );
            if (decorated.artwork) {
              const rect = decorated.artwork.bounds;
              context.drawImage(current.image, photoX + rect.x, startY + rect.y, rect.width, rect.height);
            }
          }
          const proofBadges: { x: number; y: number }[] = [];
          for (const { placement, index } of placements) {
            const area = scene.placements.find((area) => area.id === placement.id)?.bounds;
            if (!area) continue;
            const left = photoX + area.x;
            const top = startY + area.y;
            context.save();
            context.lineWidth = 3;
            context.strokeStyle = '#fff';
            context.strokeRect(left, top, area.width, area.height);
            context.lineWidth = 2;
            context.strokeStyle = placementColor(index);
            context.setLineDash([2, 4]);
            context.strokeRect(left, top, area.width, area.height);
            context.restore();
            // Choose a free position beside the area's edge, without an arrow or a leader.
            const candidates = [
              { x: left, y: top - 36 },
              { x: left + area.width - 56, y: top - 36 },
              { x: left - 58, y: top },
              { x: left + area.width + 2, y: top },
              { x: left, y: top + area.height + 2 },
              { x: left + area.width - 56, y: top + area.height + 2 },
              ...[-60, 60, -120, 120].flatMap((offset) => [
                { x: left + offset, y: top - 36 },
                { x: left + offset, y: top + area.height + 2 },
              ]),
            ].map((candidate) => ({
              x: Math.max(margin, Math.min(margin + photoWidth - 56, candidate.x)),
              y: Math.max(startY, Math.min(startY + imageHeight - 34, candidate.y)),
            }));
            const clear = (candidate: { x: number; y: number }, box: PixelRect) =>
              candidate.x + 60 <= box.x ||
              box.x + box.width <= candidate.x ||
              candidate.y + 38 <= box.y ||
              box.y + box.height <= candidate.y;
            const free = candidates.filter((candidate) =>
              proofBadges.every((badge) => clear(candidate, { ...badge, width: 60, height: 38 })),
            );
            // Rather not over the artwork of another position.
            const position =
              free.find((candidate) =>
                scene.placements.every(
                  ({ id, bounds }) =>
                    id === placement.id ||
                    !placements.some((other) => other.placement.id === id) ||
                    clear(candidate, { ...bounds, x: photoX + bounds.x, y: startY + bounds.y }),
                ),
              ) ??
              free[0] ??
              candidates[0];
            if (position) proofBadges.push(position);
          }
          // Paint references last, keeping them legible where the configured areas overlap.
          for (const [placementIndex, { index }] of placements.entries()) {
            const position = proofBadges[placementIndex];
            if (position) badge(`P${index + 1}`, position.x, position.y, index);
          }
          let top = startY;
          for (const print of placements) top = drawPrint(print, printX, top, printWidth) + BLOCK;
          y = Math.max(startY + imageHeight, top - BLOCK);
          await tick();
        }
      } else {
        const unavailable = wrapped(localization.t('exports:productionSheet.pdf.garmentPlacementUnavailable'));
        const [first] = group.placements;
        const intro =
          capHeight(TEXT, 700) +
          INSIDE +
          capHeight(TEXT, 400) +
          (unavailable.length - 1) * LINE +
          (first ? INSIDE + printHeight({ placement: first, index: 0 }, contentWidth) : 0);
        if (y + BLOCK + intro > pageHeight - bottom) await nextPage();
        y = text([localization.t('exports:productionSheet.pdf.decorationInstructions')], margin, y + BLOCK, TEXT, 700);
        y = text(unavailable, margin, y + INSIDE);
        for (const [index, placement] of group.placements.entries()) {
          const height = printHeight({ placement, index }, contentWidth);
          const space = index ? BLOCK : INSIDE;
          if (y + space + height > pageHeight - bottom) await nextPage();
          y = drawPrint({ placement, index }, margin, y + space, contentWidth);
        }
      }
    }
    await finishPage();
    check();
    return {
      pages,
      expiresAt,
      hold,
      warnings,
      generatedAt,
      documentTitle: localization.t('exports:productionSheet.pdfTitle', { orderName: orderLabel }),
      dispose: () =>
        urls.forEach((url) => {
          URL.revokeObjectURL(url);
        }),
    };
  } catch (error) {
    urls.forEach((url) => {
      URL.revokeObjectURL(url);
    });
    throw error;
  } finally {
    images.forEach((bitmap) => {
      bitmap.close();
    });
  }
}

export async function productionSheetPdf(
  sheet: ProductionSheetResult,
  order: string,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  const { PDFDocument } = await import('pdf-lib');
  signal?.throwIfAborted();
  const pdf = await PDFDocument.create();
  pdf.setTitle(sheet.documentTitle ?? `${order} · Production sheet`);
  pdf.setCreationDate(new Date(sheet.generatedAt));
  const yieldToBrowser = async () => {
    signal?.throwIfAborted();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    signal?.throwIfAborted();
  };
  for (const page of sheet.pages) {
    await yieldToBrowser();
    const image = await pdf.embedPng(await page.png.arrayBuffer());
    signal?.throwIfAborted();
    pdf.addPage([595.28, 841.89]).drawImage(image, { x: 0, y: 0, width: 595.28, height: 841.89 });
    // Compress and release this PNG's decoded channels before loading the next page.
    await image.embed();
    signal?.throwIfAborted();
  }
  await yieldToBrowser();
  const bytes = await pdf.save();
  signal?.throwIfAborted();
  return new Uint8Array(bytes);
}
