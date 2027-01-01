import type { Print } from '@insignia/designer';
import type { lowResolution } from '@insignia/visualizer/fit';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  clampArtworkCenter,
  type PositionGeometry,
  printWidthPercentForArtwork,
  resolvePrintCenter,
} from '../../../../frontend/designer/src/position-geometry';
import { report } from '../statistics/report';
// Vite builds these apart from the page, as two files with hashed names.
import designerStyle from '../styles/designer-frame.css?url';
import { Button } from './button';
import type { Host, Placed, Shown } from './designer';
import designerScript from './designer?worker&url';
import type { Translate } from './navigation';
import { I } from './navigation';
import { type Art, methods, position, positionOf, productName, samples, shirts } from './product';

type Point = { x: number; y: number };
/** The order on the page: the shown design, or what the Designer added to the cart. */
type DemoOrder = {
  placed: (Placed & { warn: ReturnType<typeof lowResolution> })[];
  color: number;
  lines: string[];
  count: number;
  total?: string;
};
type DemoData = Shown & { colorName: string; dimension: string; order: DemoOrder };
export type Panel = 'designer' | 'sheet';
export type SectionProps = { t: Translate; data: DemoData; open: (panel: Panel, event?: MouseEvent) => void };
export type EditorProps = { t: Translate; moved: boolean; change: (next: Print, moved?: boolean) => void };
export const photos = [{ position, imageAspectRatio: 1 }];
export const arrows: Record<string, [across: number, down: number] | undefined> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};
export const ratio = (a: Art) => a.width / a.height;
function mockup(art: Art, print: Print, place: PositionGeometry = positionOf(print)) {
  const { x, y } = resolvePrintCenter(place, print);
  const width = printWidthPercentForArtwork(place, print.size, ratio(art), 1);
  return { left: x + '%', top: y + '%', width: width + '%', height: width / ratio(art) + '%' };
}
export function Shirt({
  art,
  print,
  color,
  placed = [{ art, print }],
  interactive,
  next,
  place,
  children,
}: Shown & {
  placed?: Placed[];
  interactive?: EditorProps;
  next?: Placed;
  place?: PositionGeometry;
  children?: ComponentChildren;
}) {
  const drag = useRef<{
    id: number;
    print: Print;
    moved: boolean;
    dragging?: boolean;
    center: Point;
    x: number;
    y: number;
    width: number;
  } | null>(null);
  const center = resolvePrintCenter(position, print);
  function move({ x, y }: Point) {
    const point = clampArtworkCenter({ x, y }, photos, print.size, ratio(art));
    if (point) interactive?.change({ ...print, position: point });
  }
  function sample(e: PointerEvent) {
    const start = drag.current;
    if (start?.id !== e.pointerId) return;
    // Until a finger clearly moves sideways it may be scrolling the page, and moving the logo redraws the whole hero.
    const across = Math.abs(e.clientX - start.x);
    if (e.pointerType === 'touch' && !start.dragging && across < Math.max(8, Math.abs(e.clientY - start.y))) return;
    start.dragging = true;
    move({
      x: start.center.x + (100 * (e.clientX - start.x)) / start.width,
      y: start.center.y + (100 * (e.clientY - start.y)) / start.width,
    });
  }
  function cancel() {
    if (drag.current?.dragging) interactive?.change(drag.current.print, drag.current.moved);
    drag.current = null;
  }
  function keys(e: KeyboardEvent) {
    const step = arrows[e.key];
    if (e.key === 'Escape') cancel();
    if (!step) return;
    e.preventDefault();
    const amount = e.shiftKey ? 4.5 : 1.5;
    move({ x: center.x + step[0] * amount, y: center.y + step[1] * amount });
  }
  const image = <img src={art.url} alt="" draggable={false} />;
  return (
    <div
      class="tee"
      onPointerUp={(e) => {
        if (
          !interactive ||
          e.button !== 0 ||
          !e.isPrimary ||
          (e.target instanceof Element && e.target.closest('button'))
        )
          return;
        const box = e.currentTarget.getBoundingClientRect();
        move({ x: (100 * (e.clientX - box.left)) / box.width, y: (100 * (e.clientY - box.top)) / box.height });
      }}
    >
      <img class="blank" src={shirts[color]} alt="" draggable={false} />
      {interactive ? (
        <>
          <div class="bounds" />
          <button
            type="button"
            class="print"
            aria-label={
              interactive.moved
                ? interactive.t('Move artwork', 'Verplaats ontwerp')
                : interactive.t('Drag me · Move artwork', 'Sleep mij · Verplaats ontwerp')
            }
            aria-describedby="hint"
            style={mockup(art, print)}
            onKeyDown={keys}
            onPointerDown={(e) => {
              if (e.button !== 0 || !e.isPrimary) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = {
                id: e.pointerId,
                print,
                moved: interactive.moved,
                x: e.clientX,
                y: e.clientY,
                center,
                width: e.currentTarget.parentElement!.getBoundingClientRect().width,
              };
            }}
            onPointerMove={sample}
            onPointerUp={(e) => {
              sample(e);
              drag.current = null;
            }}
            onPointerCancel={cancel}
            onClick={(e) => {
              if (!e.detail) move(position);
            }}
          >
            {image}
            {!interactive.moved && (
              <span class="cursor">
                <svg aria-hidden="true" width="29" height="29" viewBox="0 0 29 29">
                  <path
                    d="M2 2 25 13 15 16 11 27Z"
                    fill="#121d3b"
                    stroke="white"
                    stroke-width="2"
                    stroke-linejoin="round"
                  />
                </svg>
                {interactive.t('Drag me', 'Sleep mij')}
              </span>
            )}
          </button>
        </>
      ) : (
        <>
          {placed.map((entry) => (
            <div class="print" key={entry.print.id + entry.art.url} style={mockup(entry.art, entry.print, place)}>
              <img src={entry.art.url} alt="" draggable={false} />
            </div>
          ))}
          {next && (
            <div class="print arriving" key={next.art.url} style={mockup(next.art, next.print)}>
              <img src={next.art.url} alt="" draggable={false} />
            </div>
          )}
        </>
      )}
      {children}
    </div>
  );
}
/** Back closes the window instead of leaving the page. */
export function useBackEntry(active: boolean, close: () => void) {
  useEffect(() => {
    if (!active) return;
    const owner = {};
    const backEntry = import('../../../../frontend/designer/src/back-entry');
    let left = false;
    void backEntry.then(({ holdBackEntry }) => {
      if (!left) holdBackEntry(owner, close);
    });
    return () => {
      left = true;
      void backEntry.then(({ releaseBackEntry }) => releaseBackEntry(owner));
    };
  }, [active]);
}
/** Stays loaded behind the page, like in a store, so that a second visit finds what was entered. */
export function Viewer({
  active,
  keyboard,
  theme,
  shown,
  requestClose,
  ...host
}: Host & {
  active: boolean;
  keyboard: boolean;
  theme: string;
  shown: Shown;
  requestClose: { current: () => void };
}) {
  const { t, close } = host;
  const [state, setState] = useState<'opening' | 'open' | 'failed'>('opening');
  const designer = useRef<ReturnType<Window['startDesigner']>>(undefined);
  useEffect(() => {
    if (active && state === 'open') designer.current?.show(keyboard);
  }, [active, state]);
  useBackEntry(active, () => requestClose.current());
  return (
    <>
      {state !== 'failed' && (
        <iframe
          title="Insignia Designer"
          hidden={!active}
          // Its own language and theme buttons work, but this site keeps only the choice made on the page.
          srcDoc={`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><script>
const kept = { 'insignia-theme': '${theme}' };
Object.defineProperty(window, 'localStorage', { value: {
  getItem: (key) => kept[key] ?? null,
  setItem(key, value) { kept[key] = value },
  removeItem(key) { delete kept[key] },
} });
</script><link rel="stylesheet" href="${designerStyle}"><div id="root"></div><script type="module" src="${designerScript}"></script>`}
          onLoad={(e) => {
            try {
              designer.current = e.currentTarget.contentWindow!.startDesigner({ ...shown, ...host });
              requestClose.current = designer.current.requestClose;
              setState('open');
            } catch (error) {
              console.error(error);
              setState('failed');
              report('site_demo_failed', { demo: 'designer' });
            }
          }}
        />
      )}
      {state !== 'open' && (
        <div class="opening">
          <header>
            <strong>{t(...productName)}</strong>
            <button type="button" onClick={close}>
              {t('Close', 'Sluiten')}
            </button>
          </header>
          <p role={state === 'failed' ? 'alert' : 'status'}>
            {state === 'failed'
              ? t('Could not open the preview.', 'Het voorbeeld kan niet worden geopend.')
              : t('Opening Designer…', 'Designer openen…')}
          </p>
        </div>
      )}
    </>
  );
}
export function Sheet({ data, t, close }: { data: DemoData; t: Translate; close: () => void }) {
  const { dimension, order } = data;
  const rows = order.placed.flatMap(({ print }) => {
    const place = positionOf(print);
    const name = t(...place.name);
    const method = t(...methods.find(({ id }) => id === print.method)!.label);
    const size = place.dimensions[print.size] + ' cm';
    return order.total
      ? [[name, `${method} · ${size}`]]
      : [
          [t('Position', 'Positie'), name],
          [t('Method', 'Methode'), method],
          [t('Decoration size', 'Decoratieformaat'), size],
        ];
  });
  if (order.placed.some(({ print }) => print.id === position.id))
    rows.push([t('Artwork size', 'Formaat ontwerp'), dimension]);
  const files = order.placed.filter(({ art }, i) => order.placed.findIndex((other) => other.art.url === art.url) === i);
  return (
    <>
      <button type="button" class="dismiss" onClick={close} aria-label={t('Close', 'Sluiten')}>
        <I n="close" />
      </button>
      <div class="handoff">
        <div class="originals">
          {files.map(({ art }) => (
            <div class="original" key={art.url}>
              <div class="file">
                <img src={art.url} alt="" />
              </div>
              <h3>{t('Original artwork', 'Origineel ontwerpbestand')}</h3>
              <span>{art.name}</span>
              <Button download={art.name} href={art.url === samples[0].url ? '/assets/sun.png' : art.url}>
                <I n="download" />
                {t('Download original', 'Origineel downloaden')}
              </Button>
            </div>
          ))}
        </div>
        <div class="paper">
          <div class="paperhead">
            <I n="files" />
            {t('Sample production sheet', 'Voorbeeld van een productieblad')}
          </div>
          <h2>{t(...productName)}</h2>
          <p>
            {order.lines.join(' / ')} · {order.count}{' '}
            {order.count === 1 ? t('item', 'artikel') : t('items', 'artikelen')}
          </p>
          <Shirt {...data} {...order} />
          <dl>
            {rows.map(([dt, dd]) => (
              <div>
                <dt>{dt}</dt>
                <dd>{dd}</dd>
              </div>
            ))}
          </dl>
          {order.placed.map(
            ({ print, warn }) =>
              warn && (
                <p class="warning">
                  {order.placed.length > 1 && t(...positionOf(print).name) + ': '}
                  {t(
                    'Low resolution. For a sharp print, use at least ',
                    'Lage resolutie. Gebruik voor een scherp resultaat minimaal ',
                  )}
                  {warn.width} × {warn.height} px.
                </p>
              ),
          )}
        </div>
      </div>
    </>
  );
}
