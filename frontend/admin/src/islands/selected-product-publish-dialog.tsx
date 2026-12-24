/** The product editor's publish review: what still needs attention, or what goes live. */
import { useRef } from 'preact/hooks';
import Dialog from '../methods/method-dialog.tsx';
import { defaultNamesIn } from '../placement/placement-workflow-model.mts';
import type { PlacementDialogState } from '../placement/placement-workflow-state.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { planUsedText } from '../shared/plan-products.ts';
import type { ProductEditorAdapter } from './SelectedProductEditor.tsx';
import { publicationIssueAction, publicationIssueText } from './selected-product-notices.ts';
import type { PlacementPublicationIssue } from './selected-product-publication.ts';

export default function ProductPublishDialog({
  review,
  production,
  companyPrices,
  published,
  hiddenInShopify,
  busy,
  pending,
  progressing,
  wait,
  checkingWait,
  planFull,
  onClose,
  onConfirm,
  onReviewIssue,
}: {
  review: Extract<PlacementDialogState, { kind: 'publish' }>;
  production: boolean;
  /** Checkout can sell the product to companies at their own prices. */
  companyPrices: boolean;
  /** A version is already live, so publishing replaces it. */
  published: boolean;
  /** The product is a draft or archived in Shopify, so publishing does not show it to shoppers yet. */
  hiddenInShopify: boolean;
  /** This editor's own save or publish request is running. */
  busy: boolean;
  /** An earlier write is still unresolved. */
  pending: boolean;
  /** A publish request that ended without an answer is being followed. */
  progressing: boolean;
  /** Why publishing isn't possible yet, in words: a new store is still being set up. */
  wait?: string;
  /** Whether there is such a wait is still being read. */
  checkingWait: boolean;
  planFull: ProductEditorAdapter['planFull'];
  onClose(): void;
  onConfirm(): void;
  onReviewIssue(issue: PlacementPublicationIssue): void;
}) {
  const { t: translateUi, formatLocale } = useAdminLocale();
  const choosing = useRef(false);
  const error = review.error
    ? translateUi(
        review.error === 'pending'
          ? progressing
            ? 'editor:placementWorkflowPreview.realPublicationProgress'
            : 'editor:placementWorkflowPreview.realPublicationPending'
          : review.error === 'conflict'
            ? 'editor:placementWorkflowPreview.publishErrors.conflict'
            : review.error === 'busy'
              ? 'editor:placementWorkflowPreview.publishErrors.shopifyBusy'
              : 'editor:placementWorkflowPreview.publishErrors.storageError',
      )
    : '';
  const placementCount = review.product.views.reduce((sum, item) => sum + item.placements.length, 0);
  // Shoppers see these names as written, so one still at its default is worth a look (T2-6).
  const defaultNames = defaultNamesIn(review.product, [
    translateUi('editor:placementWorkflowPreview.defaultNames.view'),
    translateUi('editor:placementWorkflowPreview.defaultNames.placement'),
  ]);
  return (
    <Dialog
      heading={
        review.issues.length
          ? translateUi('editor:placementWorkflowPreview.publishHeadings.finishSetup')
          : translateUi('editor:placementWorkflowPreview.publishHeadings.publishSetup')
      }
      size={!review.issues.length ? 'small-100' : 'base'}
      onClose={() => {
        onClose();
        // One dialog after the other: the window for choosing products opens once this one has closed.
        if (choosing.current) planFull?.choose?.();
      }}
      actions={
        review.issues.length ? null : (
          <s-button
            slot="primary-action"
            variant="primary"
            disabled={busy || pending || checkingWait || !!wait || !!planFull}
            loading={busy || pending || checkingWait}
            onClick={onConfirm}
          >
            {translateUi(
              production
                ? 'editor:placementWorkflowPreview.realPublish'
                : 'editor:placementWorkflowPreview.publishPreview',
            )}
          </s-button>
        )
      }
    >
      <s-stack gap="base">
        {wait && (
          <s-banner tone="info" data-publish-wait="">
            {wait}
          </s-banner>
        )}
        {review.issues.length ? (
          <div class="placement-publication-issues">
            {review.issues.map((issue) => (
              <div class="placement-publication-issue" key={issue.key}>
                <s-text>{publicationIssueText(issue, review.product, translateUi)}</s-text>
                <s-button variant="secondary" onClick={() => onReviewIssue(issue)}>
                  {publicationIssueAction(issue, translateUi)}
                </s-button>
              </div>
            ))}
          </div>
        ) : (
          <>
            {hiddenInShopify && (
              <s-banner tone="warning" data-not-active-in-shopify="">
                {translateUi('editor:placementWorkflowPreview.productNotActive')}
              </s-banner>
            )}
            <div class="placement-publish-summary">
              {review.product.views[0]?.imageUrl && (
                <s-thumbnail src={review.product.views[0].imageUrl} size="small" alt="" />
              )}
              <div class="placement-publish-summary-copy">
                <s-text type="strong">{review.product.title}</s-text>
                <s-text color="subdued">
                  {translateUi('editor:placementWorkflowPreview.publishSummary', {
                    views: new Intl.NumberFormat(formatLocale).format(review.product.views.length),
                    placements: new Intl.NumberFormat(formatLocale).format(placementCount),
                  })}
                </s-text>
              </div>
            </div>
            {defaultNames.length > 0 && (
              <s-banner tone="warning" data-default-names="">
                {translateUi('editor:placementWorkflowPreview.defaultNamesNotice', {
                  count: defaultNames.length,
                  names: new Intl.ListFormat(formatLocale, { type: 'conjunction' }).format(defaultNames),
                })}
              </s-banner>
            )}
            {planFull ? (
              <s-banner tone="warning" heading={translateUi('products:planProducts.fullHeading')} data-plan-full="">
                <s-stack gap="base">
                  <s-paragraph>{planUsedText(planFull.places, translateUi)}</s-paragraph>
                  {/* Not the banner's action slot: that row does not wrap on a phone. */}
                  <s-stack direction="inline" gap="small-200">
                    <s-button variant="primary" href="/admin/settings/billing">
                      {translateUi('products:planProducts.seePlans')}
                    </s-button>
                    {planFull.choose && (
                      <s-button
                        onClick={(event) => {
                          choosing.current = true;
                          event.currentTarget.closest('s-modal')?.hideOverlay();
                        }}
                      >
                        {translateUi('products:planProducts.choose')}
                      </s-button>
                    )}
                  </s-stack>
                </s-stack>
              </s-banner>
            ) : (
              <>
                {!production && (
                  <s-paragraph>
                    {translateUi(
                      published
                        ? 'editor:placementWorkflowPreview.publishQuestions.replacePublishedPreview'
                        : 'editor:placementWorkflowPreview.publishQuestions.publishPreview',
                    )}
                  </s-paragraph>
                )}
                {production && published && (
                  <s-paragraph>{translateUi('editor:placementWorkflowPreview.realReplacesPublished')}</s-paragraph>
                )}
                {production && !published && (
                  <s-unordered-list data-publish-limit="">
                    <s-list-item>
                      {translateUi('editor:placementWorkflowPreview.realPublishCustomizedOnly')}
                    </s-list-item>
                    {/* Turning customization on takes the product off sale while its rules are written (publication-flow.md). */}
                    {!hiddenInShopify && (
                      <s-list-item data-unavailable-meanwhile="">
                        {translateUi('editor:placementWorkflowPreview.unavailableMeanwhile')}
                      </s-list-item>
                    )}
                    <s-list-item>
                      {translateUi(
                        companyPrices
                          ? 'editor:placementWorkflowPreview.realPublishCompanyBuyers'
                          : 'editor:placementWorkflowPreview.realPublishNoCompanyBuyers',
                      )}
                    </s-list-item>
                    {companyPrices && (
                      <s-list-item>
                        {translateUi('editor:placementWorkflowPreview.realPublishCompanyDrafts')}
                      </s-list-item>
                    )}
                  </s-unordered-list>
                )}
              </>
            )}
          </>
        )}
        {busy && !review.error && production && (
          <s-banner tone="info">{translateUi('editor:placementWorkflowPreview.realPublicationProgress')}</s-banner>
        )}
        {error && <s-banner tone={review.error === 'pending' ? 'info' : 'critical'}>{error}</s-banner>}
        {!review.issues.length && !planFull && !production && (
          <s-text color="subdued">
            {translateUi('editor:placementWorkflowPreview.localPreviewOnlyShopifyIsnTUpdated')}
          </s-text>
        )}
      </s-stack>
    </Dialog>
  );
}
