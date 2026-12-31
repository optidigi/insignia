import { useState } from 'preact/hooks';
import type { Translate } from '../navigation';
import { complete, type Placement, type Setup, startOf, storeOf } from './model';

export type Editor = ReturnType<typeof useEditor>;

/** The setup with its history, what is saved and published, and what is selected. */
export function useEditor(t: Translate) {
  const [{ history, index, step: last }, change] = useState(() => ({ history: [startOf(t)], index: 0, step: '' }));
  const now = history[index];
  const [saved, setSaved] = useState(now);
  const [published, setPublished] = useState<Setup>();
  const [selected, select] = useState<string | undefined>(now.placements[0].id);
  /** The size with sample artwork in it. */
  const [sample, setSample] = useState<number>();
  const [color, setColor] = useState(0);
  const same = (other?: Setup) => JSON.stringify(other) === JSON.stringify(now);
  const place = now.placements.findIndex(({ id }) => id === selected);
  const placement = now.placements[place] as Placement | undefined;
  /** Changes with the same step, like one drag, are undone together. */
  const set = (setup: Setup, step = '') => {
    const kept = history.slice(0, step && step === last ? index : index + 1);
    change({ history: [...kept, setup], index: kept.length, step });
  };
  const go = (to: number) => {
    change({ history, index: to, step: '' });
    setSample(undefined);
  };
  return {
    setup: now,
    placement,
    place,
    sample: placement?.sizes[sample ?? -1] && sample,
    setSample,
    color,
    setColor,
    select(id?: string) {
      setSample(undefined);
      select(id);
    },
    set,
    patch: (part: Partial<Placement>, step = '') =>
      set(
        { ...now, placements: now.placements.map((entry) => (entry === placement ? { ...entry, ...part } : entry)) },
        step && selected + step,
      ),
    undo: index > 0 ? () => go(index - 1) : undefined,
    redo: index < history.length - 1 ? () => go(index + 1) : undefined,
    dirty: !same(saved),
    save: () => setSaved(now),
    discard: () => {
      set(saved);
      setSample(undefined);
    },
    status: !published
      ? t('Draft', 'Concept')
      : same(published)
        ? t('Published', 'Gepubliceerd')
        : t('Draft changes', 'Nieuw concept'),
    publish: same(published)
      ? undefined
      : () => {
          setSaved(now);
          setPublished(now);
        },
    store: now.placements.some(complete) ? () => storeOf(now, selected, color, t('Unnamed', 'Naamloos')) : undefined,
  };
}
export type Part = { t: Translate; editor: Editor };
export type Selected = Part & { placement: Placement };
