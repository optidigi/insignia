import { ARTWORK_MAX_EDGE_PX, ARTWORK_MAX_PIXELS } from '@insignia/contracts/artwork-file';
import type { Print } from '@insignia/designer';
import { centimetres, fitSize, lowResolution } from '@insignia/visualizer/fit';
import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { printAtSize, resolvePrintCenter } from '../../../../frontend/designer/src/position-geometry';
import { report } from '../statistics/report';
import { askedDemo } from './arrival';
import { type EditorProps, type Panel, photos, ratio, type SectionProps, Sheet, Shirt, Viewer } from './artwork';
import { Button } from './button';
import type { Order, Placed, Shown } from './designer';
import { MerchantDemo } from './merchant/demo';
import type { Store } from './merchant/model';
import { lessMotion, motion, slide } from './motion';
import { Footer, Header, I, type Lang, type OpenDemo, pathsFor } from './navigation';
import {
  type Art,
  colorNames,
  colors,
  currency,
  initial,
  position,
  positionOf,
  productName,
  samples,
  shirts,
} from './product';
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
/** The logo is all but in place on the shirt by now, so that the slide to the order can start. */
const handover = 300;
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
  const { order: ordered } = order.current;
  // A layout effect, so that the new design is never painted in place before it moves.
  useLayoutEffect(() => {
    if (landed === art) return;
    if (lessMotion()) return land(art);
    const logo = document.querySelector<HTMLElement>('.model .print img')!;
    const previous = [...document.querySelectorAll<HTMLElement>('.mini .print img')];
    const arriving = previous.pop()!;
    // A press can interrupt the opening.
    for (const flight of [logo, ...previous].flatMap((moving) => moving.getAnimations())) flight.cancel();
    const tile = document.querySelector('.artworks [aria-pressed="true"]')?.getBoundingClientRect();
    const placed = logo.getBoundingClientRect();
    const target = arriving.getBoundingClientRect();
    const slides: Animation[] = [];
    if (tile) slides.push(slide(logo, tile, motion, -12));
    // On a phone the order can be below the screen: it then changes once the design is on the shirt.
    const inOrder = data.order.placed.some((entry) => entry.print.id === position.id);
    if (inOrder && target.top < innerHeight && target.bottom > 0) {
      const delay = tile ? handover : 0;
      slides.push(
        ...previous.map((old) => old.animate([{}, { opacity: 1, offset: 0.8 }, { opacity: 0 }], { ...motion, delay })),
        slide(arriving, placed, { ...motion, delay }),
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
                onClick={() => {
                  choose(item);
                  report('site_example_used', { action: 'design' });
                }}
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
          <Button white class="pick" onClick={() => input.current?.click()}>
            <I n="upload" />
            {t('Try your logo', 'Probeer je logo')}
          </Button>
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
                  onClick={() => i !== print.size && change(printAtSize(print, i, photos, ratio(art)))}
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
          <Button white class="launch" onClick={(e) => open('designer', e)}>
            <I n="expand" />
            {t('Open Designer', 'Designer openen')}
          </Button>
        </div>
        <div class="receipt">
          <div class="ticket">
            <div class="ticketHead">
              <I n="bag" />
              {t('Order preview', 'Voorbeeldbestelling')}
            </div>
            <div class="mini" aria-live="polite">
              <Shirt {...order.current} {...ordered} next={landed === art ? undefined : data} />
              <div>
                <strong>{t(...productName)}</strong>
                {ordered.lines.length < 3 ? (
                  ordered.lines.map((line) => <span>{line}</span>)
                ) : (
                  <span>
                    {ordered.count} {t('items', 'artikelen')}
                  </span>
                )}
                {ordered.placed.map(({ print }) => (
                  <span>
                    {print.id === position.id
                      ? `${t('Front', 'Voorkant')} · ${order.current.dimension}`
                      : t(...positionOf(print).name)}
                  </span>
                ))}
                {ordered.total && <strong>{ordered.total}</strong>}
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
            {ordered.placed.some(({ warn }) => warn) && (
              <span class="warning">{t('Low resolution', 'Lage resolutie')}</span>
            )}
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
/** The second press of a double press on Add to cart would land on the page behind it. */
function ignorePresses() {
  const ignore = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const presses = ['pointerdown', 'pointerup', 'click'];
  for (const press of presses) window.addEventListener(press, ignore, true);
  setTimeout(() => {
    for (const press of presses) window.removeEventListener(press, ignore, true);
  }, 500);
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
  const colorsText = colorNames.map((name) => t(...name));
  /** What the Designer added to the cart, until the design changes here. */
  const [added, setAdded] = useState<Order>();
  const dimension = centimetres(fitSize(position.printAreasMm[print.size], ratio(art)), lang);
  const judged = (placed: Placed[]) =>
    placed.map((entry) => ({
      ...entry,
      warn: lowResolution(entry.art.pixels, positionOf(entry.print).printAreasMm[entry.print.size]),
    }));
  const data = {
    print,
    art,
    color,
    colorName: colorsText[color],
    dimension: dimension ? dimension + ' cm' : t('Check size', 'Controleer formaat'),
    order: added
      ? {
          placed: judged(added.placed),
          color: added.items.some((item) => item.color === color) ? color : added.items[0].color,
          lines: colorsText.flatMap((name, i) => {
            const own = added.items.filter((item) => item.color === i);
            return own.length ? [`${name} · ${own.map(({ size, amount }) => `${size} × ${amount}`).join(', ')}`] : [];
          }),
          count: added.items.reduce((sum, { amount }) => sum + amount, 0),
          total: new Intl.NumberFormat(lang, { style: 'currency', currency }).format(added.total / 100),
        }
      : { placed: judged([{ art, print }]), color, lines: [colorsText[color] + ' · M'], count: 1 },
  };
  useEffect(() => {
    if (panel) dialog.current?.showModal();
  }, [panel]);
  // Fetches the colours the page doesn't show yet, so that a first press changes the shirt at once.
  useEffect(() => {
    for (const src of shirts) new Image().src = src;
  }, []);
  /** A change here ends the order and what was entered in the Designer. */
  function edited() {
    setAdded(undefined);
    setViewer(0);
  }
  function change(next: Print, moved = true) {
    report('site_example_used', { action: 'placed' });
    edited();
    setMoved(moved);
    setPrint(next);
  }
  function chooseColor(i: number) {
    if (i === color) return;
    report('site_example_used', { action: 'color' });
    edited();
    setColor(i);
  }
  function choose(a: Art) {
    if (a !== art) edited();
    generation.current++;
    setError(false);
    setPrint((print) => printAtSize(print, print.size, photos, ratio(a)));
    setArt(a);
  }
  function reset() {
    edited();
    choose(samples[0]);
    setColor(0);
    setMoved(false);
    setPrint(initial);
  }
  async function read(file: File): Promise<Art> {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const image = new Image();
    image.src = url;
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (width * height > ARTWORK_MAX_PIXELS || Math.max(width, height) > ARTWORK_MAX_EDGE_PX) throw new Error();
    return {
      name: file.name,
      width,
      height,
      url,
      ...(file.type === 'image/svg+xml' ? {} : { pixels: { width, height } }),
    };
  }
  function refuse() {
    setError(true);
    report('site_example_used', { action: 'own_logo_refused' });
  }
  async function load(file?: File) {
    if (!file) return;
    const id = ++generation.current;
    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size >= 1e7) return refuse();
    try {
      const next = await read(file);
      if (id !== generation.current) return;
      choose(next);
      report('site_example_used', { action: 'own_logo' });
      document.querySelector<HTMLElement>('.model .print')?.focus();
    } catch {
      if (generation.current === id) refuse();
    }
  }
  const keyboard = useRef(false);
  /** The key of the loaded Designer, and what is in it. */
  const [viewer, setViewer] = useState(0);
  const session = useRef<{ lang: Lang; theme: string; shown?: Shown; order?: Order }>(null);
  /** The merchant's settings, for a Designer of their own: the page keeps its Designer and design. */
  const [store, setStore] = useState<Store>();
  /** Undefined until its first opening. */
  const [merchant, showMerchant] = useState<boolean>();
  const requestClose = useRef(close);
  const requestPreviewClose = useRef(close);
  const askToClose = () => (store ? requestPreviewClose : requestClose).current();
  const closing = useRef(false);
  function open(target: Panel, event?: MouseEvent) {
    keyboard.current = event?.detail === 0;
    setPanel(target);
    report('site_demo_opened', { demo: target === 'sheet' ? 'order_files' : target });
    if (target !== 'designer') return;
    const { theme = 'light' } = document.documentElement.dataset;
    if (session.current?.lang !== lang || session.current.theme !== theme) setViewer(0);
  }
  function openMerchant() {
    showMerchant(true);
    report('site_demo_opened', { demo: 'editor' });
  }
  const openDemo: OpenDemo = { shopper: (event) => open('designer', event), store: openMerchant };
  useEffect(() => {
    if (askedDemo === 'shopper' || askedDemo === 'store') openDemo[askedDemo]();
  }, []);
  function preview(chosen: Store, event: MouseEvent) {
    keyboard.current = event.detail === 0;
    requestPreviewClose.current = close;
    report('site_editor_reached', { step: 'previewed' });
    setStore(chosen);
    setPanel('designer');
  }
  // An upload on the page can finish while the window is open: the Designer then starts again with that artwork.
  useLayoutEffect(() => {
    if (panel !== 'designer' || viewer || store) return;
    session.current = { lang, theme: document.documentElement.dataset.theme ?? 'light' };
    requestClose.current = close;
    setViewer(Date.now());
  }, [panel, viewer]);
  function closed() {
    // A browser can close the dialog by itself, without asking: the Designer decides here too.
    if (panel === 'designer' && !closing.current) {
      dialog.current?.showModal();
      askToClose();
      return;
    }
    closing.current = false;
    setPanel(null);
    if (panel !== 'designer') return;
    if (store) return setStore(undefined);
    const { shown, order } = session.current!;
    // An unfinished opening starts again.
    if (!shown) return setViewer(0);
    const samePrint = JSON.stringify(shown.print) === JSON.stringify(print);
    const changed = shown.art.url !== art.url || !samePrint || shown.color !== color;
    if (order || changed) setAdded(order);
    if (changed) setMoved(true);
    // The page's own design keeps its tile pressed.
    setArt([...samples, art].find(({ url }) => url === shown.art.url) ?? shown.art);
    setPrint(shown.print);
    setColor(shown.color);
    if (!order) return;
    setViewer(0);
    ignorePresses();
  }
  function close() {
    closing.current = true;
    dialog.current?.close();
  }
  useEffect(() => {
    const over = (e: DragEvent) => {
      e.preventDefault();
      if (!document.querySelector('dialog[open]') && e.dataTransfer?.types.includes('Files')) showDrop(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) showDrop(false);
    };
    const receive = (e: DragEvent) => {
      e.preventDefault();
      showDrop(false);
      if (!document.querySelector('dialog[open]')) load(e.dataTransfer?.files[0]);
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
      <Header {...{ lang, translated, switchLanguage, openDemo }} />
      <main id="main">
        <Studio
          {...{ t, data, reset, change, setColor: chooseColor, colorsText, choose, moved, open, error, input, load }}
        />
        <Sections {...{ t, data, open }} openMerchant={openMerchant} />
      </main>
      <Footer {...{ lang, translated, switchLanguage }} />
      {drop && (
        <div class="drop">
          <I n="upload" />
          {t('Drop your logo here', 'Sleep je logo hierheen')}
        </div>
      )}
      {merchant !== undefined && (
        <MerchantDemo key={lang} active={merchant} close={() => showMerchant(false)} {...{ t, data, preview }} />
      )}
      <dialog
        ref={dialog}
        class={panel || ''}
        onClose={closed}
        onCancel={(event) => {
          if (panel !== 'designer' || !event.cancelable) return;
          event.preventDefault();
          askToClose();
        }}
        closedby="any"
        aria-label={panel === 'designer' ? 'Insignia Designer' : t('Sample order', 'Voorbeeldbestelling')}
      >
        {viewer > 0 && (
          <Viewer
            key={viewer}
            active={panel === 'designer' && !store}
            keyboard={keyboard.current}
            theme={session.current!.theme}
            shown={{ art, print, color }}
            change={(shown) => {
              session.current!.shown = { ...shown };
            }}
            order={(order) => {
              session.current!.order = order;
              report('site_designer_reached', { step: 'cart' });
            }}
            reached={(step) => report('site_designer_reached', { step })}
            {...{ lang, read, close, requestClose, t }}
          />
        )}
        {store && (
          <Viewer
            active
            keyboard={keyboard.current}
            theme={document.documentElement.dataset.theme ?? 'light'}
            shown={{ art, ...store.shown }}
            change={() => {}}
            order={ignorePresses}
            requestClose={requestPreviewClose}
            {...{ store, lang, read, close, t }}
          />
        )}
        {panel === 'sheet' && <Sheet {...{ data, t, close }} />}
      </dialog>
    </>
  );
}
