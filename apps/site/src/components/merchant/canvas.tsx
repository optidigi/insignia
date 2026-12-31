import { useRef } from 'preact/hooks';
import { arrows, type SectionProps, Shirt } from '../artwork';
import { colorNames } from '../product';
import { Icon } from './fields';
import { at, between, inside, movementArea, placeOf, type Rect, smallest } from './model';
import type { Part, Selected } from './state';

export const colors = ['#2563eb', '#0891b2', '#8b5cf6', '#ec4899', '#475569'];
let drags = 0;
/** Dragging with a mouse or finger, in percent of the photo. `apply` gets a name for the drag. */
function useDrag(now: Rect, apply: (from: Rect, across: number, down: number, step: string) => void, scrolls = false) {
  const held = useRef<{ id: number; x: number; y: number; width: number; from: Rect; moving: boolean } | null>(null);
  const release = () => {
    held.current = null;
  };
  return {
    onPointerDown(e: PointerEvent & { currentTarget: HTMLElement }) {
      if (e.button !== 0 || !e.isPrimary) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const { width } = e.currentTarget.closest('.tee')!.getBoundingClientRect();
      drags++;
      const moving = !scrolls || e.pointerType !== 'touch';
      held.current = { id: e.pointerId, x: e.clientX, y: e.clientY, width, from: now, moving };
    },
    onPointerMove(e: PointerEvent) {
      const grip = held.current;
      if (grip?.id !== e.pointerId) return;
      const [across, down] = [e.clientX - grip.x, e.clientY - grip.y];
      if (!across && !down) return;
      // Until a finger clearly moves sideways it may be scrolling the page.
      if (!grip.moving && Math.abs(across) < Math.max(8, Math.abs(down))) return;
      grip.moving = true;
      apply(grip.from, (100 * across) / grip.width, (100 * down) / grip.width, `drag ${drags}`);
    },
    onPointerUp: release,
    onPointerCancel: release,
  };
}
/** Edges snap to whole percents, like in the app. */
function resized(from: Rect, [side, end]: number[], across: number, down: number): Rect {
  const edges = (middle: number, size: number, edge: number, by: number) => {
    let [low, high] = [middle - size / 2, middle + size / 2];
    if (edge < 0) low = between(Math.round(low + by), 0, high - smallest);
    if (edge > 0) high = between(Math.round(high + by), low + smallest, 100);
    return [(low + high) / 2, high - low];
  };
  const [x, width] = edges(from.x, from.width, side, across);
  const [y, height] = edges(from.y, from.height, end, down);
  return { x, y, width, height };
}
const handles = [-1, 0, 1].flatMap((side) => [-1, 0, 1].map((end) => [side, end])).filter(([a, b]) => a || b);
function Handle({ edge, placement, editor }: { edge: number[] } & Omit<Selected, 't'>) {
  const drag = useDrag(placement.area, (from, across, down, step) =>
    editor.patch({ area: resized(from, edge, across, down) }, step),
  );
  const [side, end] = edge;
  return (
    <i
      class={side && end ? 'handle' : 'handle edge'}
      style={{
        left: `${50 + side * 50}%`,
        top: `${50 + end * 50}%`,
        '--side': side,
        '--end': end,
        cursor: side && end ? (side === end ? 'nwse-resize' : 'nesw-resize') : side ? 'ew-resize' : 'ns-resize',
      }}
      {...drag}
    />
  );
}
function Area({ t, placement, editor }: Selected) {
  const { area } = placement;
  const move = (from: Rect, across: number, down: number, step: string) => {
    const snap = (middle: number, size: number, by: number) => Math.round(middle - size / 2 + by) + size / 2;
    editor.patch(
      { area: inside({ ...from, x: snap(from.x, from.width, across), y: snap(from.y, from.height, down) }) },
      step,
    );
  };
  const drag = useDrag(area, move, true);
  return (
    <>
      {placement.movable && <div class="movement" style={at(movementArea(placement))} />}
      <div class="frame" style={{ ...at(area), '--color': colors[editor.place % colors.length] }}>
        <button
          type="button"
          class="grip"
          aria-label={`${t('Move artwork area', 'Ontwerpgebied verplaatsen')}: ${placement.name}`}
          onKeyDown={(e) => {
            const step = arrows[e.key];
            if (!step) return;
            e.preventDefault();
            const amount = e.shiftKey ? 5 : 1;
            move(area, step[0] * amount, step[1] * amount, 'keys');
          }}
          {...drag}
        />
        {handles.map((edge) => (
          <Handle key={`${edge}`} {...{ edge, placement, editor }} />
        ))}
      </div>
    </>
  );
}
export function Canvas({
  t,
  data,
  editor,
  images,
  hidden,
  hide,
}: Part & Pick<SectionProps, 'data'> & { images: () => void; hidden: boolean; hide: (hidden: boolean) => void }) {
  const { setup, placement, color, sample, select, setSample, setColor } = editor;
  const shown = { ...data, color };
  return (
    <div class="panel canvas">
      <div class="heading toolbar">
        <div>
          <button
            type="button"
            class="plain sides"
            aria-pressed={hidden}
            aria-label={
              hidden
                ? t('Show views and placements', 'Aanzichten en decoratieplekken weergeven')
                : t('Hide views and placements', 'Aanzichten en decoratieplekken verbergen')
            }
            onClick={() => hide(!hidden)}
          >
            <Icon n="panel" />
          </button>
          <button
            type="button"
            class="plain"
            disabled={!editor.undo}
            onClick={editor.undo}
            aria-label={t('Undo', 'Ongedaan maken')}
          >
            <Icon n="undo" />
          </button>
          <button
            type="button"
            class="plain"
            disabled={!editor.redo}
            onClick={editor.redo}
            aria-label={t('Redo', 'Opnieuw uitvoeren')}
          >
            <Icon n="redo" />
          </button>
          {placement ? (
            <button
              type="button"
              class="plain overview"
              aria-label={t(
                `Show all placements in ${setup.view}`,
                `Alle decoratieplekken in aanzicht ${setup.view} weergeven`,
              )}
              onClick={() => select()}
            >
              <Icon n="back" />
              <span>{setup.view}</span>
            </button>
          ) : (
            <b class="overview">{setup.view}</b>
          )}
          <span class="caption">
            {!placement
              ? t('All placements', 'Alle decoratieplekken')
              : sample === undefined
                ? placement.name
                : t('Sample artwork', 'Voorbeeldontwerp')}
          </span>
        </div>
        <div>
          <label class="choice">
            <span>{t('Color', 'Kleur')}</span>
            <select value={color} onChange={(e) => setColor(Number(e.currentTarget.value))}>
              {colorNames.map((name, i) => (
                <option key={name[0]} value={i}>
                  {t(...name)}
                </option>
              ))}
            </select>
            <Icon n="updown" />
          </label>
          <button
            type="button"
            class="plain images"
            aria-label={t('Variant images', 'Variantafbeeldingen')}
            onClick={images}
          >
            <Icon n="image" />
            <span>{t('Images', 'Afbeeldingen')}</span>
          </button>
          {placement && (
            <button
              type="button"
              class="soft"
              onClick={() => setSample(sample === undefined ? placement.sizes.length - 1 : undefined)}
            >
              <Icon n={sample === undefined ? 'view' : 'edit'} />
              <span>{sample === undefined ? t('Preview', 'Voorbeeld') : t('Exit preview', 'Voorbeeld sluiten')}</span>
            </button>
          )}
        </div>
      </div>
      <div class="board" tabIndex={-1}>
        {placement ? (
          <Shirt
            {...shown}
            placed={sample === undefined ? [] : undefined}
            print={{ id: placement.id, artworkId: '', size: sample ?? 0, method: '' }}
            place={placeOf(placement)}
          >
            {sample === undefined && <Area key={placement.id} {...{ t, placement, editor }} />}
          </Shirt>
        ) : (
          <Shirt {...shown} placed={[]}>
            {setup.placements.map(({ id, name, area }, i) => (
              <button
                type="button"
                key={id}
                class="frame all"
                style={{ ...at(area), '--color': colors[i % colors.length] }}
                aria-label={name}
                onClick={() => select(id)}
              />
            ))}
          </Shirt>
        )}
      </div>
    </div>
  );
}
