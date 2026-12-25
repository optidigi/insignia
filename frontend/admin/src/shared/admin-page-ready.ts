import { useLayoutEffect } from 'preact/hooks';

export function useAdminPageReady(ready: boolean) {
  useLayoutEffect(() => {
    if (!ready) return;
    let active = true;
    let queued = false;
    let frame: number | undefined;
    const bridge = (window as unknown as { shopify?: { ready?: Promise<unknown> } }).shopify;
    const exportHeading = () => {
      if (queued || !bridge?.ready) return;
      queued = true;
      void bridge.ready
        .then(() => {
          if (!active) return;
          frame = requestAnimationFrame(() => {
            if (!active) return;
            const page = document.querySelector('s-page[heading]');
            const heading = page?.getAttribute('heading');
            // App Bridge may see the initial page while it is inert, so set the metadata again.
            if (page && heading !== null && heading !== undefined) page.setAttribute('heading', heading);
          });
        })
        .catch(() => {});
    };
    document.addEventListener('insignia:admin-revealed', exportHeading);
    document.documentElement.dataset.adminContentReady = 'true';
    document.dispatchEvent(new Event('insignia:admin-ready'));
    if (document.documentElement.dataset.adminReady === 'true') exportHeading();
    return () => {
      active = false;
      document.removeEventListener('insignia:admin-revealed', exportHeading);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [ready]);
}
