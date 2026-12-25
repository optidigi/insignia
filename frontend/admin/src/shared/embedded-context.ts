/** App Bridge needs `shop` and `host`, and can't restore them with third-party cookies blocked, so app navigation
 * carries them and `locale`. Never tokens or signatures. */
const EMBEDDED_CONTEXT_PARAMS = ['shop', 'host', 'embedded', 'locale'] as const;

export function withEmbeddedContext(href: string, currentUrl: string): string {
  try {
    const current = new URL(currentUrl);
    const url = new URL(href, current);
    if (url.origin !== current.origin || !url.pathname.startsWith('/admin/')) return href;
    let changed = false;
    for (const name of EMBEDDED_CONTEXT_PARAMS) {
      const value = current.searchParams.get(name);
      if (value !== null && !url.searchParams.has(name)) {
        url.searchParams.set(name, value);
        changed = true;
      }
    }
    return changed ? `${url.pathname}${url.search}${url.hash}` : href;
  } catch {
    return href;
  }
}
