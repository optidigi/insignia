import type { Print } from '@insignia/designer';
import { centimetres, fitSize, lowResolution } from '@insignia/visualizer/fit';
import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { printAtSize, resolvePrintCenter } from '../../../../frontend/designer/src/position-geometry';
import {
  type Art,
  colors,
  type EditorProps,
  initial,
  type Panel,
  photos,
  position,
  ratio,
  type SectionProps,
  Sheet,
  Shirt,
  samples,
  shirts,
  Viewer,
} from './artwork';
import { Footer, Header, I, type Lang, pathsFor } from './navigation';
import { Sections } from './sections';

type StudioProps = SectionProps &
  EditorProps & {
    reset: () => void;
    setColor: (i: number) => void;
    colorsText: string[];
    choose: (a: Art) => void;
    error: boolean;
    input: RefObject<HTMLInputElement | null>;
    load: (file?: File) => void;
  };
/** These two fade through their paint: a mask over them costs a phone too much on every redraw. */
function Dots() {
  return (
    <svg class="dots" aria-hidden="true">
      <linearGradient id="dotFade" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="0" y2="100%">
        <stop offset=".08" stop-color="#fff" stop-opacity="0" />
        <stop offset=".65" stop-color="#fff" stop-opacity=".157" />
        <stop offset="1" stop-color="#fff" stop-opacity="0" />
      </linearGradient>
      <pattern id="dotColumn" width="21" height="100%" patternUnits="userSpaceOnUse">
        <line x1="10.5" x2="10.5" y1="10.5" y2="100%" stroke="url(#dotFade)" />
      </pattern>
      <rect width="100%" height="100%" fill="url(#dotColumn)" />
    </svg>
  );
}
function Orbits() {
  return (
    <svg class="orbits" aria-hidden="true">
      <linearGradient id="orbitFade" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="0" y2="100%">
        <stop stop-color="#fff" stop-opacity="0" />
        <stop offset=".22" stop-color="#fff" />
        <stop offset=".85" stop-color="#fff" />
        <stop offset="1" stop-color="#fff" stop-opacity="0" />
      </linearGradient>
      <g fill="#ffffff08" stroke="url(#orbitFade)" stroke-opacity=".2">
        <circle cx="50%" cy="49%" r="39.9%" />
        <circle cx="50%" cy="49%" r="46.9%" fill="none" stroke-dasharray="3 2" />
      </g>
      <g fill="url(#orbitFade)">
        <circle cx="88.3%" cy="60%" r="4" />
        <circle cx="11.7%" cy="38%" r="4" />
        <circle cx="30.2%" cy="91.5%" r="4" />
        <circle cx="69.8%" cy="6.5%" r="4" />
      </g>
    </svg>
  );
}
/** The easing is --out in the stylesheet. */
const motion = { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' } as const;
/** The logo is all but in place on the shirt by now, so that the slide to the order can start. */
const handover = 300;
/** Slides a logo from another spot to its own place. */
function slide(logo: Element, from: DOMRect, turn = 0, delay = 0) {
  const to = logo.getBoundingClientRect();
  const x = from.left + from.width / 2 - to.left - to.width / 2;
  const y = from.top + from.height / 2 - to.top - to.height / 2;
  const transform = `translate(${x}px,${y}px) scale(${from.width / to.width}) rotate(${turn}deg)`;
  return logo.animate(
    [
      { opacity: 1, transform },
      { opacity: 1, transform: 'none' },
    ],
    { ...motion, delay },
  );
}
function Studio({
  t,
  data,
  reset,
  change,
  setColor,
  colorsText,
  choose,
  moved,
  open,
  error,
  input,
  load,
}: StudioProps) {
  const { art, print, color } = data;
  const [landed, land] = useState(art);
  // The order keeps the previous design until the new one has landed on the shirt.
  const order = useRef(data);
  if (landed === art) order.current = data;
  // A layout effect, so that the new design is never painted in place before it moves.
  useLayoutEffect(() => {
    if (landed === art) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return land(art);
    const logo = document.querySelector('.model .print img')!;
    const [previous, arriving] = document.querySelectorAll('.mini .print img');
    const tile = document.querySelector('.artworks [aria-pressed="true"]')?.getBoundingClientRect();
    const placed = logo.getBoundingClientRect();
    const target = arriving.getBoundingClientRect();
    const slides: Animation[] = [];
    if (tile) slides.push(slide(logo, tile, -12));
    // On a phone the order can be below the screen: it then changes once the design is on the shirt.
    if (target.top < innerHeight && target.bottom > 0) {
      const delay = tile ? handover : 0;
      slides.push(
        previous.animate([{}, { opacity: 1, offset: 0.8 }, { opacity: 0 }], { ...motion, delay }),
        slide(arriving, placed, 0, delay),
      );
    }
    const last = slides.at(-1);
    if (!last) return land(art);
    last.onfinish = () => land(art);
    return () => {
      for (const running of slides) running.cancel();
    };
  }, [art, landed]);
  return (
    <section id="demo" aria-label={t('Interactive preview', 'Interactief voorbeeld')}>
      <Dots />
      <div class="intro">
        <h1>
          {t('Your products.', 'Jouw producten.')} <em>{t('Their design.', 'Hun ontwerp.')}</em>
        </h1>
        <p>
          {t(
            'Let shoppers personalize products live in your Shopify store.',
            'Laat klanten producten personaliseren in je Shopify-winkel.',
          )}{' '}
          <br />
          {t(
            'Download original artwork and production sheets from your orders.',
            'Download het originele ontwerpbestand en het productieblad bij de bestelling.',
          )}
        </p>
      </div>
      <div class="studio wrap">
        <Orbits />
        <div class="choose">
          <h2>{t('Try a design', 'Kies een ontwerp')}</h2>
          <div class="artworks">
            {samples.map((item) => (
              <button
                type="button"
                aria-pressed={item === art}
                aria-label={item.name.split('.')[0]}
                onClick={() => choose(item)}
              >
                <img alt="" src={item.url} />
              </button>
            ))}
          </div>
          <input
            type="file"
            accept="image/png,image/jpeg"
            hidden
            ref={input}
            onChange={(e) => {
              load(e.currentTarget.files?.[0]);
              e.currentTarget.value = '';
            }}
          />
          <button type="button" class="pick" onClick={() => input.current?.click()}>
            <I n="upload" />
            {t('Try your logo', 'Probeer je logo')}
          </button>
          <span class="privacy">
            <I n="lock" />
            {t('Stays in your browser', 'Blijft in je browser')}
          </span>
          {error && (
            <p role="alert">
              {t(
                'Choose a PNG or JPEG under 10 MB for this demo.',
                'Kies voor deze demo een PNG of JPEG kleiner dan 10 MB.',
              )}
            </p>
          )}
        </div>
        <div class="model">
          <Shirt {...data} interactive={{ t, change, moved }} />
          <span id="hint" class="sr">
            {t(
              'Drag or use arrow keys to move. Enter centers the artwork.',
              'Sleep of gebruik de pijltjestoetsen om het ontwerp te verplaatsen. Druk op Enter om het te centreren.',
            )}
          </span>
          <span class="sr" role="status">
            {t('Position from left and top', 'Positie vanaf links en boven')}{' '}
            {Math.round(resolvePrintCenter(position, print).x)}%, {Math.round(resolvePrintCenter(position, print).y)}%
          </span>
          <div class="tools">
            <div>
              {colors.map((c, i) => (
                <button
                  type="button"
                  class="color"
                  aria-pressed={color === i}
                  aria-label={colorsText[i]}
                  title={colorsText[i]}
                  style={{ '--swatch': c }}
                  onClick={() => setColor(i)}
                />
              ))}
            </div>
            <div>
              {position.dimensions.map((dim, i) => (
                <button
                  type="button"
                  class="size"
                  aria-pressed={i === print.size}
                  onClick={() => change(printAtSize(print, i, photos, ratio(art)))}
                >
                  {dim} cm
                </button>
              ))}
            </div>
            <button
              type="button"
              class="reset"
              title={t('Reset demo', 'Demo herstellen')}
              aria-label={t('Reset demo', 'Demo herstellen')}
              onClick={reset}
            >
              <I n="reset" />
            </button>
          </div>
          <button type="button" class="launch" onClick={(e) => open('designer', e)}>
            <I n="expand" />
            {t('Open Designer', 'Designer openen')}
          </button>
        </div>
        <div class="receipt">
          <div class="ticket">
            <div class="ticketHead">
              <I n="bag" />
              {t('Order preview', 'Voorbeeldbestelling')}
            </div>
            <div class="mini" aria-live="polite">
              <Shirt {...order.current} next={landed === art ? undefined : data} />
              <div>
                <strong>{t('Classic T-shirt', 'Klassiek T-shirt')}</strong>
                <span>{order.current.colorName} · M</span>
                <span>
                  {t('Front', 'Voorkant')} · {order.current.dimension}
                </span>
              </div>
            </div>
            <div class="includes">
              <I n="check" />
              {t('Original artwork', 'Origineel bestand')}
            </div>
            <div class="includes">
              <I n="check" />
              {t('Production sheet', 'Productieblad')}
            </div>
            {order.current.warn && <span class="warning">{t('Low resolution', 'Lage resolutie')}</span>}
            <button type="button" id="sheet" onClick={() => open('sheet')}>
              {t('View order files', 'Bekijk bestanden')}
              <I n="arrow" />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
export function Home({ language }: { language: Lang }) {
  const [lang, setLang] = useState(language);
  const translated = pathsFor(lang === 'en' ? 'nl' : 'en').home;
  function switchLanguage(event: MouseEvent) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    history.replaceState(null, '', translated + location.hash);
    syncLanguage();
  }
  useEffect(() => {
    window.addEventListener('popstate', syncLanguage);
    return () => window.removeEventListener('popstate', syncLanguage);
  }, []);
  function syncLanguage() {
    const next = location.pathname.startsWith('/nl') ? 'nl' : 'en';
    const path = pathsFor(next).home;
    document.documentElement.lang = next;
    document.title = pathsFor(next).title;
    document.querySelector<HTMLLinkElement>('link[rel=canonical]')!.href = 'https://insigniacustomizer.com' + path;
    document.querySelector<HTMLMetaElement>('meta[name=description]')!.content = pathsFor(next).description;
    setLang(next);
  }
  const t = <T,>(en: T, nl: T) => (lang === 'en' ? en : nl);
  const [print, setPrint] = useState(initial),
    [art, setArt] = useState(samples[0]),
    [color, setColor] = useState(0),
    [moved, setMoved] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null),
    dialog = useRef<HTMLDialogElement>(null),
    generation = useRef(0),
    input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(false),
    [drop, showDrop] = useState(false);
  const colorsText = t(['White', 'Sky blue', 'Butter', 'Mint'], ['Wit', 'Lichtblauw', 'Geel', 'Mintgroen']);
  const area = position.printAreasMm[print.size];
  const dimension = centimetres(fitSize(area, ratio(art)), lang);
  const data = {
    print,
    art,
    color,
    colorName: colorsText[color],
    dimension: dimension ? dimension + ' cm' : t('Check size', 'Controleer formaat'),
    warn: lowResolution(art.pixels, area),
  };
  useEffect(() => {
    if (panel) dialog.current?.showModal();
  }, [panel]);
  // Fetches the colours the page doesn't show yet, so that a first press changes the shirt at once.
  useEffect(() => {
    for (const src of shirts) new Image().src = src;
  }, []);
  function change(next: Print, moved = true) {
    setMoved(moved);
    setPrint(next);
  }
  function choose(a: Art) {
    generation.current++;
    setError(false);
    setPrint((print) => printAtSize(print, print.size, photos, ratio(a)));
    setArt(a);
  }
  function reset() {
    choose(samples[0]);
    setColor(0);
    setMoved(false);
    setPrint(initial);
  }
  async function load(file?: File) {
    if (!file) return;
    const id = ++generation.current;
    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size >= 1e7) return setError(true);
    const image = new Image();
    try {
      const reader = new FileReader();
      const url = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      image.src = url;
      await image.decode();
      if (id !== generation.current) return;
      const { naturalWidth: width, naturalHeight: height } = image;
      if (width * height > 50000000 || Math.max(width, height) > 12000) throw new Error();
      choose({ name: file.name, width, height, url, pixels: { width, height } });
      document.querySelector<HTMLElement>('.model .print')?.focus();
    } catch {
      if (generation.current === id) setError(true);
    }
  }
  const keyboard = useRef(false);
  function open(target: Panel, event?: MouseEvent) {
    keyboard.current = event?.detail === 0;
    setPanel(target);
  }
  function close() {
    dialog.current?.close();
  }
  useEffect(() => {
    const over = (e: DragEvent) => {
      e.preventDefault();
      if (!dialog.current?.open && e.dataTransfer?.types.includes('Files')) showDrop(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) showDrop(false);
    };
    const receive = (e: DragEvent) => {
      e.preventDefault();
      showDrop(false);
      if (!dialog.current?.open) load(e.dataTransfer?.files[0]);
    };
    document.addEventListener('dragover', over);
    document.addEventListener('dragleave', leave);
    document.addEventListener('drop', receive);
    return () => {
      document.removeEventListener('dragover', over);
      document.removeEventListener('dragleave', leave);
      document.removeEventListener('drop', receive);
    };
  }, []);
  return (
    <>
      <Header {...{ lang, translated, switchLanguage }} />
      <main id="main">
        <Studio {...{ t, data, reset, change, setColor, colorsText, choose, moved, open, error, input, load }} />
        <Sections {...{ t, data, open }} />
      </main>
      <Footer {...{ lang, translated, switchLanguage }} />
      {drop && (
        <div class="drop">
          <I n="upload" />
          {t('Drop your logo here', 'Sleep je logo hierheen')}
        </div>
      )}
      <dialog
        ref={dialog}
        class={panel || ''}
        onClose={() => setPanel(null)}
        closedby="any"
        aria-label={panel === 'designer' ? 'Insignia Designer' : t('Sample order', 'Voorbeeldbestelling')}
      >
        {panel === 'designer' && (
          <Viewer
            keyboard={keyboard.current}
            {...{ data, lang, theme: document.documentElement.dataset.theme ?? 'light', close, t }}
          />
        )}
        {panel === 'sheet' && <Sheet {...{ data, t, close }} />}
      </dialog>
    </>
  );
}
