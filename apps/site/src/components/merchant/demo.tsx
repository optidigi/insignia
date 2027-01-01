import type { ComponentType } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { report } from '../../statistics/report';
// Vite builds it apart from the page.
import merchantStyle from '../../styles/merchant.css?url';
import { useBackEntry } from '../artwork';
import { I } from '../navigation';
import type { MerchantProps } from './editor';

let loading: Promise<typeof import('./editor')> | undefined;
/** Its code, styles and font load when a visitor is about to open it. */
function load() {
  // An imported stylesheet would load with the page.
  const style = new Promise((resolve, reject) => {
    if (loading) return resolve(undefined);
    const link = document.createElement('link');
    Object.assign(link, { rel: 'stylesheet', href: merchantStyle, onload: resolve, onerror: reject });
    document.head.append(link);
  });
  loading ??= Promise.all([import('./editor'), style]).then(([module]) => module);
  loading.catch(() => {
    loading = undefined;
  });
  return loading;
}
export const prepareMerchant = () => void load();

/** The merchant's product editor in a window. Stays loaded behind the page, so that a second visit finds the setup. */
export function MerchantDemo({
  active,
  close,
  ...props
}: MerchantProps & {
  active: boolean;
  close: () => void;
}) {
  const { t } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [Editor, setEditor] = useState<ComponentType<MerchantProps>>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (!active) return;
    dialog.current?.showModal();
    fail(false);
    load().then(
      (module) => setEditor(() => module.MerchantEditor),
      () => {
        fail(true);
        report('site_demo_failed', { demo: 'editor' });
      },
    );
  }, [active]);
  useBackEntry(active, () => dialog.current?.close());
  return (
    <dialog
      ref={dialog}
      class="merchant"
      onClose={close}
      aria-label={t('Demo of the merchant editor', 'Demo van de editor')}
    >
      <header>
        <b>Demo</b>
        <span>{t('Nothing is saved', 'Er wordt niets bewaard')}</span>
        <button type="button" onClick={() => dialog.current?.close()}>
          <span>{t('Close demo', 'Demo sluiten')}</span>
          <I n="close" />
        </button>
      </header>
      {Editor ? (
        <Editor {...props} />
      ) : (
        <p role={failed ? 'alert' : 'status'}>
          {failed
            ? t(
                'Could not open the editor. Close the demo and try again.',
                'De editor kan niet worden geopend. Sluit de demo en probeer het opnieuw.',
              )
            : t('Opening the editor…', 'Editor openen…')}
        </p>
      )}
    </dialog>
  );
}
