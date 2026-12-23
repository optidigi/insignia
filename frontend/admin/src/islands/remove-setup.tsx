/** Removing setups: from the Products list and from the editor's "More actions". */
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import Dialog from '../methods/method-dialog.tsx';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { configRejectionText } from '../shared/config-rejection.js';
import { productNumber } from '../shared/product-number.js';
import { productConfigHref } from '../shared/products-return-path.js';
import {
  type RemovalProgress,
  removeSetups,
  type SetupNotRemoved,
  type SetupToRemove,
} from './product-setup-removal.js';

/** With more products than this, the question gives their number only. */
const NAMED = 5;

/** Their texts tell the merchant to publish again, which is not what they were doing. */
const ABOUT_PUBLISHING = new Set<unknown>(['STORE_PREPARING', 'STORE_SETUP_INTERRUPTED']);

/** What became of a removal: how many setups are gone, and why the others aren't. */
export function RemovalResult({ total, notRemoved }: { total: number; notRemoved: readonly SetupNotRemoved[] }) {
  const { t, formatLocale } = useAdminLocale();
  const removed = total - notRemoved.length;
  return (
    <s-stack gap="base">
      {removed > 0 && <s-paragraph>{t('products:removeSetup.removed', { count: removed })}</s-paragraph>}
      {notRemoved.length > 0 && (
        <>
          <s-paragraph>{t('products:removeSetup.notRemoved', { count: notRemoved.length })}</s-paragraph>
          <s-unordered-list>
            {notRemoved.map(({ product, problem, rejection, off }) => (
              <s-list-item key={product.id}>
                <s-link href={productConfigHref(productNumber(product.id) ?? '')}>{product.title}</s-link>
                {': '}
                {rejection &&
                  !ABOUT_PUBLISHING.has(rejection.code) &&
                  `${configRejectionText(rejection, t, formatLocale)} `}
                {problem === 'changed' && off && `${t('editor:placementWorkflowPreview.takeOff.done')} `}
                {problem === 'busy'
                  ? t('admin-shell:errors.shopifyBusy')
                  : problem === 'failed'
                    ? t('products:removeSetup.failed')
                    : t(`products:removeSetup.problems.${problem}`)}
              </s-list-item>
            ))}
          </s-unordered-list>
        </>
      )}
    </s-stack>
  );
}

export default function RemoveSetupDialog({
  products,
  freeProduct,
  onClose,
  onFinished,
}: {
  products: readonly SetupToRemove[];
  /** The name of the Free plan's chosen product, when it is one of these: removing its setup doesn't change that. */
  freeProduct?: string | undefined;
  onClose(): void;
  /** Also after the merchant closed the dialog meanwhile, which stops the removal. */
  onFinished(notRemoved: SetupNotRemoved[]): void;
}) {
  const { t } = useAdminLocale();
  const [progress, setProgress] = useState<RemovalProgress | null>(null);
  const [notRemoved, setNotRemoved] = useState<SetupNotRemoved[] | null>(null);
  const run = useRef<AbortController | null>(null);
  const status = useRef<HTMLDivElement>(null);
  const running = progress !== null && !notRemoved;
  useLayoutEffect(() => {
    // The button that had focus is gone.
    if (running || notRemoved) status.current?.focus({ preventScroll: true });
  }, [running, notRemoved]);
  async function confirm() {
    if (run.current) return;
    run.current = new AbortController();
    const result = await removeSetups(products, run.current.signal, setProgress);
    if (result.length) setNotRemoved(result);
    onFinished(result);
  }
  const [first] = products;
  const many = products.length > 1;
  const live = products.filter((product) => product.live).length;
  return (
    <Dialog
      heading={
        many
          ? t('products:removeSetup.headingMany', { count: products.length })
          : t('products:removeSetup.heading', { productName: first?.title ?? '' })
      }
      onClose={() => {
        run.current?.abort();
        onClose();
      }}
      cancelLabel={
        running ? t('products:removeSetup.stop') : notRemoved ? t('common:actions.close') : t('common:actions.cancel')
      }
      actions={
        !running &&
        !notRemoved && (
          <s-button slot="primary-action" variant="primary" tone="critical" onClick={() => void confirm()}>
            {t('products:removeSetup.action')}
          </s-button>
        )
      }
    >
      <div ref={status} role="status" aria-atomic={false} tabIndex={-1}>
        {notRemoved ? (
          <RemovalResult total={products.length} notRemoved={notRemoved} />
        ) : (
          progress && (
            <s-stack gap="base">
              <s-paragraph>
                {many
                  ? t('products:removeSetup.progressMany', {
                      current: String(progress.index + 1),
                      total: String(products.length),
                      productName: products[progress.index]?.title ?? '',
                    })
                  : t('products:removeSetup.progress')}
                {progress.takingOff && ` ${t('products:removeSetup.takingOff')}`}
              </s-paragraph>
              {(many || live > 0) && (
                <s-paragraph>
                  {t(many ? 'products:removeSetup.stayMany' : 'products:removeSetup.stay')}
                  {live > 0 && ` ${t('products:removeSetup.stayLive')}`}
                </s-paragraph>
              )}
            </s-stack>
          )
        )}
      </div>
      {!running && !notRemoved && (
        <s-stack gap="base">
          {many && products.length <= NAMED && (
            <s-unordered-list>
              {products.map((product) => (
                <s-list-item key={product.id}>{product.title}</s-list-item>
              ))}
            </s-unordered-list>
          )}
          {live > 0 && (
            <s-paragraph>
              {many
                ? t('products:removeSetup.liveMany', { count: live, total: String(products.length) })
                : t('products:removeSetup.live')}
            </s-paragraph>
          )}
          <s-paragraph>{t(many ? 'products:removeSetup.effectMany' : 'products:removeSetup.effect')}</s-paragraph>
          <s-paragraph>
            {t('products:removeSetup.orders')}
            {live > 0 && ` ${t('products:removeSetup.carts')}`}
          </s-paragraph>
          {freeProduct && (
            <s-paragraph>
              {many
                ? t('products:removeSetup.freeProduct', { productName: freeProduct })
                : t('editor:placementWorkflowPreview.takeOff.freeProduct')}
            </s-paragraph>
          )}
        </s-stack>
      )}
    </Dialog>
  );
}
