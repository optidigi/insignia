import { useEffect, useRef, useState } from 'preact/hooks';

/**
 * Lets the browser's Back button close what is open inside a page (a dialog, a step, a sub-screen) before it leaves
 * the page. The page holds one history entry with the same URL for each open place. Back takes one off and closes the
 * last place; closing a place any other way takes its entry off. In Shopify Admin these entries belong to the app's
 * frame: App Bridge passes on only a changed URL, so Shopify adds none of its own.
 */
const KEY = 'insigniaInnerPlaces';
/** Another frame can take the step back instead of this one; then no `popstate` comes here. */
const TRAVERSAL_LIMIT_MS = 500;

function heldEntries(): number {
  const state: unknown = history.state;
  const held = state && typeof state === 'object' && KEY in state ? state[KEY] : 0;
  return typeof held === 'number' ? held : 0;
}

/** `places`: how to close each open place, the last opened at the end. Returns what to call before the page navigates
 * away itself, so that no step back is still under way then. */
export function useInnerBack(places: readonly (() => void)[]): () => void {
  const open = useRef(places);
  open.current = places;
  const held = useRef(0);
  const traversal = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** While the page navigates away: how many places are still open. Null otherwise. */
  const leaving = useRef<number | null>(null);
  const [, checkAgain] = useState(0);

  function endTraversal() {
    if (traversal.current !== null) clearTimeout(traversal.current);
    traversal.current = null;
    held.current = heldEntries();
  }
  function goTo(entries: number) {
    traversal.current = setTimeout(endTraversal, TRAVERSAL_LIMIT_MS);
    history.go(entries - held.current);
  }
  function match() {
    if (traversal.current !== null) return;
    const wanted = open.current.length;
    if (leaving.current !== null && wanted <= leaving.current) {
      leaving.current = wanted;
      return;
    }
    // Something opened after all: the navigation did not happen, and the merchant works on.
    leaving.current = null;
    if (held.current > wanted) goTo(wanted);
    try {
      while (held.current < wanted) {
        const state: unknown = history.state;
        const entries = held.current + 1;
        history.pushState({ ...(state && typeof state === 'object' ? state : {}), [KEY]: entries }, '');
        held.current = entries;
      }
    } catch {
      // Safari refuses many entries in a short time: Back then leaves the page, as without these entries.
    }
  }
  useEffect(() => {
    // A page opened again on one of its own entries starts with nothing open: `match` steps back from it.
    held.current = heldEntries();
    const pop = () => {
      leaving.current = null;
      if (traversal.current !== null) {
        endTraversal();
        match();
        return;
      }
      const entries = heldEntries();
      const before = held.current;
      held.current = entries;
      if (entries < before) for (const close of open.current.slice(entries).reverse()) close();
      // Also after a place that stayed open, such as a running copy, and after Forward to a place that has closed.
      checkAgain((count) => count + 1);
    };
    window.addEventListener('popstate', pop);
    return () => {
      window.removeEventListener('popstate', pop);
      if (traversal.current !== null) clearTimeout(traversal.current);
    };
  }, []);
  useEffect(match);
  return () => {
    leaving.current = open.current.length;
  };
}
