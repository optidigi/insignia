import { type CustomerArtworkPublicViewDto, CustomerArtworkPublicViewSchema } from '@insignia/contracts';
import { createCustomerTranslator } from '@insignia/ui-localization/customer';
import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { buildCustomerArtworkConfig } from '../../../../frontend/designer/src/customer-artwork-config';
import { resolveCustomerHostLocale } from '../../../../frontend/designer/src/customer-language-policy';
import { readCustomerLanguagePreference } from '../../../../frontend/designer/src/customer-language-preference';
import { Designer } from '../../../../frontend/designer/src/index';
import { designerAlias } from '../../../../frontend/designer/src/live-config';
import type { Artwork } from '../../../../frontend/designer/src/model';
import type { SentArtworkPlace } from '../../../../frontend/designer/src/received-artwork';
import type { DesignerPorts, UploadRequest } from '../../../../frontend/designer/src/runtime';
import { createArtworkUpload } from '../../../web/src/islands/artwork-upload';

async function request<T>(capability: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  // Without its own limit a stalled request would never end, and so never be tried again.
  const limit = AbortSignal.timeout(10000);
  const response = await fetch('/api/customer-artwork/v1', {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${capability}` },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, limit]) : limit,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw Object.assign(new Error('Customer artwork unavailable'), {
      status: response.status,
      code: error?.code,
      retryAfter: Number(response.headers.get('Retry-After')) || 0,
    });
  }
  return (await response.json()) as T;
}
/** The server's answer; undefined when none came. */
const statusOf = (error: unknown) => (error as { status?: number }).status;
/** Sent once more when no answer came. Only for requests that may arrive twice. */
async function requestTwice(capability: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  try {
    return await request(capability, body, signal);
  } catch (error) {
    if (signal?.aborted || (error && typeof error === 'object' && 'status' in error)) throw error;
    return request(capability, body, signal);
  }
}
type Configuration = CustomerArtworkPublicViewDto['configurations'][number];
type Place = Pick<CustomerArtworkPublicViewDto['slots'][number], 'groupIndex' | 'placementId'>;
const samePlace = (a: Place) => (b: Place) => a.groupIndex === b.groupIndex && a.placementId === b.placementId;
/** The places of one design that the shopper sends artwork for, in the product's own order. */
const designPlaces = (configuration: Configuration) =>
  ((configuration.readProduct ?? configuration.selectedSetup?.product)?.views ?? [])
    .flatMap((view) => view.placements)
    .filter((placement) => configuration.slots.some((slot) => slot.placementId === placement.id))
    .map(({ id, name }) => ({ groupIndex: configuration.groupIndex, placementId: id, name }));
const received = (view: CustomerArtworkPublicViewDto, place: Place) => view.received?.find(samePlace(place));
/** The store has no artwork for this place yet, or has not taken what the shopper sent. */
const accepts = (view: CustomerArtworkPublicViewDto, place: Place) =>
  view.slots.some(samePlace(place)) || received(view, place)?.taken === false;
function CustomerArtwork({ capability }: { capability: string }) {
  const locale = resolveCustomerHostLocale(undefined, navigator.languages);
  const [language, setLanguage] = useState(readCustomerLanguagePreference());
  const [view, setView] = useState<CustomerArtworkPublicViewDto>();
  const shown = useRef(view);
  shown.current = view;
  const overlay = view?.wording?.overlays[language ?? locale] ?? null;
  const { t } = useMemo(
    () => createCustomerTranslator(language ?? locale, { wordingOverlay: overlay }),
    [language, locale, overlay],
  );
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(true);
  /** The design on screen, and the position whose artwork window it opens with. */
  const [design, setDesign] = useState<{ groupIndex?: number | undefined; opens?: string; round: number }>({
    round: 0,
  });
  const reading = useRef<AbortController | undefined>(undefined);
  /** Starts the Designer again from what the store has. */
  function show(next: CustomerArtworkPublicViewDto, groupIndex?: number) {
    setView(next);
    setDesign(({ round }) => ({
      groupIndex:
        groupIndex ??
        next.configurations.find((configuration) =>
          next.slots.some((slot) => slot.groupIndex === configuration.groupIndex),
        )?.groupIndex,
      round: round + 1,
    }));
  }
  async function load() {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setFailed(false);
    try {
      const next = CustomerArtworkPublicViewSchema.parse(
        await request(capability, { action: 'view' }, controller.signal),
      );
      if (controller.signal.aborted) return;
      show(next);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    }
  }
  useEffect(() => {
    void load();
    return () => reading.current?.abort();
  }, []);
  const configuration =
    view?.configurations.find((entry) => entry.groupIndex === design.groupIndex) ?? view?.configurations[0];
  const mapped = useMemo(
    () => (configuration ? buildCustomerArtworkConfig(configuration, view?.currency ?? 'EUR') : undefined),
    [configuration, view?.currency],
  );
  const ports = useMemo<DesignerPorts>(() => {
    /** Where this file goes. When the store took the artwork meanwhile, the page shows that instead. */
    async function openPlace(uploadRequest: UploadRequest) {
      const place =
        configuration &&
        designPlaces(configuration).find((place) => designerAlias(place.placementId) === uploadRequest.target);
      if (!place) throw new Error('No place for this artwork');
      let current: CustomerArtworkPublicViewDto;
      try {
        current = CustomerArtworkPublicViewSchema.parse(
          await requestTwice(capability, { action: 'view' }, uploadRequest.signal),
        );
      } catch (error) {
        // The link ended: the order was cancelled, locked or erased, or the store withdrew it.
        if ([404, 409, 410].includes(statusOf(error) ?? 0)) setFailed(true);
        throw error;
      }
      if (!accepts(current, place)) {
        if (!uploadRequest.signal.aborted) show(current, place.groupIndex);
        throw new Error('The store has this artwork already');
      }
      return { place, current };
    }
    async function apply(artwork: Artwork, uploadRequest: UploadRequest) {
      const {
        place: { groupIndex, placementId },
        current,
      } = await openPlace(uploadRequest);
      const place = { groupIndex, placementId };
      const attach = {
        action: 'attach',
        ...place,
        assetId: artwork.id,
        expectedVersion: current.artworkVersion,
        requestId: crypto.randomUUID(),
      };
      let next: Pick<CustomerArtworkPublicViewDto, 'artworkVersion' | 'slots'> = current;
      if (received(current, place)?.assetId !== artwork.id) {
        uploadRequest.signal.throwIfAborted();
        let failure: unknown;
        try {
          // Same bounded command identity only; never retry a different attachment after ambiguous transport.
          // Cancelling can't call back what was sent, so this always waits for the outcome.
          next = CustomerArtworkPublicViewSchema.pick({
            purchaseId: true,
            expiresAt: true,
            artworkVersion: true,
            slots: true,
          }).parse(await requestTwice(capability, attach));
        } catch (error) {
          failure = error;
        }
        if (failure || uploadRequest.signal.aborted) {
          // It may have arrived without an answer, and a refusal may mean that the store just took the artwork.
          let after: CustomerArtworkPublicViewDto;
          try {
            after = CustomerArtworkPublicViewSchema.parse(await requestTwice(capability, { action: 'view' }));
          } catch (error) {
            // Nobody knows which artwork the store has now, so the page shows none until it can be read.
            setFailed(true);
            throw error;
          }
          const arrived = received(after, place)?.assetId === artwork.id;
          const open = accepts(after, place);
          // Another tab may have sent a file too. An answer that comes after a newer change says nothing any more.
          const differs = received(after, place)?.assetId !== received(shown.current ?? after, place)?.assetId;
          const late = after.artworkVersion < (shown.current?.artworkVersion ?? 0);
          if (!late && (!open || (differs && (!arrived || uploadRequest.signal.aborted)))) {
            setView(after);
            setDesign(({ groupIndex, round }) => ({ groupIndex, round: round + 1 }));
          }
          if (!arrived || !open || uploadRequest.signal.aborted) throw failure ?? uploadRequest.signal.reason;
          next = after;
        }
      }
      setView(
        (view) =>
          view && {
            ...view,
            artworkVersion: next.artworkVersion,
            slots: next.slots,
            received: [
              ...(view.received ?? []).filter((entry) => !samePlace(place)(entry)),
              {
                ...place,
                taken: false,
                assetId: artwork.id,
                preview: {
                  url: artwork.url,
                  expiresAt: artwork.previewExpiresAt ?? '',
                  aspectRatio: artwork.width / artwork.height,
                },
              },
            ],
          },
      );
      return artwork;
    }
    const uploader = createArtworkUpload({
      api: async <T,>(path: string, init: RequestInit = {}) => {
        const route = /^\/api\/artwork(?:\/([a-f0-9-]+)\/(complete|status|preview))?$/.exec(path);
        if (!route) throw new Error('Invalid artwork request');
        const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        return request<T>(
          capability,
          { action: route[2] ?? 'begin', ...body, ...(route[1] ? { assetId: route[1] } : {}) },
          init.signal ?? undefined,
        );
      },
    });
    return {
      artwork: {
        apply,
        // Another tab may have changed what this page shows as chosen.
        alwaysApply: true,
        async renew(artwork, uploadRequest) {
          if (!artwork.assetExpiresAt) {
            // Sent on an earlier visit, maybe through another link of this order.
            const current = CustomerArtworkPublicViewSchema.parse(
              await request(capability, { action: 'view' }, uploadRequest.signal),
            );
            const preview = current.received?.find((entry) => entry.assetId === artwork.id)?.preview;
            if (!preview) throw Object.assign(new Error('Artwork unavailable'), { status: 410 });
            return { ...artwork, url: preview.url, previewExpiresAt: preview.expiresAt };
          }
          const preview = await uploader.renew(
            {
              assetId: artwork.id,
              url: artwork.url,
              aspectRatio: artwork.width / artwork.height,
              expiresAt: artwork.previewExpiresAt ?? '',
              assetExpiresAt: artwork.assetExpiresAt,
            },
            uploadRequest.signal,
          );
          return {
            ...artwork,
            url: preview.url,
            previewExpiresAt: preview.expiresAt,
            assetExpiresAt: preview.assetExpiresAt,
          };
        },
        async upload(file, uploadRequest) {
          await openPlace(uploadRequest);
          const preview = await uploader.upload(
            file,
            (state) => uploadRequest.onProgress?.(state === 'processing' ? 'processing' : 'uploading'),
            uploadRequest.signal,
          );
          return apply(
            {
              id: preview.assetId,
              name: file.name,
              url: preview.url,
              width: preview.aspectRatio * 1000,
              height: 1000,
              previewExpiresAt: preview.expiresAt,
              assetExpiresAt: preview.assetExpiresAt,
            },
            uploadRequest,
          );
        },
      },
      cart: {
        async commit() {
          throw new Error('Post-order artwork cannot change a cart');
        },
      },
    };
  }, [configuration]);
  if (failed)
    return (
      <main className="app">
        <section className="review-section" role="alert">
          <h1>{t('customer:postOrder.title')}</h1>
          <p>{t('customer:postOrder.unavailable')}</p>
          <button type="button" className="primary-button" onClick={() => void load()}>
            {t('customer:postOrder.retry')}
          </button>
        </section>
      </main>
    );
  if (!view)
    return (
      <main className="app">
        <p role="status">{t('customer:postOrder.loading')}</p>
      </main>
    );
  const places: SentArtworkPlace[] = view.configurations.flatMap((entry) =>
    designPlaces(entry).map((place) => {
      const sent = received(view, place);
      const product = entry.readProduct ?? entry.selectedSetup?.product;
      return {
        key: `${place.groupIndex}:${place.placementId}`,
        name: view.configurations.length > 1 && product ? `${product.title} · ${place.name}` : place.name,
        positionId: entry === configuration ? designerAlias(place.placementId) : undefined,
        url: sent?.preview.url,
        state: !sent ? 'missing' : sent.taken ? 'taken' : 'received',
      };
    }),
  );
  const complete = places.every((place) => place.state !== 'missing');
  const sent = !!view.received?.length;
  if (!mapped || !configuration)
    return (
      <main className="app">
        <section className="review-section" role="status">
          <h1>{t('customer:postOrder.title')}</h1>
          <p>{t('customer:postOrder.saved')}</p>
        </section>
      </main>
    );
  const sentArtwork = (positionId: string) =>
    view.received?.find(
      (entry) => entry.groupIndex === configuration.groupIndex && designerAlias(entry.placementId) === positionId,
    );
  return (
    <Designer
      key={design.round}
      config={mapped}
      ports={ports}
      isOpen={open}
      locale={locale}
      wordingOverlay={overlay}
      onLanguagePreferenceChange={setLanguage}
      initialPrints={mapped.positions.map((position) => {
        const method = position.methodIds[0];
        if (!method) throw new Error('Missing artwork method');
        return { id: position.id, method, size: 0, artworkId: sentArtwork(position.id)?.assetId ?? null };
      })}
      initialArtworks={mapped.positions.flatMap((position) => {
        const sent = sentArtwork(position.id);
        return sent
          ? [
              {
                id: sent.assetId,
                name: '',
                url: sent.preview.url,
                width: sent.preview.aspectRatio * 1000,
                height: 1000,
                previewExpiresAt: sent.preview.expiresAt,
              },
            ]
          : [];
      })}
      receivedArtwork={
        sent
          ? {
              places,
              onOpenDesign: ({ key }) => {
                const [groupIndex, ...placementId] = key.split(':');
                setDesign(({ round }) => ({
                  groupIndex: Number(groupIndex),
                  opens: designerAlias(placementId.join(':')),
                  round: round + 1,
                }));
              },
            }
          : undefined
      }
      openArtworkFor={design.opens}
      previewContextLabel={t(complete ? 'customer:artwork.yourArtwork' : 'customer:postOrder.title')}
      {...(!sent && { previewNotice: t('customer:postOrder.notice') })}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value) void load();
      }}
      renderClosed={({ onResume }) => (
        <main className="app">
          <section className="review-section">
            <h1>{t(complete ? 'customer:artwork.yourArtwork' : 'customer:postOrder.title')}</h1>
            {complete ? (
              <p>{t('customer:postOrder.saved')}</p>
            ) : (
              <button
                type="button"
                className="primary-button"
                onClick={() => {
                  setOpen(true);
                  onResume();
                }}
              >
                {t('customer:postOrder.continue')}
              </button>
            )}
          </section>
        </main>
      )}
    />
  );
}
export function mountCustomerArtwork() {
  const capability = new URLSearchParams(location.hash.slice(1)).get('capability');
  // Fragments never reach HTTP; remove it before any subsequent navigation or copying.
  history.replaceState(null, '', location.pathname);
  if (!capability || !/^[a-f0-9]{64}$/.test(capability)) {
    const { t } = createCustomerTranslator(navigator.languages[0]);
    const message = document.createElement('p');
    message.setAttribute('role', 'alert');
    message.textContent = t('customer:postOrder.unavailable');
    document.body.append(message);
    return;
  }
  render(<CustomerArtwork capability={capability} />, document.body);
}
