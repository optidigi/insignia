import {
  currencyExponent,
  getVariantPhotoGroups,
  type MerchantDraft,
  MerchantDraftSchema,
  parsePriceMinor,
  readSelectedStepIdentity,
  resolveVariantPhotoView,
  type SelectedProductSetup,
  SelectedProductSetupSchema,
  selectedPriceIdentity,
  selectedStepIdentity,
} from '@insignia/contracts';
import {
  GEOMETRY_VERSION,
  type GeometryV1,
  MAX_VARIANTS,
  printAreaMm,
  validateGeometryBridge,
} from '@insignia/visualizer/geometry';
import type { CatalogProduct } from '../shared/admin-view.js';
import type { ConfigRejectionCode, PublicationProblem, PublicationProblemCode } from '../shared/config-rejection.ts';

export class SelectedSetupAuthorityError extends Error {}
/** The session can still read but can no longer edit; thrown before any effect of the command. */
export class SelectedEditPermissionError extends SelectedSetupAuthorityError {}
/** A selected setup that breaks one identifiable authoring rule; the message carries no merchant content. */
export class SelectedSetupValidationError extends Error {
  readonly code: ConfigRejectionCode;
  constructor(code: ConfigRejectionCode, message: string) {
    super(message);
    this.code = code;
  }
}
const invalid = (code: ConfigRejectionCode, message: string) => new SelectedSetupValidationError(code, message);
type SelectedPlacement = SelectedProductSetup['product']['views'][number]['placements'][number];
type SelectedSize = SelectedPlacement['sizes'][number];

/**
 * The single owner of "placement is complete": it has at least one method and one size. An incomplete
 * placement is unfinished authoring work. Drafts keep it (its values are still validated), the
 * commerce projection leaves it out, and publication readiness reports it (#438).
 */
function placementIsComplete(placement: Pick<SelectedPlacement, 'methodIds' | 'sizes'>): boolean {
  return placement.methodIds.length > 0 && placement.sizes.length > 0;
}

const validId = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const positive = (value: string) =>
  /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value) && Number.isFinite(Number(value)) && Number(value) > 0;

/** The storefront refuses a longer answer about one product (`request` in apps/storefront/src/buyer.ts). */
const DESIGNER_ANSWER_MAX = 1_048_576;
/** A signed address of a stored photo; the answer names it twice. */
const PHOTO_ADDRESS_LENGTH = 600;
/** What the answer holds beside the product: names, translated texts and identities. */
const DESIGNER_ANSWER_REST = 65_536;
/** The answer's exact length is unknown on save, so a setup within the limit from before #1302 is never refused for it:
 * it may already work for shoppers. */
const UNCHECKED_ENTRIES = 100;
/** How long the storefront's answer about this product gets at most, estimated before it is saved. */
function designerAnswerLength(
  { images, ...product }: SelectedProductSetup['product'],
  geometry: GeometryV1,
  pricingRules: MerchantDraft['pricingRules'],
): number {
  const shown = new Set(
    geometry.views
      .flatMap((view) => [view.image, ...view.variantImages.map(({ image }) => image)])
      .map((image) => image?.revisionId),
  );
  const photos = images.filter(({ id }) => shown.has(id)).map(({ url: _url, ...photo }) => photo);
  return (
    // The Designer gets the variants twice: in the setup and as Shopify sells them now.
    JSON.stringify([product, geometry, pricingRules, photos, product.variantPhotos?.variants ?? []]).length +
    photos.length * 2 * PHOTO_ADDRESS_LENGTH +
    DESIGNER_ANSWER_REST
  );
}

/**
 * Refuses a setup the Designer couldn't read whole. Only for the product's own save and publish: a method that several
 * products use must stay possible to change, also when that makes one of them too large.
 */
export function requireDesignerCanRead({ selectedSetup, geometry, pricingRules }: MerchantDraft): void {
  if (!selectedSetup) return;
  const { views } = geometry as GeometryV1;
  const mostEntries = Math.max(
    ...views.flatMap((view) => [
      view.variantImages.length,
      ...view.placements.map((placement) => placement.variantOverrides?.length ?? 0),
    ]),
  );
  if (
    mostEntries > UNCHECKED_ENTRIES &&
    designerAnswerLength(selectedSetup.product, geometry as GeometryV1, pricingRules) > DESIGNER_ANSWER_MAX
  )
    throw invalid('SETUP_CAPACITY_EXCEEDED', 'This configuration is too large for the Designer to read.');
}

/** Authoring keeps the selected editor's values; commerce uses only this validated, exact projection. */
export function selectedProductDraft(setupInput: SelectedProductSetup, previous: MerchantDraft): MerchantDraft {
  const setup = SelectedProductSetupSchema.parse(setupInput);
  const product = setup.product;
  const steps = product.views.reduce(
    (sum, view) => sum + view.placements.reduce((count, placement) => count + placement.sizes.length, 0),
    0,
  );
  if (product.views.length > 16 || steps > 64)
    throw invalid(
      'SETUP_CAPACITY_EXCEEDED',
      'This configuration exceeds the qualified geometry capacity (16 views and 64 sizes).',
    );
  if (new Set(product.images.map((image) => image.id)).size !== product.images.length)
    throw invalid('SETUP_MEDIA_NOT_OWNED', 'Repeated product preview media identity');
  const currency = previous.shopCurrency;
  if (currencyExponent(currency) === undefined) throw invalid('SETUP_CURRENCY_UNSUPPORTED', 'Unknown shop currency');
  const usedMethodIds = new Set(
    product.views.flatMap((view) =>
      view.placements.filter(placementIsComplete).flatMap((placement) => placement.methodIds),
    ),
  );
  const sizeFractions = (size: SelectedSize) => {
    if (!positive(size.widthPercent) || Number(size.widthPercent) > 100)
      throw invalid('SETUP_SIZE_INVALID', 'Invalid decoration size');
    const heightFraction = Number(size.heightPercent ?? size.widthPercent) / 100;
    if (!positive(size.heightPercent ?? size.widthPercent) || heightFraction > 1)
      throw invalid('SETUP_SIZE_INVALID', 'Invalid decoration height');
    return { fraction: Number(size.widthPercent) / 100, heightFraction };
  };
  const selectedMethod = (methodId: string) => {
    const method = product.methods.find((item) => item.id === methodId);
    if (!method) throw invalid('SETUP_METHOD_UNKNOWN', 'Unknown selected method');
    return method;
  };
  const exactDecimal = (amount: string) => {
    if (amount === '') return '';
    if (parsePriceMinor(amount, currency) === null)
      throw invalid('PRICE_AMOUNT_INVALID', 'Review amount precision; amounts are never rounded.');
    return amount.trim().replace(',', '.');
  };
  /** The exact configured amount for a method and size; '' is unavailable and never becomes free. */
  const priceDecimal = (methodId: string, size: SelectedSize) => {
    const method = selectedMethod(methodId);
    return exactDecimal(method.pricing === 'fixed' ? method.amount : (size.prices[methodId] ?? ''));
  };
  const placements: MerchantDraft['placements'] = [];
  const pricingRules: MerchantDraft['pricingRules'] = [];
  const labels: NonNullable<MerchantDraft['labels']> = {
    methods: {},
    placements: {},
    steps: {},
    views: {},
    ...previous.labels,
  };
  labels.methods = {};
  labels.placements = {};
  labels.steps = {};
  labels.views = {};
  if (product.productionChoices) {
    delete labels.options;
    delete labels.values;
    if (product.productionChoices.labels.options)
      labels.options = structuredClone(product.productionChoices.labels.options);
    if (product.productionChoices.labels.values)
      labels.values = structuredClone(product.productionChoices.labels.values);
  }
  const priceLabels: Record<string, string> = {};
  labels.prices = priceLabels;
  const geometry: GeometryV1 = { version: GEOMETRY_VERSION, views: [], steps: [] };
  const identifiers = new Set<string>();
  const claim = (id: string) => {
    if (!validId(id) || identifiers.has(id))
      throw invalid('SETUP_IDENTITY_INVALID', 'Invalid or repeated selected product identity');
    identifiers.add(id);
  };
  for (const method of product.methods.filter((method) => usedMethodIds.has(method.id))) {
    if (!validId(method.id)) throw invalid('SETUP_IDENTITY_INVALID', 'Invalid method identity');
    if (method.name.trim()) labels.methods![method.id] = method.name.trim();
  }
  for (const view of product.views) {
    claim(view.id);
    if (view.name.trim()) labels.views![view.id] = view.name.trim();
    const source = product.images.find((image) => image.url === view.imageUrl);
    if (view.imageUrl && !source) throw invalid('SETUP_MEDIA_NOT_OWNED', 'Choose product-owned preview media');
    const mapped: GeometryV1['views'][number] = {
      id: view.id,
      ...(source ? { image: { revisionId: source.id, width: source.width, height: source.height } } : {}),
      variantImages: [],
      placements: [],
    };
    for (const placement of view.placements) {
      claim(placement.id);
      if (!placementIsComplete(placement)) {
        // Only completeness is deferred to publication; stored values still satisfy every rule.
        for (const methodId of placement.methodIds) {
          const method = selectedMethod(methodId);
          if (method.pricing === 'fixed') exactDecimal(method.amount);
        }
        for (const size of placement.sizes) {
          claim(selectedStepIdentity(placement.id, size.id));
          sizeFractions(size);
          for (const methodId of placement.methodIds) priceDecimal(methodId, size);
        }
        continue;
      }
      if (placement.name.trim()) labels.placements![placement.id] = placement.name.trim();
      const steps: string[] = [];
      for (const size of placement.sizes) {
        const id = selectedStepIdentity(placement.id, size.id);
        claim(id);
        const { fraction, heightFraction } = sizeFractions(size);
        steps.push(id);
        if (size.name.trim()) labels.steps![id] = size.name.trim();
        // Measuring is optional. Only a current measurement of the image shown gives real sizes: nothing is kept from an
        // earlier draft, so a cleared or outdated measurement leaves none behind.
        const physicalMm = printAreaMm(
          view,
          placement.rect,
          Number(size.widthPercent),
          Number(size.heightPercent ?? size.widthPercent),
        );
        geometry.steps.push({
          id,
          widthFraction: fraction,
          heightFraction,
          ...(physicalMm ? { physicalMm } : {}),
        });
        for (const methodId of placement.methodIds) {
          const decimal = priceDecimal(methodId, size);
          if (decimal === '') continue; // Missing is unavailable; it never becomes free.
          const priceId = selectedPriceIdentity(id, methodId);
          const priorRules = previous.pricingRules.filter(
            (rule) =>
              rule.scope.kind === 'step' && rule.scope.placementId === placement.id && rule.scope.methodId === methodId,
          );
          const priorStep = readSelectedStepIdentity(
            placement.id,
            size.id,
            priorRules.flatMap((rule) => (rule.scope.kind === 'step' ? [rule.scope.stepId] : [])),
          );
          const prior = priorRules.find((rule) => rule.scope.kind === 'step' && rule.scope.stepId === priorStep);
          const priorLabel = prior ? previous.labels?.prices?.[prior.id] : undefined;
          if (priorLabel !== undefined) priceLabels[priceId] = priorLabel;
          pricingRules.push({
            id: priceId,
            scope: { kind: 'step', placementId: placement.id, stepId: id, methodId },
            role: 'unit',
            rate: { kind: 'fixed', amount: { shopDecimal: decimal, presentmentOverrides: [] } },
          });
        }
      }
      placements.push({
        id: placement.id,
        allowedMethodIds: placement.methodIds,
        allowedStepIds: steps,
        logoLaterAllowed: placement.logoLaterAllowed,
      });
      mapped.placements.push({ id: placement.id, rect: placement.rect });
    }
    for (const group of getVariantPhotoGroups(product)) {
      const resolved = resolveVariantPhotoView(product, view.id, group.key);
      if (resolved.status !== 'ready') continue; // Incomplete authoring drafts may be saved; publication requires full coverage.
      const assignment = product.variantPhotos!.assignments.find(
        (item) => item.groupKey === group.key && item.viewId === view.id,
      );
      const image = assignment?.imageId ? product.images.find((item) => item.id === assignment.imageId) : source;
      if (!image) throw invalid('SETUP_MEDIA_NOT_OWNED', 'Choose product-owned preview media');
      for (const id of group.variantIds) {
        const number = /^gid:\/\/shopify\/ProductVariant\/([1-9][0-9]{0,19})$/.exec(id)?.[1];
        if (!number) throw invalid('SETUP_IDENTITY_INVALID', 'Invalid Shopify variant identity');
        const variantId = `variant_${number}`;
        if (image.id !== source?.id)
          mapped.variantImages.push({
            variantId,
            image: { revisionId: image.id, width: image.width, height: image.height },
          });
        for (const area of resolved.view.placements) {
          const shared = mapped.placements.find((item) => item.id === area.id);
          if (!shared) continue; // Unfinished placements have no projected area to override.
          if (
            ['centerX', 'centerY', 'width', 'height'].some(
              (key) => shared.rect[key as keyof typeof shared.rect] !== area.rect[key as keyof typeof area.rect],
            )
          ) {
            shared.variantOverrides ??= [];
            shared.variantOverrides.push({ variantId, rect: area.rect });
          }
        }
      }
    }
    if (
      mapped.variantImages.length > MAX_VARIANTS ||
      mapped.placements.some((item) => (item.variantOverrides?.length ?? 0) > MAX_VARIANTS)
    )
      throw invalid(
        'SETUP_CAPACITY_EXCEEDED',
        `This configuration exceeds the qualified appearance capacity (${MAX_VARIANTS} image overrides per view and ${MAX_VARIANTS} alignment overrides per placement).`,
      );
    geometry.views.push(mapped);
  }
  // A newly empty setup is a valid draft, but cannot pass selected publication readiness.
  if (geometry.views.length === 0) geometry.views.push({ id: 'unconfigured', variantImages: [], placements: [] });
  const draft = MerchantDraftSchema.parse({
    ...previous,
    mode: 'required',
    productionOptions: product.productionChoices?.definitions ?? previous.productionOptions,
    methods: product.methods.filter((method) => usedMethodIds.has(method.id)).map(({ id }) => ({ id })),
    placements,
    pricingRules,
    labels,
    geometry,
    selectedSetup: setup,
  });
  validateGeometryBridge(geometry, { version: 'm2-published-config-v1', placements: draft.placements });
  return draft;
}

/** Catalogue is freshly read through the current authenticated merchant actor, never supplied by the browser. */
export function selectedPublicationProblems(draft: MerchantDraft, catalog?: CatalogProduct): PublicationProblem[] {
  const setup = draft.selectedSetup;
  if (!setup) return [];
  const problems: PublicationProblem[] = [];
  const add = (code: PublicationProblemCode, message: string, names?: { groupName: string; viewName: string }) => {
    if (!problems.some((problem) => problem.message === message)) problems.push({ code, message, ...names });
  };
  const product = setup.product;
  if (catalog) for (const [code, message] of selectedCatalogueProblems(product, catalog)) add(code, message);
  if (draft.mode !== 'required') add('required-mode', 'Required customization must be enabled.');
  const placementCount = product.views.reduce((count, view) => count + view.placements.length, 0);
  const stepCount = product.views.reduce(
    (count, view) => count + view.placements.reduce((sum, placement) => sum + placement.sizes.length, 0),
    0,
  );
  if (
    placementCount > 32 ||
    draft.methods.length > 32 ||
    stepCount > 64 ||
    (product.variantPhotos?.variants.length ?? 0) > 250
  )
    add(
      'capacity-exceeded',
      'This configuration exceeds the qualified customization capacity (32 placements, 32 methods, 64 sizes, 250 variants).',
    );
  if (!product.views.length) add('view-required', 'Add a product view.');
  if (!product.views.some((view) => view.placements.length > 0)) add('placement-required', 'Add an artwork placement.');
  const photoGroups = getVariantPhotoGroups(product);
  for (const group of photoGroups)
    for (const view of product.views) {
      const resolved = resolveVariantPhotoView(product, view.id, group.key, photoGroups);
      const names = { groupName: group.label, viewName: view.name };
      if (resolved.status !== 'ready')
        add('variant-image-required', `Add an image for ${group.label} · ${view.name}.`, names);
      else if (resolved.needsAlignmentReview)
        add('variant-alignment-review', `Review artwork alignment for ${group.label} · ${view.name}.`, names);
    }
  const configuredMethods = new Set(
    product.views.flatMap((view) => view.placements.flatMap((placement) => placement.methodIds)),
  );
  // A stored legacy `unassigned` review is resolved: every library Method is available on every product.
  for (const [localId, binding] of Object.entries(setup.methodBindings))
    if (configuredMethods.has(localId) && binding.review?.reason === 'deleted' && binding.review.decision === 'pending')
      add('method-review-required', 'Review the deleted method before publication.');
  for (const view of product.views) {
    if (!view.imageUrl || !product.images.some((image) => image.url === view.imageUrl))
      add('image-required', 'Choose a product preview image for every view.');
    const source = product.images.find((image) => image.url === view.imageUrl);
    if (source && (view.imageWidth !== source.width || view.imageHeight !== source.height))
      add('image-dimensions-changed', 'Product preview image dimensions changed. Review alignment.');
    if (view.needsAlignmentReview) add('alignment-review', 'Review artwork alignment.');
    for (const placement of view.placements) {
      if (!placementIsComplete(placement)) add('placement-incomplete', 'Configure methods and decoration sizes.');
      for (const methodId of placement.methodIds) {
        const method = product.methods.find((entry) => entry.id === methodId);
        if (
          !method ||
          !placement.sizes.some(
            (size) => (method.pricing === 'fixed' ? method.amount : (size.prices[methodId] ?? '')) !== '',
          )
        )
          add('price-required', 'Set an available price for every configured method.');
      }
      if (placement.customPlacementAllowed && !placement.movementRect)
        add('movement-area-required', 'Set the permitted artwork movement area.');
    }
  }
  return problems;
}

function selectedCatalogueProblems(
  product: SelectedProductSetup['product'],
  catalog: CatalogProduct,
): [PublicationProblemCode, string][] {
  const problems: [PublicationProblemCode, string][] = [];
  if (catalog.id !== product.id)
    problems.push(['product-identity-changed', 'Product identity changed. Reload the editor.']);
  if (catalog.variantsTruncated || catalog.variants.length > 250)
    problems.push([
      'variants-unavailable',
      'The full product variants exceed qualified customization capacity or are unavailable.',
    ]);
  const photos = product.variantPhotos;
  if (photos) {
    const actualOptions = catalog.options ?? [];
    const optionsMatch =
      photos.options.length === actualOptions.length &&
      photos.options.every((option) => {
        const actual = actualOptions.find((item) => item.id === option.id);
        return (
          actual &&
          actual.name === option.name &&
          actual.values.length === option.values.length &&
          option.values.every((value) => value.id === value.label && actual.values.includes(value.id))
        );
      });
    const variantsMatch =
      photos.variants.length === catalog.variants.length &&
      photos.variants.every((variant) => {
        const actual = catalog.variants.find((item) => item.id === variant.id);
        return (
          actual &&
          /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/.test(variant.id) &&
          (variant.label === undefined || variant.label === actual.title) &&
          photos.options.every(
            (option) =>
              actual.selectedOptions.find((item) => item.name === option.name)?.value ===
              variant.optionValues[option.id],
          )
        );
      });
    if (!optionsMatch || !variantsMatch)
      problems.push([
        'variants-changed',
        'Product options or variants changed. Reload and review photo grouping before publication.',
      ]);
  }
  const used = new Set(
    product.views
      .map((view) => product.images.find((image) => image.url === view.imageUrl)?.id)
      .filter((id): id is string => !!id),
  );
  const activeGroups = new Set(getVariantPhotoGroups(product).map((group) => group.key));
  for (const assignment of product.variantPhotos?.assignments ?? []) {
    if (activeGroups.has(assignment.groupKey) && assignment.imageId) used.add(assignment.imageId);
  }
  for (const id of used) {
    const image = product.images.find((item) => item.id === id);
    if (!image) {
      problems.push(['media-not-owned', 'Choose product-owned preview media.']);
      continue;
    }
    // Private upload ownership and inspected dimensions are verified by the authenticated immutable capture port.
    if (/^upload_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(image.id)) continue;
    const actual = catalog.images?.find((item) => item.id === image.id);
    if (!actual || actual.url !== image.url || actual.width !== image.width || actual.height !== image.height)
      problems.push([
        'media-changed',
        'Product preview media changed or no longer belongs to this product. Reload and review the images.',
      ]);
  }
  return problems;
}
