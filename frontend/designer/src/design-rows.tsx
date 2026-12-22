import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { useLocale } from './customer-locale';
import { itemCount } from './item-count';
import type { DesignerQuoteReview } from './quote-review';

type Group = DesignerQuoteReview['groups'][number];

/** One design of the cart: its name and garments, what `aside` says, and a button when it can be opened instead. */
export function DesignRow({
  group,
  current,
  aside,
  onSelect,
}: {
  group: Pick<Group, 'label' | 'detail'> & { quantity?: number };
  current: boolean;
  aside?: ComponentChildren;
  onSelect?: (() => void) | undefined;
}) {
  const { t, formatLocale } = useLocale();
  const content = (
    <>
      <span className="review-group-info">
        <strong className="review-group-name">{group.label || t('customer:review.customizedProduct')}</strong>
        <span className="review-group-meta">
          {group.detail && <bdi className="review-group-detail">{group.detail}</bdi>}
          {group.quantity !== undefined && (
            <span>{t('customer:review.itemCount', itemCount(group.quantity, formatLocale))}</span>
          )}
          {current && <span>{t('customer:review.currentDesign')}</span>}
        </span>
      </span>
      {aside}
    </>
  );
  return (
    <li>
      {onSelect ? (
        <button type="button" className="review-group-row review-group-link" onClick={onSelect}>
          {content}
        </button>
      ) : (
        <div className="review-group-row">{content}</div>
      )}
    </li>
  );
}

/**
 * The cart's designs, above the one that is open, so that another one can be opened without going through Review.
 * Nothing without another one. The open design has no row once its line has left the cart.
 */
export function CartDesigns({
  designs,
  onSelect,
}: {
  designs: Pick<DesignerQuoteReview, 'currentGroupId' | 'groups'>;
  onSelect: (id: string) => void;
}) {
  const { t } = useLocale();
  const list = useRef<HTMLUListElement>(null);
  // The open design's row starts in view. Not scrollIntoView, which would also move the page.
  useLayoutEffect(() => {
    const row = list.current?.querySelector<HTMLElement>('div.review-group-row');
    if (list.current && row) list.current.scrollTop = row.offsetTop - list.current.offsetTop;
  }, [designs]);
  if (!designs.groups.some((group) => group.id !== designs.currentGroupId)) return null;
  return (
    <section className="cart-designs" aria-labelledby="cart-designs-title">
      <h2 id="cart-designs-title">{t('customer:review.cartDesigns')}</h2>
      <ul className="review-groups" ref={list}>
        {designs.groups.map((group) =>
          group.id === designs.currentGroupId ? (
            // The open design's quantities may have been edited since: only its name is certain here.
            <DesignRow key={group.id} group={group.label ? { label: group.label } : {}} current />
          ) : (
            <DesignRow
              key={group.id}
              group={group}
              current={false}
              aside={<span className="cart-design-edit">{t('customer:review.edit')}</span>}
              onSelect={() => onSelect(group.id)}
            />
          ),
        )}
      </ul>
    </section>
  );
}
