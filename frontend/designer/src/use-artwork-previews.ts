import { useEffect, useRef, useState } from 'preact/hooks';
import type { ProductConfig } from './config';
import type { DesignerState } from './designer-state';
import type { createDesignerRuntime, DesignerPorts } from './runtime';

/** Keep `runtime.cancel()`: it also cancels a running upload and cart preparation, which `cancelRenewals()` would
 * leave running. */
export function useArtworkPreviews({
  workflow: { artworks, prints, view, modal, open: designerOpen },
  positions,
  suspended,
  runtime,
  ports,
}: {
  workflow: DesignerState;
  positions: ProductConfig['positions'];
  suspended: boolean;
  runtime: ReturnType<typeof createDesignerRuntime>;
  ports: DesignerPorts;
}) {
  const [failedArtworks, setFailedArtworks] = useState<ReadonlySet<string>>(new Set());
  const asked = useRef(new Set<string>());
  const [renewalRound, restartRenewals] = useState(0);
  useEffect(() => {
    if (!ports.artwork.renew || !designerOpen || suspended) return;
    const resume = () => {
      if (document.visibilityState !== 'visible') return;
      runtime.cancelRenewals();
      asked.current.clear();
      restartRenewals((round) => round + 1);
    };
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [designerOpen, suspended, runtime, ports]);
  const urls = useRef(new Map<string, string>());
  useEffect(() => {
    const changed = artworks.filter(
      (artwork) => artwork.url && urls.current.has(artwork.id) && urls.current.get(artwork.id) !== artwork.url,
    );
    urls.current = new Map(artworks.map((artwork) => [artwork.id, artwork.url]));
    if (changed.length)
      setFailedArtworks(
        (current) => new Set([...current].filter((id) => !changed.some((artwork) => artwork.id === id))),
      );
  }, [artworks]);
  useEffect(() => {
    if (!designerOpen || suspended) {
      asked.current.clear();
      runtime.cancel();
      return;
    }
    if (!ports.artwork.renew) return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const artwork of artworks) {
      if (!artwork.previewExpiresAt || !Number.isFinite(Date.parse(artwork.previewExpiresAt))) continue;
      const visible =
        modal.kind === 'artwork' ||
        prints.some(
          (print) =>
            print.artworkId === artwork.id && positions.find((position) => position.id === print.id)?.view === view,
        );
      const key = `${artwork.id}:${artwork.previewExpiresAt}`;
      if (!visible || asked.current.has(key)) continue;
      timers.push(
        setTimeout(
          () => {
            asked.current.add(key);
            void runtime.renew(artwork).then((renewed) => {
              if (renewed) setFailedArtworks((current) => new Set([...current].filter((id) => id !== artwork.id)));
            });
          },
          Math.max(0, Math.min(2147483647, Date.parse(artwork.previewExpiresAt) - Date.now())),
        ),
      );
    }
    return () => timers.forEach(clearTimeout);
  }, [artworks, designerOpen, suspended, modal.kind, prints, view, runtime, ports, renewalRound]);
  return {
    failedArtworks,
    artworkFailed: (id: string) => setFailedArtworks((current) => new Set([...current, id])),
  };
}
