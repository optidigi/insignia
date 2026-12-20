import { render } from 'preact';
import { configSchema } from '../../src/config';
import { Designer } from '../../src/designer';
import type { Artwork, Print } from '../../src/model';
import type { DesignerPorts } from '../../src/runtime';
import '../../src/style.css';
import '../../src/theme.css';
import '../../src/polish.css';

/** A photo product with a movable Front and a fixed Back placement, and ports the test answers itself. */
const photos = (color: string) => ({
  front: `https://photos.test/${color}-front.png`,
  back: `https://photos.test/${color}-back.png`,
});
const config = configSchema.parse({
  id: 'artwork-preview-fixture',
  name: 'Artwork preview fixture',
  description: 'Artwork preview fixture.',
  storeName: 'Fixture store',
  productName: 'Fixture product',
  productDescription: 'Artwork preview fixture.',
  basePrice: 1000,
  currency: 'EUR',
  locale: 'en-GB',
  preview: 'photo',
  maxQuantity: 99,
  artworkLater: true,
  sizes: [{ id: 'small', label: 'Small' }],
  colors: [
    { id: 'white', name: 'White', hex: '#ffffff', availableSizeIds: ['small'], images: photos('white') },
    { id: 'navy', name: 'Navy', hex: '#102030', availableSizeIds: ['small'], images: photos('navy') },
  ],
  views: [
    { id: 'front', label: 'Front', illustration: 'front' },
    { id: 'back', label: 'Back', illustration: 'back' },
  ],
  positions: ['front', 'back'].map((view) => ({
    id: view,
    name: view === 'front' ? 'Front print' : 'Back print',
    view,
    x: 50,
    y: 45,
    width: 20,
    ...(view === 'front' && { movementArea: { x: 50, y: 45, width: 40, height: 40 } }),
    price: 100,
    dimensions: [10],
    sizePrices: [100],
    methodIds: ['screen'],
  })),
  methods: [{ id: 'screen', label: 'Screen printing', surcharge: 0 }],
});

const search = new URLSearchParams(location.search);
const expiresInMs = Number(search.get('expiresInMs') ?? 0);
const artwork = (id: string): Artwork => ({
  id,
  name: `${id}.svg`,
  width: 10,
  height: 10,
  url: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'%3E%3Cpath fill='red' d='M0 0h10v10H0z'/%3E%3C/svg%3E",
  ...(expiresInMs && { previewExpiresAt: new Date(Date.now() + expiresInMs).toISOString() }),
});
const print = (id: string, artworkId: string): Print => ({ id, artworkId, size: 0, method: 'screen' });

type Answer<T> = { resolve(value: T): void; reject(error: object): void; signal: AbortSignal };
const fixture = {
  renewals: [] as ({ id: string } & Answer<Artwork>)[],
  uploads: [] as ({ name: string; progress?(phase: 'uploading' | 'processing'): void } & Answer<Artwork>)[],
  /** Photos the Designer reported as not loading. */
  failures: [] as string[],
  artwork,
  show: (_props: { suspended?: boolean; isOpen?: boolean }) => {},
};
export type ArtworkPreviewFixture = typeof fixture;
Object.assign(window, { fixture });

const ports: DesignerPorts = {
  artwork: {
    upload: (file, { signal, onProgress }) =>
      new Promise((resolve, reject) =>
        fixture.uploads.push({ name: file.name, progress: onProgress, resolve, reject, signal }),
      ),
    apply: async ({ id }) => artwork(id),
    renew: ({ id }, { signal }) =>
      new Promise((resolve, reject) => fixture.renewals.push({ id, resolve, reject, signal })),
  },
  cart: { commit: () => Promise.reject(new Error('Not used by artwork preview checks')) },
};
const initialArtworks = ['front-art', 'back-art', 'spare-art'].map(artwork);
const frontUrl = search.get('frontUrl');
if (frontUrl && initialArtworks[0]) initialArtworks[0].url = frontUrl;
const initialPrints = [print('front', 'front-art'), print('back', 'back-art')];
const root = document.getElementById('root') as HTMLElement;
fixture.show = ({ suspended = false, isOpen = true }) =>
  render(
    <Designer
      config={config}
      ports={ports}
      isOpen={isOpen}
      suspended={suspended}
      onOpenChange={() => undefined}
      onPreviewFailure={(url) => fixture.failures.push(url)}
      initialPrints={initialPrints}
      initialArtworks={initialArtworks}
      locale="en-GB"
    />,
    root,
  );
fixture.show({});
