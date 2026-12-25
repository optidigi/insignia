import { proxyBasePattern } from './buyer-session';

const idPattern = /^[1-9][0-9]{0,19}$/;
/** Most products one eligibility request names; BUYER_ELIGIBILITY_BATCH_MAX in the buyer contract. */
const eligibilityBatch = 50;
const contextAttributes = [
  'proxy-base',
  'cart-root',
  'country',
  'market-id',
  'language',
  'store-name',
  'trigger-label',
  'unavailable-label',
  'line-label',
  'line-more',
  'company-location',
];
type HiddenControl = { display: string; priority: string };
type Placement = {
  productId: string;
  hidden: Map<HTMLElement, HiddenControl>;
  buyer?: HTMLElement;
  manual?: HTMLElement;
};

export function styleThemeTrigger(button: HTMLButtonElement, host: HTMLElement): void {
  if (!button.className) button.className = 'button';
  button.classList.add('insignia-customise');
  const variant = host.getAttribute('button-style');
  if (variant === 'primary' || variant === 'secondary') {
    button.classList.remove('button--primary', 'button--secondary', 'button-secondary');
    button.classList.add(variant === 'secondary' ? 'button--secondary' : 'button--primary');
    if (variant === 'secondary') button.classList.add('button-secondary');
  }
  for (const [attribute, property] of [
    ['button-background', 'background-color'],
    ['button-color', 'color'],
    ['button-radius', 'border-radius'],
    ['button-border-width', 'border-width'],
    ['button-border-color', 'border-color'],
    ['button-spacing', 'margin-block'],
  ]) {
    const value = host.getAttribute(attribute ?? '');
    if (value && property && CSS.supports(property, value)) {
      button.style.setProperty(property, value);
      if (attribute === 'button-background') button.style.backgroundImage = 'none';
    }
  }
  if (host.hasAttribute('button-border-width')) button.style.borderStyle = 'solid';
  if (host.getAttribute('button-width') === 'full') button.style.width = '100%';
  else if (host.getAttribute('button-width') === 'content') button.style.width = 'auto';
}

function decorativeThemeIcon(native: HTMLButtonElement): HTMLElement | undefined {
  const source = native.querySelector('svg');
  if (!source) return;
  const tags = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon']);
  const attributes = new Set([
    'viewBox',
    'd',
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'transform',
    'cx',
    'cy',
    'r',
    'rx',
    'ry',
    'x',
    'y',
    'x1',
    'x2',
    'y1',
    'y2',
    'width',
    'height',
    'points',
    'opacity',
    'class',
  ]);
  function copy(node: Element): SVGElement | undefined {
    const tag = node.localName;
    if (!tags.has(tag)) return;
    const result = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (!(result instanceof SVGElement)) return;
    for (const attribute of node.attributes)
      if (attributes.has(attribute.name) && !/url\s*\(/i.test(attribute.value))
        result.setAttribute(attribute.name, attribute.value);
    for (const child of node.children) {
      const safe = copy(child);
      if (safe) result.append(safe);
    }
    return result;
  }
  const icon = copy(source);
  if (!icon?.childElementCount) return;
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  const wrapper = document.createElement('span');
  if (source.parentElement?.tagName === 'SPAN') wrapper.className = source.parentElement.className;
  wrapper.setAttribute('aria-hidden', 'true');
  wrapper.dataset.insigniaThemeIcon = '';
  wrapper.append(icon);
  return wrapper;
}

// Slotting adds a DOM ancestor: direct-child theme rules can stop matching.
// Retain visual classes for interaction states and fill only lost presentation.
const presentationProperties = [
  'background-color',
  'background-image',
  'color',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-radius',
  'padding',
  'font',
  'letter-spacing',
  'text-transform',
  'text-align',
  'box-shadow',
  'box-sizing',
  'align-items',
  'justify-content',
  'gap',
  'min-height',
];
const inheritedPresentation = new WeakMap<HTMLButtonElement, Set<string>>();
const idlePresentation = new WeakMap<HTMLButtonElement, Map<string, string>>();
function inheritThemePresentation(button: HTMLButtonElement, native: HTMLButtonElement, host: HTMLElement) {
  const interacting = button.matches(':hover,:active,:focus-visible');
  const idle = idlePresentation.get(button) ?? new Map<string, string>();
  const beforeStyle = getComputedStyle(button);
  const before = presentationProperties.map((property) => [property, beforeStyle.getPropertyValue(property)] as const);
  // Sample the cascade's destination, not an intermediate CSS transition value.
  const transition = button.style.getPropertyValue('transition');
  const transitionPriority = button.style.getPropertyPriority('transition');
  button.style.setProperty('transition', 'none', 'important');
  for (const property of inheritedPresentation.get(button) ?? []) button.style.removeProperty(property);
  const copied = new Set<string>();
  const variant = host.getAttribute('button-style');
  if (variant === 'primary' || variant === 'secondary') {
    if (transition) button.style.setProperty('transition', transition, transitionPriority);
    else button.style.removeProperty('transition');
    inheritedPresentation.set(button, copied);
    return;
  }
  for (const property of native.style) {
    if (!property.startsWith('--')) continue;
    button.style.setProperty(
      property,
      native.style.getPropertyValue(property),
      native.style.getPropertyPriority(property),
    );
    copied.add(property);
  }
  // Read every value before the first write: a write between reads would force a style recalculation per property.
  const source = getComputedStyle(native),
    target = getComputedStyle(button);
  const sampled = presentationProperties.map(
    (property) => [property, source.getPropertyValue(property), target.getPropertyValue(property)] as const,
  );
  for (const [property, value, current] of sampled) {
    // Keep lost ancestor styling only where the theme has no state-specific value.
    // Inline fallbacks must yield to real hover/focus rules on the retained classes.
    if (interacting && idle.has(property) && current !== idle.get(property)) continue;
    if (!interacting) idle.set(property, current);
    if (value === current) continue;
    button.style.setProperty(property, value);
    copied.add(property);
  }
  if (transition) button.style.setProperty('transition', transition, transitionPriority);
  else button.style.removeProperty('transition');
  const destination = button.style.cssText;
  // Sampling is synchronous and unpainted. Restore the visible starting point
  // before committing the destination so the theme can animate between them.
  button.style.setProperty('transition', 'none', 'important');
  for (const [property, value] of before) button.style.setProperty(property, value);
  void getComputedStyle(button).padding;
  button.style.cssText = destination;
  inheritedPresentation.set(button, copied);
  idlePresentation.set(button, idle);
}

/** Presentation only. Signed publication, quote and Shopify validation remain authoritative. */
export function connectThemeIntegration(host: HTMLElement): () => void {
  const placements = new Map<HTMLElement, Placement>();
  const eligibility = new Map<string, boolean | 'pending' | 'failed'>();
  /** Products a scan found without an answer; the scan then asks about all of them together. */
  let unasked: string[] = [];
  /** Set when the app server answered `productIds` 404 (older than version 10): ask one product per request. */
  let singleEligibility = false;
  const abort = new AbortController();
  const interactionTriggers = new WeakSet<HTMLButtonElement>();
  const proxy = host.getAttribute('proxy-base') ?? '/apps/insignia';
  if (!proxyBasePattern.test(proxy)) return () => {};
  const mainId = host.getAttribute('product-id') ?? '';
  const variants = new Set((host.getAttribute('variant-ids') ?? '').split(',').filter((id) => idPattern.test(id)));
  if (idPattern.test(mainId) && host.hasAttribute('known-required')) eligibility.set(mainId, true);
  const stickyVisibility = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (target instanceof HTMLButtonElement) target.tabIndex = isIntersecting ? 0 : -1;
    }
  });
  /** What a hover, press or focus restyles: the trigger's native purchase button and its style host. */
  const triggerPresentation = new WeakMap<HTMLButtonElement, { primary: HTMLButtonElement; host: HTMLElement }>();
  const interacted = new Set<HTMLButtonElement>();
  // As of the last scan: roots of eligible products, and the manual Customise blocks whose visibility decides
  // whether automatic placement steps aside. Only changes around these can change what a scan does.
  let eligibleRoots: HTMLElement[] = [];
  let manualBuyers: HTMLElement[] = [];
  let interactionFrame: number | undefined;
  let scanFrame: number | undefined;
  /** A scan ran since the current animation frame began. */
  let scannedThisFrame = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  let disposed = false;

  function productId(root: HTMLElement): string | undefined {
    const direct = root.closest<HTMLElement>('[data-product-id]')?.dataset.productId;
    const input = root.querySelector<HTMLInputElement>('input[name="product-id"]')?.value;
    const variant = root.querySelector<HTMLInputElement>('[name="id"]')?.value;
    const id = direct ?? input ?? (variant && variants.has(variant) ? mainId : undefined);
    return id && idPattern.test(id) ? id : undefined;
  }
  function manualPlacement(root: HTMLElement, id: string): HTMLElement | undefined {
    const surfaces = 'quick-add-component,sticky-add-to-cart,quick-add-modal,dialog,[role="dialog"]';
    const surface = root.closest<HTMLElement>(surfaces);
    const section =
      surface ?? root.closest<HTMLElement>('.shopify-section,section') ?? root.closest<HTMLElement>('product-info');
    if (!section) return undefined;
    return [...section.querySelectorAll<HTMLElement>('insignia-buyer:not([data-insignia-auto]):not([repair])')].find(
      (buyer) => {
        if (buyer.getAttribute('product-id') !== id || buyer.closest(surfaces) !== surface) return false;
        const button = buyer.querySelector<HTMLButtonElement>('button[slot="trigger"]');
        if (!button || !button.getClientRects().length || buyer.closest('[hidden],[inert]')) return false;
        const style = getComputedStyle(button);
        return style.visibility !== 'hidden' && style.display !== 'none';
      },
    );
  }
  function removeBuyer(placement: Placement) {
    const trigger = placement.buyer?.querySelector('button[slot="trigger"]');
    if (trigger) stickyVisibility.unobserve(trigger);
    placement.buyer?.remove();
    placement.buyer = undefined;
  }
  function restore(root: HTMLElement, placement: Placement) {
    removeBuyer(placement);
    for (const [control, before] of placement.hidden) {
      if (
        control.style.getPropertyValue('display') !== 'none' ||
        control.style.getPropertyPriority('display') !== 'important'
      )
        continue;
      if (before.display) control.style.setProperty('display', before.display, before.priority);
      else control.style.removeProperty('display');
    }
    placements.delete(root);
  }
  /** Discrete events (an eligibility answer, a variant change, a section reload): scan before this task ends. */
  function schedule() {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(() => {
      if (queued) scan();
    });
  }
  /**
   * Relevant page mutations scan at once, as discrete events do, unless a scan already ran in this animation frame;
   * then they share one scan in the next frame. A theme changing its form from many tasks therefore costs at most
   * about one scan per frame, and a re-shown purchase control is hidden again within a frame. A theme that re-renders
   * inside its own animation frame callback after such a scan can paint the native control for that one frame. A
   * submit in between is still diverted to Customise by `preventPlainSubmission`.
   */
  function mutated(records: MutationRecord[]) {
    if (!records.some(relevant)) return;
    if (scannedThisFrame) scheduleFrame();
    else schedule();
  }
  function scheduleFrame() {
    if (disposed || scanFrame !== undefined) return;
    scanFrame = requestAnimationFrame(() => {
      scanFrame = undefined;
      scan();
    });
  }
  // Theme interaction states (hover, press, focus) change only the trigger's own presentation: restyle that trigger
  // once per frame, before it paints, instead of scanning the page.
  function scheduleInteraction(event: Event) {
    if (disposed || !(event.currentTarget instanceof HTMLButtonElement)) return;
    interacted.add(event.currentTarget);
    if (interactionFrame !== undefined) return;
    interactionFrame = requestAnimationFrame(() => {
      interactionFrame = undefined;
      // Theme changes still pending are handled as usual; this restyle's own style writes are not theme changes.
      mutated(observer.takeRecords());
      for (const trigger of interacted) {
        const presentation = triggerPresentation.get(trigger);
        if (!presentation || !trigger.isConnected || !presentation.primary.isConnected) {
          scheduleFrame();
          continue;
        }
        inheritThemePresentation(trigger, presentation.primary, presentation.host);
        styleThemeTrigger(trigger, presentation.host);
      }
      interacted.clear();
      observer.takeRecords();
    });
  }
  const structure =
    'form,quick-add-component,sticky-add-to-cart,insignia-buyer,[data-product-id],input[name="id"],input[name="product-id"],dialog,[role="dialog"],style,link';
  /**
   * Whether a mutation can change placement or the trigger's inherited presentation. Animated themes (carousels,
   * marquees, announcement rotators, tickers, lazy images) change styles, classes and text many times a second far
   * from any product form; those changes are ignored:
   * - added or removed markup matters when it is, or holds, a form, card, surface, Customise block, product
   *   identity, variant input or stylesheet; any markup change inside an eligible root or a manual block matters;
   * - `class` matters on an eligible root or manual block, inside one, or on an ancestor of one (theme states and
   *   colour schemes are classes, often on a section or the body);
   * - `style` matters inside an eligible root or manual block (a theme re-showing a purchase control), or on an
   *   ancestor of a manual block (hiding it); a carousel's per-frame transform around a card does not;
   * - product identity, values, `hidden`, `inert` and `open` always matter.
   */
  function relevant(record: MutationRecord): boolean {
    const target = record.target;
    const within = (elements: HTMLElement[]) => elements.some((element) => element.contains(target));
    if (record.type === 'childList') {
      if (within(eligibleRoots) || within(manualBuyers)) return true;
      for (const nodes of [record.addedNodes, record.removedNodes])
        for (const node of nodes)
          if (node instanceof Element && (node.matches(structure) || node.querySelector(structure))) return true;
      return false;
    }
    if (record.attributeName === 'class')
      return [...eligibleRoots, ...manualBuyers].some(
        (element) => element.contains(target) || target.contains(element),
      );
    if (record.attributeName === 'style')
      return within(eligibleRoots) || manualBuyers.some((buyer) => buyer.contains(target) || target.contains(buyer));
    return true;
  }
  function lookup(id: string) {
    if (eligibility.has(id)) return;
    eligibility.set(id, 'pending');
    unasked.push(id);
  }
  /**
   * Asks the app server about `ids`: all of them in one `productIds` request, or one product (`productId`), the only
   * form an app server before version 10 answers. It answers `productIds` 404 like an unknown route, so from then on
   * this page asks one product at a time, as version 9 did; reverting the app server keeps Customize.
   */
  function ask(ids: readonly string[]) {
    const batch = !singleEligibility;
    void fetch(
      `${proxy}/v1/eligibility?${batch ? `productIds=${ids.join(',')}` : `productId=${encodeURIComponent(ids[0] ?? '')}`}`,
      { credentials: 'same-origin', cache: 'no-store', signal: abort.signal },
    )
      .then(async (response) => {
        if (disposed) return;
        if (batch && response.status === 404) {
          singleEligibility = true;
          for (const id of ids) ask([id]);
          return;
        }
        // Ordinary products are answered `configured: false`; 404 is an unknown shop or proxy route, which no
        // retry fixes either. Unknown/outage never downgrades a known required product to ordinary.
        const value: unknown = response.ok ? await response.json() : undefined;
        const answers: unknown = batch ? (value as { products?: unknown } | undefined)?.products : [value];
        for (const id of ids) {
          const answer = Array.isArray(answers) ? answers.find((value) => value?.productId === id) : undefined;
          eligibility.set(
            id,
            response.status === 404 ? false : typeof answer?.configured === 'boolean' ? answer.configured : 'failed',
          );
        }
        schedule();
      })
      .catch(() => {
        if (!disposed) for (const id of ids) eligibility.set(id, 'failed');
      });
  }
  /** One request for the products a scan found (a collection page's cards), at most `eligibilityBatch` each. */
  function askUnasked() {
    const ids = unasked;
    unasked = [];
    const size = singleEligibility ? 1 : eligibilityBatch;
    for (let start = 0; start < ids.length; start += size) ask(ids.slice(start, start + size));
  }
  function scan() {
    if (disposed) return;
    queued = false;
    if (scanFrame !== undefined) cancelAnimationFrame(scanFrame);
    scanFrame = undefined;
    if (!scannedThisFrame) {
      scannedThisFrame = true;
      requestAnimationFrame(() => {
        scannedThisFrame = false;
      });
    }
    observer.disconnect();
    const roots = new Set<HTMLElement>();
    const eligible: HTMLElement[] = [];
    // Products found before a throw are still asked about, so none stays `pending` and blocks later scans.
    try {
      for (const form of document.querySelectorAll<HTMLFormElement>('form[action]')) {
        let url: URL;
        try {
          url = new URL(form.action, location.href);
        } catch {
          continue;
        }
        if (url.origin !== location.origin || !/\/(?:[A-Za-z0-9_-]+\/)*cart\/add(?:\.js)?\/?$/.test(url.pathname))
          continue;
        roots.add(form.closest<HTMLElement>('quick-add-component[data-product-id]') ?? form);
      }
      for (const quick of document.querySelectorAll<HTMLElement>(
        'quick-add-component[data-product-id],sticky-add-to-cart[data-product-id]',
      ))
        roots.add(quick);
      for (const [root, placement] of placements) {
        if (!root.isConnected || productId(root) !== placement.productId || !roots.has(root)) restore(root, placement);
      }
      for (const root of roots) {
        const id = productId(root);
        if (!id) continue;
        lookup(id);
        if (eligibility.get(id) !== true) continue;
        eligible.push(root);
        const manual = manualPlacement(root, id);
        if (host.getAttribute('auto-placement') === 'false' && !manual) continue;
        const controls = [
          ...root.querySelectorAll<HTMLElement>(
            'button[name="add"],button[type="submit"],.sticky-add-to-cart__button,.shopify-payment-button,shopify-accelerated-checkout',
          ),
        ].filter((control) => !control.closest('insignia-buyer'));
        const primary = controls.find((control): control is HTMLButtonElement => control instanceof HTMLButtonElement);
        if (!primary) continue;
        let placement = placements.get(root);
        if (!placement) {
          placement = { productId: id, hidden: new Map() };
          placements.set(root, placement);
        }
        for (const control of controls) {
          if (!placement.hidden.has(control))
            placement.hidden.set(control, {
              display: control.style.getPropertyValue('display'),
              priority: control.style.getPropertyPriority('display'),
            });
          control.style.setProperty('display', 'none', 'important');
        }
        if (manual) {
          placement.manual = manual;
          removeBuyer(placement);
        } else if (!placement.buyer?.isConnected) {
          removeBuyer(placement);
          placement.manual = undefined;
          const buyer = document.createElement('insignia-buyer');
          buyer.setAttribute('data-insignia-auto', '');
          buyer.setAttribute('product-id', id);
          for (const key of ['unavailable-variant-ids', 'variant-ids']) {
            const value = id === mainId ? host.getAttribute(key) : null;
            if (value) buyer.setAttribute(key, value);
          }
          const soldOut = id === mainId ? host.getAttribute('sold-out') : null;
          if (soldOut !== null) {
            buyer.setAttribute('sold-out', soldOut);
            // A sticky bar is one row: keep the copy disabled but leave the visible reason to the main button.
            if (root.matches('sticky-add-to-cart')) buyer.setAttribute('sold-out-quiet', '');
          }
          for (const key of contextAttributes) {
            const value = host.getAttribute(key);
            if (value) buyer.setAttribute(key, value);
          }
          const button = document.createElement('button');
          button.type = 'button';
          button.slot = 'trigger';
          // Copy presentation, never theme refs, handlers, names, IDs or cart authority.
          button.className = primary.className;
          button.classList.remove('loading');
          styleThemeTrigger(button, host);
          button.textContent = host.getAttribute('trigger-label') || 'Customize';
          const icon = decorativeThemeIcon(primary);
          if (icon) button.prepend(icon);
          else if (root.matches('quick-add-component,sticky-add-to-cart')) {
            button.style.width = 'auto';
            button.style.minWidth = 'max-content';
          }
          buyer.append(button);
          // Some themes slide the sticky bar out of view while its controls stay focusable.
          if (root.matches('sticky-add-to-cart')) {
            button.tabIndex = -1;
            stickyVisibility.observe(button);
          }
          primary.before(buyer);
          placement.buyer = buyer;
        }
        const styleHost = placement.buyer ? host : placement.manual;
        const trigger = (placement.buyer ?? placement.manual)?.querySelector<HTMLButtonElement>(
          'button[slot="trigger"]',
        );
        if (trigger && styleHost) {
          if (!interactionTriggers.has(trigger)) {
            for (const event of ['pointerenter', 'pointerleave', 'pointerdown', 'pointerup', 'focus', 'blur'])
              trigger.addEventListener(event, scheduleInteraction, { signal: abort.signal });
            interactionTriggers.add(trigger);
          }
          triggerPresentation.set(trigger, { primary, host: styleHost });
          inheritThemePresentation(trigger, primary, styleHost);
          styleThemeTrigger(trigger, styleHost);
        }
      }
    } finally {
      // Even after a throw (a theme quirk): the products found are asked about and the page is watched again.
      askUnasked();
      eligibleRoots = eligible;
      manualBuyers = [
        ...document.querySelectorAll<HTMLElement>('insignia-buyer:not([data-insignia-auto]):not([repair])'),
      ];
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-product-id', 'value', 'style', 'class', 'hidden', 'inert', 'open'],
      });
    }
  }
  const observer = new MutationObserver(mutated);
  // A theme's breakpoint changes the native button's presentation; follow it at most every 100 ms while resizing.
  const resize = () => {
    if (disposed || resizeTimer !== undefined) return;
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      scheduleFrame();
    }, 100);
  };
  const retryFailedLookups = () => {
    for (const [id, state] of eligibility) if (state === 'failed') eligibility.delete(id);
    schedule();
  };
  const preventPlainSubmission = (event: Event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const root = form.closest<HTMLElement>('quick-add-component[data-product-id]') ?? form;
    const placement = placements.get(root);
    if (!placement) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const buyer = placement.buyer ?? placement.manual;
    buyer?.querySelector<HTMLButtonElement>('button[slot="trigger"]')?.click();
  };
  document.addEventListener('submit', preventPlainSubmission, true);
  document.addEventListener('shopify:section:load', retryFailedLookups);
  document.addEventListener('change', schedule);
  window.addEventListener('online', retryFailedLookups);
  window.addEventListener('resize', resize);
  scan();
  return () => {
    disposed = true;
    if (interactionFrame !== undefined) cancelAnimationFrame(interactionFrame);
    if (scanFrame !== undefined) cancelAnimationFrame(scanFrame);
    clearTimeout(resizeTimer);
    abort.abort();
    observer.disconnect();
    stickyVisibility.disconnect();
    document.removeEventListener('submit', preventPlainSubmission, true);
    document.removeEventListener('shopify:section:load', retryFailedLookups);
    document.removeEventListener('change', schedule);
    window.removeEventListener('online', retryFailedLookups);
    window.removeEventListener('resize', resize);
    for (const [root, placement] of placements) restore(root, placement);
  };
}
