import { useEffect, useState } from 'preact/hooks';

type Size = { width: number; height: number };

/**
 * The sizes of product photos, by URL: `null` for one that did not load, absent while unknown. The photos in
 * `sources` are loaded to measure them; a photo on screen reports its own size through `setPhotoSize`.
 */
export function usePhotoSizes(sources: readonly string[], onFailure: ((src: string) => void) | undefined) {
  const [photoSizes, setPhotoSizes] = useState<Record<string, Size | null>>({});
  useEffect(() => {
    let live = true;
    const images: HTMLImageElement[] = [];
    void Promise.all(
      sources.map(
        (src) =>
          new Promise<[src: string, size: Size | null]>((resolve) => {
            const image = new Image();
            images.push(image);
            image.onload = () =>
              resolve([
                src,
                image.naturalWidth > 0 && image.naturalHeight > 0
                  ? { width: image.naturalWidth, height: image.naturalHeight }
                  : null,
              ]);
            image.onerror = () => {
              onFailure?.(src);
              resolve([src, null]);
            };
            image.src = src;
          }),
      ),
    ).then((measured) => {
      if (live) setPhotoSizes((current) => ({ ...current, ...Object.fromEntries(measured) }));
    });
    return () => {
      live = false;
      for (const image of images) {
        image.onload = null;
        image.onerror = null;
      }
    };
  }, [sources]);
  return {
    photoSizes,
    setPhotoSize: (src: string, size: Size | null) => setPhotoSizes((current) => ({ ...current, [src]: size })),
  };
}
