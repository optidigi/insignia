/**
 * Back closes an open Designer instead of leaving the page, through one extra history entry with
 * the same URL.
 */
// The storefront's element.tsx and the marketing site's HomePage.astro read the same key.
const KEY = 'insigniaDesigner';
/** A theme's iframe can take the step back instead of the page. */
const REMOVAL_LIMIT_MS = 500;

const owners = new Map<object, () => void>();
let held = false;
/** `history.back()` was called here; its popstate is not the buyer's. */
let removing = false;
let removal: ReturnType<typeof setTimeout> | undefined;
let navigation: (() => void) | undefined;
let release: ReturnType<typeof setTimeout> | undefined;
let page = '';
let length = 0;
/** A theme may write its URL late (Dawn: `?variant=` after a fetch), onto the extra entry. */
let latest: { url: string; state: unknown } | undefined;
let watch: ReturnType<typeof setInterval> | undefined;
/** No browser reports `replaceState`, so the held entry is polled. */
const WATCH_MS = 200;

const isEntry = (state: unknown): state is Record<string, unknown> =>
  !!state && typeof state === 'object' && KEY in state;

function themeState({ [KEY]: _, ...own }: Record<string, unknown>) {
  return Object.keys(own).length ? own : null;
}

function push() {
  try {
    page = location.href;
    // Some themes read history.state outside popstate.
    const state: unknown = history.state;
    history.pushState({ ...(state && typeof state === 'object' ? state : {}), [KEY]: true }, '');
    length = history.length;
    held = true;
    clearInterval(watch);
    watch = setInterval(note, WATCH_MS);
  } catch {
    // Safari refuses many entries in a short time: Back then leaves the page.
    held = false;
  }
}
function note() {
  // The theme added an entry of its own on top.
  if (!held || history.length !== length) return;
  const state: unknown = history.state;
  if (isEntry(state)) {
    if (location.href !== (latest?.url ?? page)) latest = { url: location.href, state: themeState(state) };
    return;
  }
  latest = { url: location.href, state };
  try {
    history.replaceState({ ...(state && typeof state === 'object' ? state : {}), [KEY]: true }, '');
  } catch {
    // Safari's limit again: the next reading retries.
  }
}
function carryOver() {
  clearInterval(watch);
  try {
    if (latest && location.href === page) history.replaceState(latest.state, '', latest.url);
  } catch {
    // Safari's limit: the page keeps its earlier URL.
  }
  latest = undefined;
}
function remove() {
  note();
  held = false;
  // The theme changed the history itself: its entries are not ours to leave.
  if (!isEntry(history.state)) {
    clearInterval(watch);
    latest = undefined;
    return;
  }
  removing = true;
  removal = setTimeout(removed, REMOVAL_LIMIT_MS);
  history.back();
}
function removed() {
  clearTimeout(removal);
  removing = false;
  const state: unknown = history.state;
  // An iframe took the step: this entry stays as an ordinary one of the page.
  if (isEntry(state)) latest ??= { url: location.href, state: themeState(state) };
  carryOver();
  navigation?.();
}

// Keep the theme from hearing of this entry. Chromium calls window listeners in the order added, so
// a theme's may still run first.
window.addEventListener(
  'popstate',
  (event) => {
    if (removing) {
      event.stopImmediatePropagation();
      removed();
      if (owners.size) push();
      return;
    }
    if (isEntry(event.state)) {
      if (!held) {
        event.stopImmediatePropagation();
        if (owners.size) held = true;
        else remove();
      }
      return;
    }
    if (!held) return;
    held = false;
    if (location.href === page) event.stopImmediatePropagation();
    carryOver();
    const close = [...owners.values()].at(-1);
    if (!close) return;
    // The Designer may ask about an unsaved design and stay open.
    push();
    close();
  },
  true,
);

export function holdBackEntry(owner: object, close: () => void) {
  owners.set(owner, close);
  clearTimeout(release);
  if (!held && !removing) push();
}
/** Waits a task, so handing over from the loader needs no second entry. */
export function releaseBackEntry(owner: object) {
  owners.delete(owner);
  clearTimeout(release);
  release = setTimeout(() => {
    if (held && !owners.size) remove();
  });
}
/** Leaves from the page's own entry, so Back returns to the page and not to a closed Designer. */
export function leaveDesigner(url: string) {
  clearTimeout(release);
  if (held) remove();
  if (!removing) {
    location.assign(url);
    return;
  }
  navigation = () => {
    navigation = undefined;
    location.assign(url);
  };
}
