import {
  configSchema,
  type Design,
  Designer,
  type DesignerPorts,
  type DesignerProps,
  type Print,
} from '@insignia/designer';
import { render } from 'preact';
import type { Store } from './merchant/model';
import type { Translate } from './navigation';
import {
  type Art,
  basePrice,
  colorNames,
  colors,
  currency,
  methods,
  positions,
  productName,
  samples,
  shirts,
  sizes,
} from './product';

export type Placed = { art: Art; print: Print };
/** The front print and the colour, which the page shows too. */
export type Shown = Placed & { color: number };
export type Order = { placed: Placed[]; items: { color: number; size: string; amount: number }[]; total: number };
export type Host = {
  lang: string;
  t: Translate;
  /** The merchant's settings from the page, in place of the example's own. */
  store?: Store;
  read: (file: File) => Promise<Art>;
  change: (shown: Shown) => void;
  order: (order: Order) => void;
  reached?: (step: 'quantities' | 'review') => void;
  close: () => void;
};
declare global {
  interface Window {
    startDesigner: (start: Shown & Host) => { show: (keyboard: boolean) => void; requestClose: () => void };
  }
}
window.startDesigner = ({ lang, t, store, art, print, color, read, change, order, reached, close }) => {
  const name = t(...productName);
  const places = store?.places ?? positions.map((place) => ({ ...place, name: t(...place.name) }));
  const config = configSchema.parse({
    id: 'shirt',
    name,
    description: name,
    storeName: 'Insignia',
    productName: name,
    productDescription: name,
    basePrice,
    currency,
    locale: lang,
    optionPresentation: {
      rowOption: { label: t('Colour', 'Kleur'), display: 'swatch' },
      columnOption: { label: t('Size', 'Maat') },
    },
    preview: 'photo',
    maxQuantity: 999,
    artworkLater: false,
    sizes: sizes.map((size) => ({ id: size, label: size })),
    colors: colors.map((hex, i) => ({
      id: String(i),
      name: t(...colorNames[i]),
      hex,
      availableSizeIds: sizes,
      images: { front: shirts[i] },
      // Without the photo's shape the next step waits until the photo has loaded.
      imageAspects: { front: 1 },
    })),
    views: [{ id: 'front', label: store?.view ?? t('Front', 'Voorkant') }],
    positions: places,
    methods: methods
      .filter(({ id }) => places.some((place) => place.methodIds.includes(id)))
      .map(({ id, label }) => ({ id, label: t(...label) })),
  });
  const shown = { art, print, color };
  const artworks = new Map([
    ['custom', art],
    ...samples.filter(({ url }) => url !== art.url).map((sample) => [sample.url, sample] as const),
  ]);
  const initialArtworks = Array.from(artworks, ([id, image]) => ({ ...image, id, sample: true }));
  function placed({ prints }: Design) {
    return prints.flatMap((entry) => {
      const image = artworks.get(entry.artworkId ?? '');
      return image ? [{ art: image, print: entry }] : [];
    });
  }
  function priced({ prints, quantities }: Design) {
    const count = Object.values(quantities).reduce<number>((sum, amount) => sum + (amount ?? 0), 0);
    const decoration = prints.reduce((sum, { id, method, size }) => {
      const prices = config.positions.find((place) => place.id === id)?.methodSizePrices[method];
      return sum + (prices?.[size] ?? 0);
    }, 0);
    return { count, base: count * basePrice, total: count * (basePrice + decoration) };
  }
  let quoteReview: DesignerProps['quoteReview'];
  let entryFocusSignal: DesignerProps['entryFocusSignal'];
  let requestCloseSignal = 0;
  // There is no store, storage service or cart: everything stays on this page.
  const ports: DesignerPorts = {
    artwork: {
      async upload(file, { signal }) {
        const id = crypto.randomUUID();
        const image = await read(file);
        signal.throwIfAborted();
        artworks.set(id, image);
        return { ...image, id };
      },
    },
    review: {
      async prepare({ design, idempotencyKey }) {
        const { count, base, total } = priced(design);
        const amounts = { totalMinor: String(total), baseTotalMinor: String(base) };
        quoteReview = {
          intentId: idempotencyKey,
          currency,
          exponent: 2,
          totalMinor: amounts.totalMinor,
          customizedQuantity: count,
          currentGroupId: design.id,
          groups: [{ id: design.id, quantity: count, ...amounts }],
        };
        update(true);
      },
    },
    cart: {
      async commit({ requestId, operation, design }) {
        order({
          placed: placed(design),
          items: colors.flatMap((_, color) =>
            sizes.flatMap((size) => {
              const amount = design.quantities[`${color}:${size}`];
              return amount ? [{ color, size, amount }] : [];
            }),
          ),
          total: priced(design).total,
        });
        return { kind: 'applied', requestId, designId: design.id, operation, authority: 'local-preview' };
      },
    },
    draft: {
      changed(design) {
        const front = placed(design).find((entry) => entry.print.id === print.id);
        // The page has one artwork: the next Designer finds it under the same name.
        if (front)
          change(Object.assign(shown, { art: front.art, print: { ...front.print, artworkId: print.artworkId } }));
      },
      reverted: () => change(Object.assign(shown, { art, print })),
    },
  };
  function update(isOpen: boolean) {
    render(
      <Designer
        config={config}
        isOpen={isOpen}
        ports={ports}
        initialArtworks={initialArtworks}
        initialPrints={[print]}
        initialColor={String(color)}
        onColor={(id) => change(Object.assign(shown, { color: Number(id) }))}
        previewNotice={store?.notice ?? t('Example shop, example prices', 'Voorbeeldwinkel, voorbeeldprijzen')}
        locale={lang}
        entryFocusSignal={entryFocusSignal}
        requestCloseSignal={requestCloseSignal}
        quoteReview={quoteReview}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        onStep={(step) => {
          if (step) reached?.(step === 1 ? 'quantities' : 'review');
        }}
        allowClose
        ownsDocumentLanguage
      />,
      document.getElementById('root')!,
    );
  }
  return {
    show(keyboard) {
      entryFocusSignal = { keyboard };
      // It closed itself the last time: only a change opens it again.
      update(false);
      update(true);
    },
    requestClose() {
      requestCloseSignal++;
      update(true);
    },
  };
};
