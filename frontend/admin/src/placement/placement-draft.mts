import { useRef, useState } from 'preact/hooks';

export type PlacementDraft<T> = {
  current: T;
  saved: T;
  past: readonly T[];
  future: readonly T[];
  step: number | null;
};

export type PlacementDraftEvent<T> =
  | { type: 'edited'; next: T; step?: number | null }
  | { type: 'adopted'; confirmed: T }
  | { type: 'saved'; saved: T }
  | { type: 'discarded' }
  | { type: 'undone' }
  | { type: 'redone' };

const historyLimit = 50;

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
  // The step is back where it started (e.g. the browser's own undo): nothing left to undo.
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

/** One handler can change the draft several times before a render: read `latestDraft()` there. */
export function usePlacementDraft<T>(initial: () => T) {
  const [draft, render] = useState(() => createPlacementDraft(initial()));
  const latest = useRef(draft);
  const steps = useRef(0);
  const openStep = useRef<number | null>(null);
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
    startUndoStep: () => {
      openStep.current ??= ++steps.current;
    },
    endUndoStep: () => {
      openStep.current = null;
    },
  };
}
