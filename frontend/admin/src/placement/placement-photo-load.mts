export type PhotoLoads = Readonly<Record<string, PhotoLoad>>;
export type PhotoLoad = {
  status: 'failed' | 'retrying' | 'ready';
  retries: number;
};

export function photoLoadReducer(
  loads: PhotoLoads,
  { type, url }: { type: PhotoLoad['status']; url: string },
): PhotoLoads {
  const load = loads[url];
  if (type !== 'retrying' && load?.status === type) return loads;
  return { ...loads, [url]: { status: type, retries: (load?.retries ?? 0) + (type === 'retrying' ? 1 : 0) } };
}
