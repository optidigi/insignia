/** Compact, inspectable recipient context for the staged copy task. */
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { useAdminLocale } from '../shared/admin-i18n.js';
import type { PlacementProduct } from './placement-workflow-model.mts';

function DestinationImage({ url }: { url?: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  return url && url !== failedUrl ? (
    <s-thumbnail src={url} alt="" size="small" onError={() => setFailedUrl(url)} />
  ) : (
    <s-icon type="product" />
  );
}

/** Keeps a long list of products closed until it is asked for. */
export function CopyProductDetails({ summary, children }: { summary: string; children: ComponentChildren }) {
  return (
    <details class="placement-setup-copy__destinations">
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

export default function PlacementCopyDestinations({
  products,
  total,
}: {
  products: (Pick<PlacementProduct, 'id' | 'title'> & { images: { url: string }[] })[];
  total: number;
}) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const filtered = products.filter((product) =>
    product.title.toLocaleLowerCase(formatLocale).includes(query.trim().toLocaleLowerCase(formatLocale)),
  );
  const pageSize = 10;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));
  const start = currentPage * pageSize;
  const list = (
    <div class="placement-setup-copy__destination-list">
      {filtered.slice(start, start + pageSize).map((product) => (
        <div class="placement-setup-copy__destination" key={product.id}>
          <DestinationImage url={product.images[0]?.url} />
          <s-text>{product.title}</s-text>
        </div>
      ))}
      {!filtered.length && (
        <s-text color="subdued">
          {translateUi('editor:placementCopyDestinations.noDestinationProductsMatchYourSearch')}
        </s-text>
      )}
    </div>
  );
  return (
    <section
      class="placement-setup-copy__destination-group"
      aria-label={translateUi('editor:placementCopyDestinations.destinationProducts')}
    >
      <div class="placement-setup-copy__destination-bar">
        <s-text type="strong">
          {translateUi('editor:placementCopyDestinations.destinationCount', {
            count: total,
            formattedCount: new Intl.NumberFormat(formatLocale).format(total),
          })}
        </s-text>
      </div>
      {products.length <= 3 ? (
        list
      ) : (
        <CopyProductDetails
          summary={translateUi('editor:placementCopyDestinations.destinationSummary', {
            count: total,
            formattedCount: new Intl.NumberFormat(formatLocale).format(total),
          })}
        >
          <div class="placement-setup-copy__destination-browser">
            {products.length > pageSize && (
              <s-search-field
                label={translateUi('editor:placementCopyDestinations.searchDestinationProducts')}
                labelAccessibilityVisibility="exclusive"
                placeholder={translateUi('editor:placementCopyDestinations.searchDestinationProducts')}
                value={query}
                onInput={(event) => {
                  setQuery(event.currentTarget.value);
                  setPage(0);
                }}
              />
            )}
            {list}
            {filtered.length > pageSize && (
              <div class="placement-setup-copy__pagination">
                <s-button
                  icon="chevron-left"
                  variant="tertiary"
                  accessibilityLabel={translateUi('editor:placementCopyDestinations.previousDestinationProducts')}
                  disabled={currentPage === 0}
                  onClick={() => setPage(currentPage - 1)}
                />
                <s-text color="subdued">
                  {translateUi('editor:placementCopyDestinations.destinationRange', {
                    start: new Intl.NumberFormat(formatLocale).format(start + 1),
                    end: new Intl.NumberFormat(formatLocale).format(Math.min(start + pageSize, filtered.length)),
                    total: new Intl.NumberFormat(formatLocale).format(filtered.length),
                  })}
                </s-text>
                <s-button
                  icon="chevron-right"
                  variant="tertiary"
                  accessibilityLabel={translateUi('editor:placementCopyDestinations.nextDestinationProducts')}
                  disabled={start + pageSize >= filtered.length}
                  onClick={() => setPage(currentPage + 1)}
                />
              </div>
            )}
          </div>
        </CopyProductDetails>
      )}
    </section>
  );
}
