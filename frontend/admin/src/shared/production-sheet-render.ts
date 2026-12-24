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
  ProductionSheetError,
  type ProductionWarning,
  productionArtworkAvailable,
  productionArtworkSize,
  productionOrderWarnings,
  productionSheetOrderMessage,
} from './production-sheet.js';
import { purchasedVariantLabel } from './purchase-presentation.ts';
import { nothingToMake, remainingQuantity, remainingTotal } from './purchase-remaining.ts';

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
  bottom = 84;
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
  const urls: string[] = [];
  const images = new Map<string, ImageBitmap>();
  let totalBytes = 0;
  let decodedPixels = 0;
  let encodedBytes = 0;
  // The sheet holds drawn pictures only, so it lasts until a design or logo is deleted, not until its link ends.
  const expiresAt = Math.min(
    ...purchase.groups.flatMap((group) => [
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
  for (const group of purchase.groups) {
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
  let y = 0;
  let productTitle = '';
  let quantity = 0n;
  let designPage = 0;
  let section = '';
  let continuationDetail = '';
  const ink = '#181818';
  const muted = '#5a5a5a';
  function draw(value: string, x: number, baseline: number, size = 24, weight = 400, color = '#202020') {
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    context.fillStyle = color;
    context.fillText(value, x, baseline);
  }
  function wrapped(value: string, size = 24, weight = 400, width = contentWidth): string[] {
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    const lines: string[] = [];
    let line = '';
    for (const word of value.replace(/[\r\n\t]+/g, ' ').split(/(?<=\s)/u)) {
      if (context.measureText(line + word).width <= width) {
        line += word;
        continue;
      }
      if (line) {
        lines.push(line.trimEnd());
        line = '';
      }
      for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(word)) {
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
    let first = lines[0] ?? '';
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    while (context.measureText(`${first}…`).width > width) first = first.slice(0, -1);
    return `${first}…`;
  }
  function rule(baseline: number, color = '#c8c8c8') {
    context.strokeStyle = color;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(margin, baseline);
    context.lineTo(pageWidth - margin, baseline);
    context.stroke();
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
    context.strokeRect(x, top, 56, 34);
    context.restore();
    draw(value, x + 8, top + 24, 20, 700, ink);
  }
  /** The largest size up to `size` at which a fact stays on one line. */
  function fitted(value: string, size: number, weight: number, width: number, smallest = 22): number {
    context.font = `${weight} ${size}px system-ui, sans-serif`;
    return Math.max(smallest, Math.min(size, Math.floor((size * width) / context.measureText(value).width)));
  }
  /** A bordered line above the facts; solid when nobody may start before it is settled. */
  function notice(value: string, solid = false) {
    const lines = wrapped(value, 24, 600, contentWidth - 40);
    const height = lines.length * 33 + 22;
    context.lineWidth = 2;
    context.strokeStyle = ink;
    context.fillStyle = solid ? ink : '#fff';
    context.fillRect(margin + 1, y, contentWidth - 2, height);
    context.strokeRect(margin + 1, y, contentWidth - 2, height);
    for (const [index, line] of lines.entries())
      draw(line, margin + 20, y + 36 + index * 33, 24, 600, solid ? '#fff' : ink);
    y += height + 14;
  }
  let designTop = 0;
  /** The page an earlier product ended on, kept open while the next one may still fit under it. */
  let open: { canvas: typeof canvas; context: typeof context; y: number } | null = null;
  function productHead() {
    const formatted = formatExactCount(quantity, localization.formatLocale);
    const unit =
      formatted.kind === 'plural'
        ? localization.t('exports:productionSheet.unit', { count: formatted.count })
        : localization.t('exports:productionSheet.unitExact');
    const size = Math.min(44, 600 / formatted.formatted.length);
    context.font = '500 20px system-ui, sans-serif';
    const unitWidth = context.measureText(unit).width;
    context.font = `750 ${size}px system-ui, sans-serif`;
    const countWidth = context.measureText(formatted.formatted).width;
    // The same number as in the names of the artwork files.
    const name = purchase.groups.length > 1 ? `${currentDesign}. ${productTitle}` : productTitle;
    const titleLines = wrapped(name, 30, 700, contentWidth - countWidth - unitWidth - 48);
    titleLines.forEach((line, index) => {
      draw(line, margin, y + 40 + index * 38, 30, 700);
    });
    draw(unit, pageWidth - margin - unitWidth, y + 40, 20, 500);
    draw(formatted.formatted, pageWidth - margin - unitWidth - 10 - countWidth, y + 40, size, 750);
    y += 24 + titleLines.length * 38;
  }
  function newPage(repeatSection = true) {
    designPage++;
    ({ canvas, context } = drawingSurface());
    context.fillStyle = '#fff';
    context.fillRect(0, 0, pageWidth, pageHeight);
    context.font = '500 22px system-ui, sans-serif';
    const dateWidth = context.measureText(orderDate).width;
    draw(orderDate, pageWidth - margin - dateWidth, 92, 22, 500);
    draw(compact(orderLabel, 42, 750, contentWidth - dateWidth - 40), margin, 94, 42, 750);
    y = 124;
    for (const warning of warnings) notice(localization.message(warning.message), warning.tone === 'caution');
    designTop = y;
    productHead();
    if (repeatSection && designPage > 1 && section) {
      draw(localization.t('exports:productionSheet.pdf.continuedSection', { section }), margin, y + 24, 23, 650);
      y += 46;
      if (continuationDetail) {
        draw(compact(continuationDetail, 20, 600, contentWidth), margin, y + 20, 20, 600, muted);
        y += 38;
      }
    }
  }
  async function emitOpen() {
    if (!open) return;
    const next = { canvas, context, y };
    ({ canvas, context, y } = open);
    open = null;
    await emit();
    ({ canvas, context, y } = next);
  }
  async function finish(more = true) {
    await emitOpen();
    await emit(more);
  }
  async function emit(more = true) {
    check();
    if (pages.length >= maxPages)
      throw new ProductionSheetError(
        'pageBudgetExceeded',
        adminMessage('exports:productionSheet.errors.pageBudgetExceeded'),
      );
    if (more || pages.length) {
      const pageNumber = new Intl.NumberFormat(localization.formatLocale).format(pages.length + 1);
      context.font = '500 22px system-ui, sans-serif';
      draw(pageNumber, pageWidth - margin - context.measureText(pageNumber).width, pageHeight - 48, 22, 500);
    }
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
  async function room(height: number, repeatSection = true): Promise<boolean> {
    if (y + height <= pageHeight - bottom) return false;
    await finish();
    newPage(repeatSection);
    return true;
  }
  async function paragraph(value: string, size = 24, weight = 400, width = contentWidth, x = margin) {
    for (const line of wrapped(value, size, weight, width)) {
      await room(size * 1.4);
      draw(line, x, y + size, size, weight);
      y += size * 1.4;
    }
  }
  async function heading(value: string, following = 80) {
    section = value;
    await room(50 + following, false);
    draw(value, margin, y + 32, 25, 650);
    y += 54;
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
      for (const variant of group.variants) {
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
    for (const group of purchase.groups) {
      currentDesign++;
      await loadGarments(group);
    }
    currentDesign = 0;
    for (const group of purchase.groups) {
      check();
      currentDesign++;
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
      if (currentDesign > 1) open = { canvas, context, y };
      designPage = 0;
      section = '';
      continuationDetail = '';
      newPage();
      const firstRow = y;
      // Retain arbitrarily long merchant text in the body; compact repeated page headers remain readable.
      if (compact(orderLabel, 42, 750, contentWidth - 300) !== orderLabel) await paragraph(orderLabel, 22);
      if (nothingToMake(group.variants)) {
        await paragraph(localization.t('orders:items.nothingToMake'), 28, 750);
        y += 12;
      }
      // Empty for a product without variants (Default Title): its row is named after the product.
      const variantName = (variantId: string) =>
        purchasedVariantLabel(
          purchase.lines.find((line) => line.productId === group.productId && line.variantId === variantId),
          localization.t('exports:productionSheet.pdf.variantUnavailable'),
        ) ?? '';
      if (y > firstRow) y += 8;
      // The variants by their first option, as Shopify groups them: "Black" names a photo for every black one.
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
      // One row per variant. A long list runs on in a second column, so it takes half the paper.
      const [only] = group.variants;
      const listed =
        group.variants.length > 1 || (only && (variantName(only.variantId) || only.refundedQuantity))
          ? group.variants
          : [];
      const number = new Intl.NumberFormat(localization.formatLocale);
      const columnGap = 48;
      const half = (contentWidth - columnGap) / 2;
      const columnCount = listed.length > 8 ? 2 : 1;
      const columnWidth = columnCount === 2 ? half : contentWidth;
      const entries = listed.map((variant) => {
        const count = number.format(remainingQuantity(variant));
        context.font = '700 25px system-ui, sans-serif';
        const countWidth = context.measureText(count).width;
        const refunded = variant.refundedQuantity
          ? localization.t('orders:items.refundedCount', { formattedCount: number.format(variant.refundedQuantity) })
          : '';
        const lines = wrapped(
          variantName(variant.variantId) || productTitle,
          22,
          400,
          columnWidth - Math.max(100, countWidth + 40),
        );
        const notes = refunded ? wrapped(refunded, 18, 650, columnWidth - Math.max(100, countWidth + 40)) : [];
        return { count, countWidth, lines, notes, height: lines.length * 28 + notes.length * 25 + 12 };
      });
      let next = 0;
      while (next < entries.length) {
        await room(8 + entries.slice(next, next + 3).reduce((sum, entry) => sum + entry.height, 0), false);
        const available = pageHeight - bottom - y - 4;
        const rest = entries.slice(next);
        const columns: (typeof entries)[] = [];
        // Two columns share what is left by height. No column is ever longer than the room on this page.
        const total = rest.reduce((sum, entry) => sum + entry.height, 0);
        let start = 0;
        for (const goal of columnCount === 1 ? [available] : [Math.min(available, total / 2), available]) {
          let used = 0;
          let end = start;
          for (const entry of rest.slice(start)) {
            // At least one row, so an endless name can never stop the list.
            if (used >= goal || (end > 0 && used + entry.height > available)) break;
            used += entry.height;
            end++;
          }
          columns.push(rest.slice(start, end));
          start = end;
        }
        const top = y;
        let lowest = y;
        columns.forEach((column, index) => {
          if (!column.length) return;
          const x = margin + index * (half + columnGap);
          context.fillStyle = '#8a8a8a';
          context.fillRect(x, top, columnWidth, 1.5);
          let rowY = top + 2;
          for (const entry of column) {
            entry.lines.forEach((line, lineIndex) => {
              draw(line, x, rowY + 27 + lineIndex * 28, 22);
            });
            entry.notes.forEach((line, lineIndex) => {
              draw(line, x, rowY + 25 + entry.lines.length * 28 + lineIndex * 25, 18, 650);
            });
            draw(entry.count, x + columnWidth - entry.countWidth, rowY + 28, 25, 700);
            rowY += entry.height;
            context.fillStyle = '#d9dfe3';
            context.fillRect(x, rowY - 1, columnWidth, 1.5);
          }
          lowest = Math.max(lowest, rowY);
          next += column.length;
        });
        y = lowest + 14;
      }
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
      const detailsFor = (placement: (typeof group.placements)[number], index: number, width: number) => {
        const label =
          group.presentation?.labels.placements?.[placement.id] ??
          localization.t('exports:productionSheet.pdf.placementFallback', {
            formattedNumber: new Intl.NumberFormat(localization.formatLocale).format(index + 1),
          });
        const method =
          group.presentation?.labels.methods?.[placement.methodId] ??
          localization.t('exports:productionSheet.pdf.methodUnavailable');
        const step =
          group.presentation?.labels.steps?.[placement.stepId] ??
          localization.t('exports:productionSheet.pdf.sizeUnavailable');
        const size = geometry?.steps.find((entry) => entry.id === placement.stepId);
        const measured = productionArtworkSize(size, artwork.get(placement.id)?.ratio, localization);
        // The size to print is the largest fact. Only a measured photo gives one; otherwise the size name leads.
        return [
          { value: label, size: 26, weight: 650 },
          measured
            ? { value: measured, size: fitted(measured, 38, 750, width), weight: 750 }
            : { value: step, size: 32, weight: 750 },
          { value: method, size: 22, weight: 500 },
          ...(size && !size.physicalMm
            ? [{ value: localization.t('exports:productionSheet.pdf.noSize'), size: 21, weight: 500 }]
            : []),
          ...(!artwork.has(placement.id) && !nothingToMake(group.variants)
            ? [{ value: localization.t('exports:productionSheet.pdf.artworkNeeded'), size: 22, weight: 700 }]
            : []),
        ];
      };
      const thumbnailWidth = 210;
      const thumbnailHeight = 150;
      const thumbnailColumn = thumbnailWidth + 24;
      const instructionRowHeight = (
        placement: (typeof group.placements)[number],
        index: number,
        detailWidth: number,
      ) => {
        const detailHeight = detailsFor(placement, index, detailWidth).reduce(
          (height, detail) =>
            height + wrapped(detail.value, detail.size, detail.weight, detailWidth).length * detail.size * 1.4,
          0,
        );
        return Math.max(thumbnailHeight, 44 + detailHeight) + 28;
      };
      // Keep each proof and its production facts together, using the same P reference on both.
      const instruction = async (
        placement: (typeof group.placements)[number],
        index: number,
        x: number,
        width: number,
      ) => {
        const current = artwork.get(placement.id);
        const textWidth = width - thumbnailColumn;
        const details = detailsFor(placement, index, textWidth);
        continuationDetail = `P${index + 1} / ${
          details[0]?.value ??
          localization.t('exports:productionSheet.pdf.placementFallback', {
            formattedNumber: new Intl.NumberFormat(localization.formatLocale).format(index + 1),
          })
        }`;
        const height = instructionRowHeight(placement, index, textWidth);
        await room(height);
        const startY = y;
        context.fillStyle = '#a8a8a8';
        context.fillRect(x, startY, thumbnailWidth, thumbnailHeight);
        if (current) {
          const imageWidth = Math.min(190, 134 * current.ratio);
          const imageHeight = imageWidth / current.ratio;
          context.drawImage(
            current.image,
            x + (thumbnailWidth - imageWidth) / 2,
            startY + (thumbnailHeight - imageHeight) / 2,
            imageWidth,
            imageHeight,
          );
        } else {
          const missing = wrapped(
            localization.t('exports:productionSheet.pdf.missingArtwork'),
            20,
            600,
            thumbnailWidth - 40,
          );
          missing.forEach((line, lineIndex) => {
            draw(line, x + 20, startY + thumbnailHeight / 2 + 7 + (lineIndex - (missing.length - 1) / 2) * 28, 20, 600);
          });
        }
        badge(`P${index + 1}`, x + thumbnailColumn, startY, index);
        y += 44;
        for (const detail of details)
          await paragraph(detail.value, detail.size, detail.weight, textWidth, x + thumbnailColumn);
        y = Math.max(y + 28, startY + height);
        continuationDetail = '';
      };
      if (geometry && previews.length) {
        const nameColumn = 124;
        const photoX = margin + nameColumn;
        const proofWidth = 454 - nameColumn;
        const detailX = photoX + proofWidth + 44;
        const detailWidth = pageWidth - margin - detailX;
        const sectionHeight = 1040;
        const rowHeight = ({ placement, index }: Section['placements'][number]) =>
          instructionRowHeight(placement, index, detailWidth - thumbnailColumn);
        // A view with more positions than one page holds is shown again with the rest, so photo and facts stay together.
        type Section = (typeof previews)[number] & {
          placements: { placement: (typeof group.placements)[number]; index: number }[];
          more: boolean;
        };
        const sections = previews.flatMap((preview): Section[] => {
          const { view } = preview;
          const parts: Section[] = [];
          let height = Number.POSITIVE_INFINITY;
          for (const [index, placement] of group.placements.entries()) {
            if (!view.placements.some((area) => area.id === placement.id)) continue;
            const next = rowHeight({ placement, index });
            if (height + next > sectionHeight) {
              parts.push({ ...preview, placements: [], more: parts.length > 0 });
              height = 0;
            }
            parts.at(-1)?.placements.push({ placement, index });
            height += next;
          }
          return parts;
        });
        const share = Math.floor((pageHeight - bottom - y) / sections.length) - 24;
        for (const { view, viewName, variant, variants, background, placements, more } of sections) {
          const detailHeight = placements.reduce((sum, entry) => sum + rowHeight(entry), 0);
          const imageHeight = purchase.groups.length > 1 ? 230 : Math.max(280, Math.min(420, share));
          // The view's name stands beside its photo. A long word gets smaller, never broken.
          const viewLabel = more
            ? localization.t('exports:productionSheet.pdf.continuedSection', { section: viewName })
            : viewName;
          const viewSize = Math.min(...viewLabel.split(' ').map((word) => fitted(word, 24, 650, nameColumn - 12, 15)));
          const nameLines = wrapped(viewLabel, viewSize, 650, nameColumn - 10);
          const rowsHeight = Math.max(imageHeight, detailHeight, nameLines.length * 30);
          section = viewName;
          continuationDetail = '';
          await room(rowsHeight, false);
          if (variants.length !== group.variants.length) {
            const shown = new Set(variants.map(({ variantId }) => variantId));
            const names = [...optionGroups].flatMap(([option, boxes]) => {
              const own = boxes.filter(({ variant: { variantId } }) => shown.has(variantId));
              // Shopify joins one variant's options with " / ", so variants need another separator.
              return option && own.length === boxes.length
                ? [option]
                : own.map(({ label }) => (option ? `${option} / ${label}` : label));
            });
            await paragraph(names.join(' · '), 20, 400);
            y += 8;
            await room(rowsHeight);
          }
          nameLines.forEach((line, index) => {
            draw(line, margin, y + 26 + index * 30, viewSize, 650);
          });
          const startY = y;
          check();
          const viewport = { width: proofWidth, height: imageHeight, pixelRatio: 1 };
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
              x: Math.max(photoX, Math.min(photoX + proofWidth - 56, candidate.x)),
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
          for (const { placement, index } of placements) await instruction(placement, index, detailX, detailWidth);
          y = Math.max(y, startY + imageHeight, startY + nameLines.length * 30) + 12;
          await tick();
        }
      } else {
        await heading(localization.t('exports:productionSheet.pdf.decorationInstructions'), 80);
        await paragraph(localization.t('exports:productionSheet.pdf.garmentPlacementUnavailable'), 22);
        y += 20;
        for (const [index, placement] of group.placements.entries())
          await instruction(placement, index, margin, contentWidth);
      }
      const previous = open as { canvas: typeof canvas; context: typeof context; y: number } | null;
      const height = y - designTop;
      // Whole pixels, so that moving it doesn't blur the text.
      const top = Math.ceil(previous?.y ?? 0);
      if (previous && top + 26 + height <= pageHeight - bottom + 12) {
        // It fits under the product before it: move it there.
        previous.context.drawImage(canvas, 0, designTop, pageWidth, height, 0, top + 26, pageWidth, height);
        ({ canvas, context } = previous);
        open = null;
        rule(top + 8, ink);
        y = top + 26 + height;
      } else await emitOpen();
    }
    await finish(false);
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
