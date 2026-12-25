import { useEffect } from 'preact/hooks';

export function useAdminPageReady(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    document.documentElement.dataset.adminContentReady = 'true';
    document.dispatchEvent(new Event('insignia:admin-ready'));
  }, [ready]);
}
