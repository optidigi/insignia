/** The product editor's draft: what it shows, what was last saved, and bounded undo/redo between immutable states. */
import { useRef, useState } from 'preact/hooks';

export type PlacementDraft<T> = {
  current: T;
  saved: T;
  past: readonly T[];
  future: readonly T[];
  /** The undo step the last edit belongs to; later edits of the same step join it. */
  step: number | null;
};

export type PlacementDraftEvent<T> =
  /** Edits with the same step share one undo step; an edit without one is its own. */
  | { type: 'edited'; next: T; step?: number | null }
  /** The server confirmed this state: shown and saved, and one undo step when it differs from what was shown. */
  | { type: 'adopted'; confirmed: T }
  /** What the next comparison and discard go by. The shown draft and its undo steps stay. */
  | { type: 'saved'; saved: T }
  | { type: 'discarded' }
  | { type: 'undone' }
  | { type: 'redone' };

const historyLimit = 50;

/** Compare immutable drafts without serializing unchanged image data on pointer updates. */
export function placementDraftEqual(first: unknown, second: unknown): boolean {
  if (Object.is(first, second)) return true;
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object') return false;
  if (Array.isArray(first) !== Array.isArray(second)) return false;
  const left = first as Record<string, unknown>;
  const right = second as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && placementDraftEqual(left[key], right[key]))
  );
}

export function createPlacementDraft<T>(initial: T): PlacementDraft<T> {
  return { current: initial, saved: initial, past: [], future: [], step: null };
}

function edited<T>(draft: PlacementDraft<T>, next: T, step: number | null): PlacementDraft<T> {
  const { current, past } = draft;
  if (placementDraftEqual(current, next)) return draft;
  const joins = step !== null && draft.step === step;
  // The step is back where it started, such as after the browser's own undo: it leaves nothing to undo.
  if (joins && placementDraftEqual(past.at(-1), next))
    return { ...draft, current: next, past: past.slice(0, -1), future: [], step: null };
  return {
    ...draft,
    current: next,
    past: joins ? past : [...past, current].slice(-historyLimit),
    future: [],
    step,
  };
}

/** Returns the same draft when nothing changed. */
export function placementDraftReducer<T>(draft: PlacementDraft<T>, event: PlacementDraftEvent<T>): PlacementDraft<T> {
  const { current, saved, past, future } = draft;
  switch (event.type) {
    case 'edited':
      return edited(draft, event.next, event.step ?? null);
    case 'adopted':
      return { ...edited(draft, event.confirmed, null), current: event.confirmed, saved: event.confirmed };
    case 'saved':
      return { ...draft, saved: event.saved };
    case 'discarded':
      return createPlacementDraft(saved);
    case 'undone':
      if (!past.length) return draft;
      return { current: past.at(-1)!, saved, past: past.slice(0, -1), future: [...future, current], step: null };
    case 'redone':
      if (!future.length) return draft;
      return { current: future.at(-1)!, saved, past: [...past, current], future: future.slice(0, -1), step: null };
  }
}

/**
 * Holds the draft for rendering and for event handlers: one handler can change it several times before the next
 * render, so handlers read `latestDraft()` and only rendering reads `draft`.
 */
export function usePlacementDraft<T>(initial: () => T) {
  const [draft, render] = useState(() => createPlacementDraft(initial()));
  const latest = useRef(draft);
  const steps = useRef(0);
  const openStep = useRef<number | null>(null);
  /** Returns false when the event changed nothing. */
  function changeDraft(event: PlacementDraftEvent<T>): boolean {
    const next = placementDraftReducer(latest.current, event);
    if (next === latest.current) return false;
    latest.current = next;
    render(next);
    return true;
  }
  return {
    draft,
    latestDraft: () => latest.current,
    changeDraft,
    editDraft: (next: T) => changeDraft({ type: 'edited', next, step: openStep.current }),
    /** Edits from here share one undo step until `endUndoStep`; an open step continues. */
    startUndoStep: () => {
      openStep.current ??= ++steps.current;
    },
    endUndoStep: () => {
      openStep.current = null;
    },
  };
}
