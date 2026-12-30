import type { Artwork, Print } from '@insignia/designer';
import type { lowResolution } from '@insignia/visualizer/fit';

import { useEffect, useRef, useState } from 'preact/hooks';
import {
  clampArtworkCenter,
  printWidthPercentForArtwork,
  resolvePrintCenter,
} from '../../../../frontend/designer/src/position-geometry';
// Vite builds these apart from the page, as two files with hashed names.
import designerStyle from '../styles/designer-frame.css?url';
import designerScript from './designer?worker&url';
import type { Translate } from './navigation';
import { I } from './navigation';

export type Art = Omit<Artwork, 'id'>;
type Point = { x: number; y: number };
type Mockup = { art: Art; print: Print; color: number };
type DemoData = Mockup & { colorName: string; dimension: string; warn: ReturnType<typeof lowResolution> };
export type Panel = 'designer' | 'sheet';
export type SectionProps = { t: Translate; data: DemoData; open: (panel: Panel, event?: MouseEvent) => void };
export type EditorProps = { t: Translate; moved: boolean; change: (next: Print, moved?: boolean) => void };
type ModalProps = { data: DemoData; t: Translate; close: () => void };
const shirt = '/assets/tee.webp';
const sun = '/assets/sun.webp';
const ridge = '/assets/ridge.svg';
const flower = '/assets/flower.svg';
export const samples: Art[] = [
  { url: sun, name: 'Sun Club.png', width: 1024, height: 1024, pixels: { width: 1024, height: 1024 } },
  { url: ridge, name: 'Ridgeline.svg', width: 240, height: 182 },
  { url: flower, name: 'Good Days.svg', width: 240, height: 222 },
];
export const colors = ['#ffffff', '#bcdaf7', '#fee5b0', '#9fcab9'];
export const initial: Print = { id: 'front', artworkId: 'custom', size: 2, method: 'print' };
export const position = {
  id: 'front',
  view: 'front',
  x: 50,
  y: 41,
  width: 16,
  maximumHeight: 16,
  movementArea: { x: 50, y: 49, width: 49, height: 62 },
  dimensions: [12, 20, 28],
  printAreasMm: [120, 200, 280].map((mm) => ({ width: mm, height: mm })),
  methodIds: ['print'],
  methodSizePrices: { print: [0, 0, 0] },
};
export const photos = [{ position, imageAspectRatio: 1 }];
export const ratio = (a: Art) => a.width / a.height;
function mockup(art: Art, print: Print) {
  const { x, y } = resolvePrintCenter(position, print);
  const width = printWidthPercentForArtwork(position, print.size, ratio(art), 1);
  return { left: x + '%', top: y + '%', width: width + '%', height: width / ratio(art) + '%' };
}
export function Shirt({ art, print, color, interactive, next }: Mockup & { interactive?: EditorProps; next?: Mockup }) {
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
    const step = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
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
      <img class="blank" src={shirt} alt="" draggable={false} />
      <div class="dye" style={{ backgroundColor: colors[color], maskImage: 'url(' + shirt + ')' }} />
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
          <div class="print" key={art.url} style={mockup(art, print)}>
            {image}
          </div>
          {next && (
            <div class="print arriving" key={next.art.url} style={mockup(next.art, next.print)}>
              <img src={next.art.url} alt="" draggable={false} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
async function coloredPhoto(color: number) {
  if (!color) return shirt;
  const image = new Image();
  image.src = shirt;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 960;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0);
  ctx.globalCompositeOperation = 'multiply';
  ctx.fillStyle = colors[color];
  ctx.fillRect(0, 0, 960, 960);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(image, 0, 0);
  return canvas.toDataURL('image/webp', 0.9);
}
export function Viewer({
  data,
  lang,
  theme,
  close,
  t,
  keyboard,
}: ModalProps & { lang: string; theme: string; keyboard: boolean }) {
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<'opening' | 'open' | 'failed'>('opening');
  const { art, print, color, colorName } = data;
  useEffect(() => {
    coloredPhoto(color)
      .then(setSrc)
      .catch(() => setState('failed'));
  }, []);
  const notice = state !== 'open' && (
    <div class="opening">
      <p role={state === 'failed' ? 'alert' : 'status'}>
        {state === 'failed'
          ? t('Could not open the preview.', 'Het voorbeeld kan niet worden geopend.')
          : t('Opening Designer…', 'Designer openen…')}
      </p>
      <button type="button" class="access" onClick={close}>
        {t('Close', 'Sluiten')}
      </button>
    </div>
  );
  if (!src || state === 'failed') return notice;
  const name = t('Classic T-shirt', 'Klassiek T-shirt');
  const config = {
    id: 'shirt',
    name,
    description: name,
    storeName: 'Insignia',
    productName: name,
    productDescription: name,
    basePrice: 0,
    currency: 'EUR',
    locale: lang,
    optionPresentation: {
      rowOption: { label: t('Colour', 'Kleur'), display: 'swatch' },
      columnOption: { label: t('Size', 'Maat') },
    },
    preview: 'photo',
    artworkOnly: true,
    maxQuantity: 1,
    artworkLater: false,
    sizes: [{ id: 'm', label: 'M' }],
    colors: [{ id: 'shirt', name: colorName, hex: colors[color], availableSizeIds: ['m'], images: { front: src } }],
    views: [{ id: 'front', label: t('Front', 'Voorkant') }],
    positions: [{ ...position, name: t('Centre front', 'Middenvoor') }],
    methods: [{ id: 'print', label: t('Screen print', 'Zeefdruk') }],
  };
  return (
    <>
      <iframe
        title="Insignia Designer"
        srcDoc={
          '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="' +
          designerStyle +
          '"><div id="root"></div><script type="module" src="' +
          designerScript +
          '"></script>'
        }
        onLoad={(e) => {
          try {
            e.currentTarget.contentWindow!.startPreview({
              config,
              artwork: { ...art, id: 'custom' },
              print,
              lang,
              theme,
              close,
              keyboard,
            });
            setState('open');
          } catch (error) {
            console.error(error);
            setState('failed');
          }
        }}
      />
      {notice}
    </>
  );
}
export function Sheet({ data, t, close }: ModalProps) {
  const { art, print, colorName, dimension, warn } = data;
  return (
    <>
      <button type="button" class="dismiss" onClick={close} aria-label={t('Close', 'Sluiten')}>
        <I n="close" />
      </button>
      <div class="handoff">
        <div class="original">
          <div class="file">
            <img src={art.url} alt="" />
          </div>
          <h3>{t('Original artwork', 'Origineel ontwerpbestand')}</h3>
          <span>{art.name}</span>
          <a class="access" download={art.name} href={art.url === sun ? '/assets/sun.png' : art.url}>
            <I n="download" />
            {t('Download original', 'Origineel downloaden')}
          </a>
        </div>
        <div class="paper">
          <div class="paperhead">
            <I n="files" />
            {t('Sample production sheet', 'Voorbeeld van een productieblad')}
          </div>
          <h2>{t('Classic T-shirt', 'Klassiek T-shirt')}</h2>
          <p>
            {colorName} · M · {t('1 item', '1 artikel')}
          </p>
          <Shirt {...data} />
          <dl>
            {[
              [t('Position', 'Positie'), t('Centre front', 'Middenvoor')],
              [t('Method', 'Methode'), t('Screen print', 'Zeefdruk')],
              [t('Decoration size', 'Decoratieformaat'), position.dimensions[print.size] + ' cm'],
              [t('Artwork size', 'Formaat ontwerp'), dimension],
            ].map(([dt, dd]) => (
              <div>
                <dt>{dt}</dt>
                <dd>{dd}</dd>
              </div>
            ))}
          </dl>
          {warn && (
            <p class="warning">
              {t(
                'Low resolution. For a sharp print, use at least ',
                'Lage resolutie. Gebruik voor een scherp resultaat minimaal ',
              )}
              {warn.width} × {warn.height} px.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
