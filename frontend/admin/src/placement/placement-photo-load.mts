/** How each product photo's last load ended, by URL. A photo still on its first load has no entry. */
export type PhotoLoads = Readonly<Record<string, PhotoLoad>>;
export type PhotoLoad = {
  status: 'failed' | 'retrying' | 'ready';
  /** Part of the image's key, so a retry requests it again. */
  retries: number;
};

/** Returns the same map when nothing changed, so a status reported again renders nothing. */
export function photoLoadReducer(
  loads: PhotoLoads,
  { type, url }: { type: PhotoLoad['status']; url: string },
): PhotoLoads {
  const load = loads[url];
  if (type !== 'retrying' && load?.status === type) return loads;
  return { ...loads, [url]: { status: type, retries: (load?.retries ?? 0) + (type === 'retrying' ? 1 : 0) } };
}
