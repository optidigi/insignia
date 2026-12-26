import '@shopify/ui-extensions/preact';
import type { Api } from '@shopify/ui-extensions/admin.order-details.block.render';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { OrderCard } from './order-card.ts';

declare const shopify: Api;

const RETRY_MS = 2000;
/** Too slow, Shopify busy, too many requests: another try can work. Every other 4xx is a definite refusal. */
const TEMPORARY = [408, 409, 429];

export default function card() {
  render(<Card />, document.body);
}

function Card() {
  const t = shopify.i18n.translate;
  const [card, setCard] = useState<OrderCard | 'loading' | 'failed'>('loading');
  useEffect(() => {
    const orderId = shopify.data.selected[0]?.id.split('/').at(-1);
    // Shopify puts the reader's token on a request to the app's own address. The server writes the texts, in the
    // language of the locale file that Shopify picked here; it answers 404 with a text as well.
    const url = `/api/purchases/v1/order-card/${orderId}?locale=${t('locale')}`;
    async function load(retry: boolean): Promise<void> {
      const response = await fetch(url).catch(() => null);
      const answer: OrderCard | null | undefined = await response?.json().catch(() => null);
      if (answer?.designs) return setCard(answer);
      const refused =
        response && response.status >= 400 && response.status < 500 && !TEMPORARY.includes(response.status);
      if (refused || !retry) return setCard('failed');
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      return load(false);
    }
    void load(true);
  }, []);
  return (
    <s-admin-block heading="Insignia">
      <s-stack gap="small">
        {card === 'loading' ? (
          <s-spinner accessibilityLabel={t('loading')} />
        ) : card === 'failed' ? (
          <s-text>{t('failed')}</s-text>
        ) : (
          <Designs card={card} />
        )}
        {card === 'failed' && <s-button href="app:admin/orders">{t('open')}</s-button>}
        {typeof card === 'object' && card.purchaseId && (
          <s-stack direction="inline" gap="small" alignItems="center">
            <s-button href={`app:admin/orders/${card.purchaseId}`}>{t('open')}</s-button>
            {card.more && <s-text>{card.more}</s-text>}
          </s-stack>
        )}
      </s-stack>
    </s-admin-block>
  );
}

function Designs({ card }: { card: OrderCard }) {
  return (
    <>
      {card.message && <s-text>{card.message}</s-text>}
      {/* Without a link a thumbnail is a placeholder, so the texts stay aligned. */}
      {card.designs.map((design, index) => (
        <s-grid key={index} gridTemplateColumns="auto 1fr" gap="small">
          <s-thumbnail {...(design.photo && { src: design.photo })} alt="" size="base" />
          <s-stack gap="small-400">
            <s-stack direction="inline" gap="small" alignItems="center">
              <s-heading>{design.title}</s-heading>
              {design.badge && <s-badge>{design.badge}</s-badge>}
            </s-stack>
            {design.placements.map((placement, position) => (
              <s-grid key={position} gridTemplateColumns="auto 1fr" gap="small-200" alignItems="center">
                <s-thumbnail {...(placement.logo && { src: placement.logo })} alt="" size="small-100" />
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text>{`${placement.name} · ${placement.detail}`}</s-text>
                  {placement.badge && <s-badge tone="caution">{placement.badge}</s-badge>}
                </s-stack>
              </s-grid>
            ))}
          </s-stack>
        </s-grid>
      ))}
    </>
  );
}
