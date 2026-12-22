/**
 * The browser's Back button closes an open Designer instead of leaving the page. While a Designer (or its loader) is
 * shown the page holds one extra history entry with the same URL; Back takes it off, and the Designer then gets the
 * same close request as from its close control. Closing any other way takes the entry off again, so the next Back
 * leaves the page as usual.
 */
// element.tsx reads the same key: a page reloaded, or opened again, on this entry steps back from it.
const KEY = 'insigniaDesigner';
/** How long to wait for the browser to take the entry off: a theme's iframe can take the step back instead of the page. */
const REMOVAL_LIMIT_MS = 500;

/** Shown modals, the topmost last, with their close request. */
const owners = new Map<object, () => void>();
let held = false;
/** `history.back()` was called here; its popstate is not the buyer's. */
let removing = false;
let removal: ReturnType<typeof setTimeout> | undefined;
let navigation: (() => void) | undefined;
let release: ReturnType<typeof setTimeout> | undefined;
/** The URL of the page's own entry, and `history.length` just after adding the extra one. */
let page = '';
let length = 0;
/** A theme may write its URL or state late (Dawn: `?variant=` after a fetch) and so onto the extra entry. */
let latest: { url: string; state: unknown } | undefined;
let watch: ReturnType<typeof setInterval> | undefined;
/** No browser reports `replaceState` everywhere, so while the entry is held it is read this often. */
const WATCH_MS = 200;

const isEntry = (state: unknown): state is Record<string, unknown> =>
  !!state && typeof state === 'object' && KEY in state;

function themeState({ [KEY]: _, ...own }: Record<string, unknown>) {
  return Object.keys(own).length ? own : null;
}

function push() {
  try {
    page = location.href;
    // The theme's own state is kept: some themes read history.state outside popstate.
    const state: unknown = history.state;
    history.pushState({ ...(state && typeof state === 'object' ? state : {}), [KEY]: true }, '');
    length = history.length;
    held = true;
    clearInterval(watch);
    watch = setInterval(note, WATCH_MS);
  } catch {
    // Safari refuses many entries in a short time: Back then leaves the page, as without this entry.
    held = false;
  }
}
/** Remembers what the theme wrote on the extra entry, and marks the entry again when that wiped the mark. */
function note() {
  // A longer history: the theme added an entry of its own on top.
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
    // Safari's limit again: the next reading tries once more.
  }
}
/** Back on the page's own entry: it takes over what the theme wrote on the extra one. */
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
  // The theme changed the history itself in the meantime: its entries are not ours to leave.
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
  // An iframe took the step: this entry stays, as an ordinary one of the page.
  if (isEntry(state)) latest ??= { url: location.href, state: themeState(state) };
  carryOver();
  navigation?.();
}

// The page did not change, so its theme need not hear of this entry. A theme listener can still run first (Chromium
// calls window listeners in the order they were added); it then gets its own state at an unchanged URL.
window.addEventListener(
  'popstate',
  (event) => {
    if (removing) {
      event.stopImmediatePropagation();
      removed();
      // Another modal took over meanwhile (a retry).
      if (owners.size) push();
      return;
    }
    if (isEntry(event.state)) {
      // Forward to the entry of a Designer that has closed: there is nothing there.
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
    // The Designer may ask about an unsaved design and stay open, so Back must keep working for it.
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
/** Waits a task, so handing over from the loader to the Designer, or navigating, needs no second entry. */
export function releaseBackEntry(owner: object) {
  owners.delete(owner);
  clearTimeout(release);
  release = setTimeout(() => {
    if (held && !owners.size) remove();
  });
}
/** Goes to another page from the page's own entry, so Back from there returns to the page and not to a closed Designer. */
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
