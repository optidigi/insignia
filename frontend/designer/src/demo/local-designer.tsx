import { useMemo } from 'preact/hooks';
import type { ProductConfig } from '../config';
import { Designer } from '../designer';
import { createProductModel, type Position, samples } from '../model';
import { StorefrontHostPreview } from '../storefront-host-preview';
import { createLocalRuntime } from './local-runtime';

/** The only composition that knows fixture artwork, preview URLs and the local saved-design store. */
export function LocalDesigner({
  config,
  showExample,
  onLocationChange,
  locale,
}: {
  config: ProductConfig;
  showExample: boolean;
  onLocationChange: () => void;
  locale?: string | undefined;
}) {
  const local = useMemo(() => createLocalRuntime(), [config]);
  const initialPrints = useMemo(() => {
    const first = config.positions[0];
    if (!showExample || !first) return [];
    const model = createProductModel(config);
    return [first, config.positions.find((position) => position.view !== first.view) ?? config.positions[1]]
      .filter((position): position is Position => position !== undefined)
      .map((position, index) => ({
        ...model.initialPrint(position.id),
        artworkId: samples[index % samples.length]?.id ?? null,
      }));
  }, [config, showExample]);
  function navigate(open: boolean) {
    const url = new URL(window.location.href);
    url.pathname = open ? '/' : '/product';
    url.hash = '';
    if (url.href !== window.location.href) window.history.pushState({}, '', url);
    onLocationChange();
  }
  return (
    <Designer
      config={config}
      ports={local.ports}
      isOpen={window.location.pathname !== '/product'}
      onOpenChange={navigate}
      initialPrints={initialPrints}
      initialArtworks={samples}
      {...(locale !== undefined ? { locale } : {})}
      allowUnload={new URLSearchParams(window.location.search).get('lab') === '1'}
      renderClosed={(props) => (
        <StorefrontHostPreview {...props} productName={config.productName} savedDesigns={local.savedDesigns()} />
      )}
    />
  );
}
