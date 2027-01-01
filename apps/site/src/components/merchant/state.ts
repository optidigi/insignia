import { useState } from 'preact/hooks';
import { report } from '../../statistics/report';
import type { Translate } from '../navigation';
import { type Placement, ready, type Setup, startOf, storeOf } from './model';

export type Editor = ReturnType<typeof useEditor>;

/** The setup with its history, what is saved and published, and what is selected. */
export function useEditor(t: Translate) {
  const [{ history, index, step: last }, change] = useState(() => ({ history: [startOf(t)], index: 0, step: '' }));
  const now = history[index];
  const [saved, setSaved] = useState(now);
  const [published, setPublished] = useState<Setup>();
  const [selected, select] = useState<string | undefined>(() => now.placements[0].id);
  /** The size with sample artwork in it. */
  const [sample, setSample] = useState<number>();
  const [color, setColor] = useState(0);
  const same = (other?: Setup) => JSON.stringify(other) === JSON.stringify(now);
  const place = now.placements.findIndex(({ id }) => id === selected);
  const placement = now.placements[place] as Placement | undefined;
  /** Changes with the same step, like one drag, are undone together. */
  const set = (setup: Setup, step = '') => {
    report('site_editor_reached', { step: 'changed' });
    const kept = history.slice(0, step && step === last ? index : index + 1);
    change({ history: [...kept, setup], index: kept.length, step });
  };
  const endStep = () => change((state) => (state.step ? { ...state, step: '' } : state));
  const save = () => {
    report('site_editor_reached', { step: 'saved' });
    setSaved(now);
    endStep();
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
    save,
    endStep,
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
          save();
          setPublished(now);
          report('site_editor_reached', { step: 'published' });
        },
    /** Why there is nothing to preview, in the app's words. */
    refusal: !now.view.trim()
      ? t(
          'Name each product view before you preview.',
          'Geef elk productaanzicht een naam voordat je het voorbeeld opent.',
        )
      : !now.placements.some(ready)
        ? t(
            'Complete at least one artwork placement with a valid price before you preview.',
            'Configureer ten minste één decoratieplek met een geldige prijs voordat je het voorbeeld opent.',
          )
        : undefined,
    store: () => storeOf(now, selected, color, t),
  };
}
export type Part = { t: Translate; editor: Editor };
export type Selected = Part & { placement: Placement };
