/**
 * The browser's Back button closes an open Designer instead of leaving the page. While a Designer (or its loader) is
 * shown the page holds one extra history entry with the same URL; Back takes it off, and the Designer then gets the
 * same close request as from its close control. Closing any other way takes the entry off again, so the next Back
 * leaves the page as usual.
 */
// element.tsx reads the same key: a page reloaded, or opened again, on this entry steps back from it.
const KEY = 'insigniaDesigner';
/** How long navigation waits for the browser to take the entry off. */
const REMOVAL_LIMIT_MS = 500;

/** Shown modals, the topmost last, with their close request. */
const owners = new Map<object, () => void>();
let held = false;
/** `history.back()` was called here; its popstate is not the buyer's. */
let removing = false;
let navigation: (() => void) | undefined;
let release: ReturnType<typeof setTimeout> | undefined;
let page = '';

const isEntry = (state: unknown) => !!state && typeof state === 'object' && KEY in state;

function push() {
  try {
    page = location.href;
    // The theme's own state is kept: some themes read history.state outside popstate.
    const state: unknown = history.state;
    history.pushState({ ...(state && typeof state === 'object' ? state : {}), [KEY]: true }, '');
    held = true;
  } catch {
    // Safari refuses many entries in a short time: Back then leaves the page, as without this entry.
    held = false;
  }
}
function remove() {
  held = false;
  // The theme changed the history itself in the meantime: its entries are not ours to leave.
  if (!isEntry(history.state)) return;
  removing = true;
  history.back();
}

// The page did not change, so its theme need not hear of this entry. A theme listener can still run first (Chromium
// calls window listeners in the order they were added); it then gets its own state at an unchanged URL.
window.addEventListener(
  'popstate',
  (event) => {
    if (removing) {
      event.stopImmediatePropagation();
      removing = false;
      if (navigation) navigation();
      // Another modal took over meanwhile (a retry).
      else if (owners.size) push();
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
  const timer = setTimeout(() => navigation?.(), REMOVAL_LIMIT_MS);
  navigation = () => {
    clearTimeout(timer);
    navigation = undefined;
    location.assign(url);
  };
}
