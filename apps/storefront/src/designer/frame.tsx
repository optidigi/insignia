import type { DesignerReport, MerchantCustomerWordingView } from '@insignia/contracts';
import { onOwnBrowserError } from '@insignia/contracts/browser-error';
import { render } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ProductConfig } from '../../../../frontend/designer/src/config';
import { resolveCustomerHostLocale } from '../../../../frontend/designer/src/customer-language-policy';
import { readCustomerLanguagePreference } from '../../../../frontend/designer/src/customer-language-preference';
import { DesignerDesignSwitch } from '../../../../frontend/designer/src/design-switch';
import type { ClosedDesignerProps, DesignerFailure } from '../../../../frontend/designer/src/designer';
import { Designer } from '../../../../frontend/designer/src/index';
import type { Artwork, Design, Print, ProductPageSelection } from '../../../../frontend/designer/src/model';
import { portFailure } from '../../../../frontend/designer/src/port-failure';
import type { DesignerQuoteReview } from '../../../../frontend/designer/src/quote-review';
import type { CartReceipt, CartRequest, DesignerPorts, UploadRequest } from '../../../../frontend/designer/src/runtime';
import { prepareLanguageWithin } from './language-wait';
import type { RemovedItem } from './removed-items';
import { DesignerRepair, type RepairAction } from './repair';

const channel = window.name;
// Each Designer language but English is its own chunk. The srcdoc names the host's choice in its lang: start that
// fetch now, beside the font; the first render waits for the buyer's language (or reads English if it fails or
// takes longer than LANGUAGE_WAIT_LIMIT_MS).
const language = prepareLanguageWithin;
void language(document.documentElement.lang);
// This sandboxed srcdoc frame deliberately shares its host origin. Firefox can
// leave document.referrer empty here; it is not a reliable handshake authority.
const parentOrigin = window.parent.location.origin;
type Pending = {
  mutating?: () => void;
  resolve(value: unknown): void;
  reject(error: Error): void;
  preparing?: () => void;
  progress?: UploadRequest['onProgress'];
};
let reviewRequestId: string | undefined;
const pending = new Map<string, Pending>();
function send(type: string, data: Record<string, unknown> = {}) {
  window.parent.postMessage({ type, channel, ...data }, parentOrigin);
}
onOwnBrowserError(import.meta.url, (error) => send('insignia:designer:crashed', { error }));
function invoke<T>(
  action: 'upload' | 'renew' | 'prepare' | 'commit' | 'other-lines',
  request: CartRequest | UploadRequest | Pick<CartRequest, 'requestId' | 'signal'>,
  file?: File,
  artwork?: Artwork,
): Promise<T> {
  const id = crypto.randomUUID();
  if (action === 'prepare' || action === 'commit') reviewRequestId = request.requestId;
  const { signal, ...body } = request;
  const onMutating = 'onMutating' in body ? body.onMutating : undefined;
  if ('onMutating' in body) delete body.onMutating;
  const onPreparing = 'onPreparing' in body ? body.onPreparing : undefined;
  if ('onPreparing' in body) delete body.onPreparing;
  const onProgress = 'onProgress' in body ? body.onProgress : undefined;
  if ('onProgress' in body) delete body.onProgress;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      if ((action === 'prepare' || action === 'commit') && reviewRequestId === request.requestId)
        reviewRequestId = undefined;
      pending.delete(id);
      send('insignia:designer:abort', { id });
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    pending.set(id, {
      ...(onMutating ? { mutating: onMutating } : {}),
      ...(onPreparing ? { preparing: onPreparing } : {}),
      ...(onProgress ? { progress: onProgress } : {}),
      resolve(value) {
        if (action !== 'prepare' && action !== 'commit') signal.removeEventListener('abort', abort);
        resolve(value as T);
      },
      reject(error) {
        if (action !== 'prepare' && action !== 'commit') signal.removeEventListener('abort', abort);
        reject(error);
      },
    });
    send('insignia:designer:request', {
      id,
      action,
      request: body,
      ...(file ? { file } : {}),
      ...(artwork ? { artwork } : {}),
    });
  });
}
type Snake<Text extends string> = Text extends `${infer Head}-${infer Tail}` ? `${Head}_${Snake<Tail>}` : Text;
const REFUSED_FILES = [
  'file-too-large',
  'unsupported-file-type',
  'dimensions-too-large',
  'too-large-to-process',
  'inspection-rejected',
] as const;
/** Checked against the closed list: a new failure needs a code there. */
function failureCode(failure: DesignerFailure): DesignerReport {
  const refused = REFUSED_FILES.find((reason) => reason === failure);
  return refused
    ? `refused_${refused.replaceAll('-', '_') as Snake<typeof refused>}`
    : `error_${failure.replaceAll('-', '_') as Snake<Exclude<DesignerFailure, (typeof REFUSED_FILES)[number]>>}`;
}
const reportStep = (step: number) => send('insignia:designer:step', { step });
const reportFailure = (failure: DesignerFailure) => send('insignia:designer:failure', { code: failureCode(failure) });
const reportLowResolution = (noted: boolean) => send('insignia:designer:low-resolution', { noted });
type Initial = {
  config?: ProductConfig;
  previewNotice?: string;
  wording?: MerchantCustomerWordingView;
  locale?: string;
  initialDesign?: Design;
  initialBaseline?: Design;
  initialPrints?: Print[];
  initialArtworks?: Artwork[];
  cartDesigns?: Pick<DesignerQuoteReview, 'currentGroupId' | 'groups'>;
  resumeDraft?: Design;
  draftUnavailable?: boolean;
  productChanged?: boolean;
  requiresCartReview?: boolean;
};
function Closed({ completion }: { completion: CartReceipt | null }) {
  const sent = useRef(false);

  useLayoutEffect(() => {
    if (sent.current) return;
    sent.current = true;

    send('insignia:designer:closed', { receipt: completion });
  }, [completion]);
  return null;
}

function HostClosed({
  state,
  pendingGroup,
  onCancel,
  onConfirm,
}: {
  state: ClosedDesignerProps;
  pendingGroup: string | null;
  onCancel(): void;
  onConfirm(): void;
}) {
  useLayoutEffect(() => {
    if (pendingGroup && !state.hasDraft) onConfirm();
  }, [pendingGroup, state.hasDraft]);
  if (!pendingGroup) return <Closed completion={state.completion} />;
  return state.hasDraft ? <DesignerDesignSwitch onCancel={onCancel} onConfirm={onConfirm} /> : null;
}

function Frame({ initial }: { initial: Initial }) {
  const [config, setConfig] = useState(initial.config);
  const [repair, setRepair] = useState(false);
  const [open, setOpen] = useState(true);
  const [visible, setVisible] = useState(true);
  const [pendingGroup, setPendingGroup] = useState<string | null>(null);
  const [quote, setQuote] = useState<DesignerQuoteReview>();
  const [requestClose, setRequestClose] = useState(0);
  const [requestRepairClose, setRequestRepairClose] = useState(0);
  const repairShown = useRef(false);
  repairShown.current = repair;
  const [entryFocus, setEntryFocus] = useState<{ keyboard: boolean }>();
  const [productPageSelection, setProductPageSelection] = useState<ProductPageSelection>();
  const [cartLine, setCartLine] = useState<{ design: Design }>();
  const [cartDesigns, setCartDesigns] = useState(initial.cartDesigns);
  const [wording, setWording] = useState(initial.wording);
  const [language, setLanguage] = useState(readCustomerLanguagePreference());
  const wordingLocale = language ?? resolveCustomerHostLocale(initial.locale, navigator.languages);
  const ports = useMemo<DesignerPorts>(
    () => ({
      artwork: {
        upload: (file, request) => invoke<Artwork>('upload', request, file),
        renew: (artwork, request) => invoke<Artwork>('renew', request, undefined, artwork),
        apply: (artwork, request) => invoke<Artwork>('renew', request, undefined, artwork),
      },
      review: { prepare: (request) => invoke<void | { expiresAt: string }>('prepare', request) },
      cart: {
        commit: (request) => invoke<CartReceipt>('commit', request),
        otherLines: (request) => invoke<number>('other-lines', request),
      },
      draft: {
        changed: (design: Design, configId?: string) => send('insignia:designer:draft', { design, configId }),
        reverted: (id: string) => send('insignia:designer:draft-reverted', { id }),
      },
    }),
    [],
  );
  useLayoutEffect(() => {
    send('insignia:designer:initialized');
    function update(event: MessageEvent) {
      if (event.source !== parent || event.origin !== parentOrigin || event.data?.channel !== channel) return;
      if (event.data.requestId !== undefined && event.data.requestId !== reviewRequestId) return;
      if (event.data.type === 'insignia:designer:repair') setRepair(!!event.data.repair);
      if (event.data.type === 'insignia:designer:open') {
        setVisible(true);
        setOpen(true);
        setEntryFocus({ keyboard: event.data.keyboard === true });
        setProductPageSelection(event.data.selection);
      }
      if (event.data.type === 'insignia:designer:suspend') setVisible(false);
      if (event.data.type === 'insignia:designer:request-close') {
        // Answer before any rendering: an unanswered request makes the host close the frame itself (#368).
        if (typeof event.data.id === 'string') send('insignia:designer:close-acknowledged', { id: event.data.id });
        // The repair view covers the Designer, so the request is for that view.
        if (repairShown.current) setRequestRepairClose((value) => value + 1);
        else setRequestClose((value) => value + 1);
        setPendingGroup(null);
      }
      if (event.data.type === 'insignia:designer:cart-line') setCartLine({ design: event.data.design });
      if (event.data.type === 'insignia:designer:cart-designs') setCartDesigns(event.data.designs);
      if (event.data.type === 'insignia:designer:prices') {
        setConfig(event.data.config);
        if (event.data.wording) setWording(event.data.wording);
      }
      if (
        event.data.type === 'insignia:designer:quote' &&
        event.data.requestId === reviewRequestId &&
        reviewRequestId !== undefined
      )
        setQuote(event.data.quote);
      if (event.data.type === 'insignia:designer:previews') {
        setConfig(
          (current) =>
            current && {
              ...current,
              colors: current.colors.map((color) => ({
                ...color,
                images:
                  (event.data.colors as ProductConfig['colors']).find((next) => next.id === color.id)?.images ??
                  color.images,
              })),
            },
        );
      }
    }
    window.addEventListener('message', update);
    return () => window.removeEventListener('message', update);
  }, []);
  return (
    <>
      {config && (
        <Designer
          key="workflow"
          onCartCompletion={(receipt, automatic) =>
            send(automatic ? 'insignia:designer:completed' : 'insignia:designer:navigate-cart', { receipt })
          }
          onPreviewFailure={(url) => send('insignia:designer:preview-failed', { url })}
          onStep={reportStep}
          onFailure={reportFailure}
          onLowResolution={reportLowResolution}
          suspended={repair || !visible}
          config={config}
          previewOnly={initial.previewNotice !== undefined}
          previewNotice={initial.previewNotice}
          ports={ports}
          isOpen={open}
          wordingOverlay={wording?.overlays[wordingLocale] ?? null}
          onLanguagePreferenceChange={setLanguage}
          locale={initial.locale}
          initialDesign={initial.initialDesign}
          initialBaseline={initial.initialBaseline}
          initialPrints={initial.initialPrints}
          initialArtworks={initial.initialArtworks}
          resumeDraft={initial.resumeDraft}
          draftUnavailable={initial.draftUnavailable}
          productChanged={initial.productChanged}
          onDraftDiscarded={() => send('insignia:designer:discard-drafts')}
          requiresCartReview={initial.requiresCartReview}
          quoteReview={quote}
          requestCloseSignal={requestClose}
          entryFocusSignal={entryFocus}
          productPageSelection={productPageSelection}
          observedCartLine={cartLine}
          cartDesigns={cartDesigns}
          onSelectQuoteGroup={(id) => {
            setPendingGroup(id);
            setOpen(false);
          }}
          onOpenChange={setOpen}
          retainViewForConfirmation
          ownsDocumentLanguage
          renderClosed={(state) => (
            <HostClosed
              state={state}
              pendingGroup={pendingGroup}
              onCancel={() => {
                setPendingGroup(null);
                state.onResume();
                setOpen(true);
              }}
              onConfirm={() => {
                if (pendingGroup) send('insignia:designer:select-group', { id: pendingGroup });
              }}
            />
          )}
        />
      )}
      {repair && (
        <DesignerRepair
          locale={wordingLocale}
          wording={wording}
          requestCloseSignal={requestRepairClose}
          onClose={() => send('insignia:designer:closed')}
          onAction={(action: RepairAction) => {
            const id = crypto.randomUUID();
            return new Promise<RemovedItem[] | undefined>((resolve, reject) => {
              pending.set(id, {
                resolve(value) {
                  resolve(value as RemovedItem[] | undefined);
                },
                reject,
              });
              send('insignia:designer:repair-action', { id, action });
            });
          }}
        />
      )}
    </>
  );
}
let mounted = false;
window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.origin !== parentOrigin || event.data?.channel !== channel) return;
  if (event.data.type === 'insignia:designer:mutating' && typeof event.data.id === 'string') {
    pending.get(event.data.id)?.mutating?.();
    return;
  }
  if (event.data.type === 'insignia:designer:preparing' && typeof event.data.id === 'string') {
    pending.get(event.data.id)?.preparing?.();
    return;
  }
  if (
    event.data.type === 'insignia:designer:progress' &&
    typeof event.data.id === 'string' &&
    ['uploading', 'processing'].includes(event.data.phase)
  ) {
    pending.get(event.data.id)?.progress?.(event.data.phase);
    return;
  }
  if (
    (event.data.type === 'insignia:designer:result' || event.data.type === 'insignia:designer:repair-result') &&
    typeof event.data.id === 'string'
  ) {
    const request = pending.get(event.data.id);
    if (!request) return;
    pending.delete(event.data.id);
    if (event.data.ok === true) request.resolve(event.data.value);
    // Only the validated, bounded failure fields reach the Designer; the server's message never does (#337).
    else request.reject(Object.assign(new Error('Live operation unavailable'), portFailure(event.data.failure)));
  }
  if (event.data.type === 'insignia:designer:open') addOtherFaces();
  if (event.data.type === 'insignia:designer:init' && !mounted) {
    mounted = true;
    const initial: Initial = event.data.initial;
    void language(
      readCustomerLanguagePreference() ?? resolveCustomerHostLocale(initial.locale, navigator.languages),
    ).then(() => render(<Frame initial={initial} />, document.body));
  }
});
/**
 * Inter is not in the main stylesheet (#653). This frame fetches the Latin face (every Designer UI language) itself
 * and announces itself once that face is ready, so the revealed chrome never flashes a fallback font. The wait is
 * bounded: after 3 s the fetch is abandoned and the frame announces itself regardless, well inside the host's 10 s
 * initialization limit. It is a fetch, not a stylesheet link, because a pending link holds the document's load
 * event (which the host waits for) even after it is removed. An abandoned Latin face, and the Latin Extended, Greek,
 * Cyrillic and Vietnamese faces, load without blocking on the first open; their glyphs swap in if such text appears.
 * Artwork uses no web font.
 */
const UI_FONT_WAIT_LIMIT_MS = 3000;
function designerStylesheetUrl(name: string) {
  const main = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href*="insignia-designer.css"]');
  return main ? new URL(name, main.href).href : undefined;
}
/** Not for this medium until it has loaded: such a sheet never holds rendering or the Designer's own work. */
function addWithoutBlocking(name: string) {
  const href = designerStylesheetUrl(name);
  if (!href) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.media = 'print';
  link.addEventListener('load', () => (link.media = 'all'), { once: true });
  link.href = href;
  document.head.append(link);
}
let latinFacesAdded = false;
const latinFetch = new AbortController();
let fontWait: ReturnType<typeof setTimeout> | undefined;
const latinUrl = designerStylesheetUrl('insignia-designer-font-latin.css');
void Promise.race([
  (latinUrl ? fetch(latinUrl, { signal: latinFetch.signal }) : Promise.resolve(undefined))
    .then((response) => (response?.ok ? response.text() : undefined))
    .then((css) => {
      if (css === undefined || latinFetch.signal.aborted) return;
      const style = document.createElement('style');
      style.textContent = css;
      document.head.append(style);
      latinFacesAdded = true;
      return document.fonts.load('16px "Inter Variable"', 'Customize');
    })
    .catch(() => undefined),
  new Promise<void>((resolve) => {
    fontWait = setTimeout(resolve, UI_FONT_WAIT_LIMIT_MS);
  }),
]).then(() => {
  clearTimeout(fontWait);
  if (!latinFacesAdded) latinFetch.abort();
  send('insignia:designer:ready');
});
let otherFacesAdded = false;
/** On the first open, after the document's load event (which the host waits for before it reveals the Designer). */
function addOtherFaces() {
  if (otherFacesAdded) return;
  otherFacesAdded = true;
  const add = () => {
    if (!latinFacesAdded) addWithoutBlocking('insignia-designer-font-latin.css');
    addWithoutBlocking('insignia-designer-font-other.css');
  };
  if (document.readyState === 'complete') add();
  else window.addEventListener('load', add, { once: true });
}
