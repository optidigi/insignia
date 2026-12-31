import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { SectionProps } from '../artwork';
import { productName, shirts } from '../product';
import { Canvas, colors } from './canvas';
import { Icon } from './fields';
import { cm, nextName, ready, type Setup, type Store } from './model';
import { PlacementSettings, ViewSettings } from './settings';
import { type Part, useEditor } from './state';

export type MerchantProps = Pick<SectionProps, 't' | 'data'> & { preview: (store: Store, event: MouseEvent) => void };

/** Shopify's bar above the app. What has no use here is greyed out and cannot be pressed. */
function Bar({ t, editor, preview }: Part & Pick<MerchantProps, 'preview'>) {
  const { publish, refusal, store, setup } = editor;
  const [refused, refuse] = useState<Setup>();
  return (
    <div class="bar">
      <span class="off" aria-hidden="true">
        <Icon n="back" />
      </span>
      <img src="/assets/logo.webp" width="20" height="20" alt="" />
      <span class="trail">{t('Products', 'Producten')}</span>
      <strong>{t(...productName)}</strong>
      <span class="off more" aria-hidden="true">
        {t('More actions', 'Meer acties')}
        <Icon n="down" />
      </span>
      <button
        type="button"
        class="outlined"
        onClick={(e) => (refusal ? refuse(setup) : preview(store(), e))}
        onBlur={() => refuse(undefined)}
      >
        <Icon n="store" />
        {t('Preview in store', 'Voorbeeld in webshop')}
      </button>
      <button type="button" class="dark" disabled={!publish} onClick={publish}>
        {t('Publish', 'Publiceren')}
      </button>
      {refused === setup && <p role="alert">{refusal}</p>}
    </div>
  );
}
/** Shopify's save bar: over the title, or at the bottom of a phone's screen. */
function Unsaved({ t, editor }: Part) {
  const { dirty, save, discard } = editor;
  const [said, say] = useState(false);
  return (
    <div class="unsaved" role="status">
      {dirty ? (
        <div>
          <span>{t('Unsaved changes', 'Niet-opgeslagen wijzigingen')}</span>
          <button type="button" onClick={discard}>
            {t('Discard', 'Verwerpen')}
          </button>
          <button
            type="button"
            class="light"
            onClick={() => {
              save();
              say(true);
            }}
          >
            {t('Save', 'Opslaan')}
          </button>
        </div>
      ) : (
        said && (
          <div key="said" class="said" onAnimationEnd={() => say(false)}>
            {t('Draft saved.', 'Concept opgeslagen.')}
          </div>
        )
      )}
    </div>
  );
}
function Outline({ t, editor, add, open }: Part & { add: () => void; open: (id?: string) => void }) {
  const { setup, placement, color } = editor;
  const { length } = setup.placements;
  const problem = <Icon n="alert" />;
  return (
    <>
      <p class="summary">
        {t('1 view', '1 aanzicht')} · {length} {length === 1 ? t('placement', 'plek') : t('placements', 'plekken')}
      </p>
      <div class="rows">
        <button type="button" class="row" aria-pressed={!placement} onClick={() => open()}>
          <Icon n="down" />
          <img src={shirts[color]} width="20" height="20" alt="" />
          <span>{setup.view || t('Unnamed view', 'Naamloos aanzicht')}</span>
          <small>{length}</small>
          {!setup.placements.every(ready) && problem}
        </button>
        {setup.placements.map((entry, i) => (
          <button
            type="button"
            class="row place"
            key={entry.id}
            aria-pressed={entry === placement}
            onClick={() => open(entry.id)}
          >
            <i style={{ background: colors[i % colors.length] }} />
            <span>{entry.name || t('Unnamed placement', 'Naamloze decoratieplek')}</span>
            {ready(entry) ? <small>≈ {cm(t, entry.area)}</small> : problem}
          </button>
        ))}
        <button type="button" class="row place add" onClick={add}>
          <Icon n="add" />
          {t('Add placement', 'Decoratieplek toevoegen')}
        </button>
      </div>
      <span class="off foot" aria-hidden="true">
        <Icon n="plus" />
        {t('Add view', 'Aanzicht toevoegen')}
      </span>
    </>
  );
}
/** The app's product editor. On a narrow screen its two side panels are tabs, like in the app. */
export function MerchantEditor({ t, data, preview }: MerchantProps) {
  const editor = useEditor(t);
  const { setup, placement } = editor;
  const [panel, show] = useState<'outline' | 'settings'>('outline');
  const [hidden, hide] = useState(false);
  const app = useRef<HTMLDivElement>(null);
  // A pressed button can be gone or disabled after its press.
  useLayoutEffect(() => {
    const { activeElement, body } = document;
    if (activeElement !== body && !activeElement?.matches(':disabled')) return;
    const { current } = app;
    (current?.querySelector<HTMLElement>('.grip') ?? current?.querySelector<HTMLElement>('.board'))?.focus({
      preventScroll: true,
    });
  });
  const open = (id?: string) => {
    editor.select(id);
    show('settings');
  };
  function add() {
    const id = crypto.randomUUID();
    editor.set({
      ...setup,
      placements: [
        ...setup.placements,
        {
          id,
          name: nextName(t('Placement', 'Decoratieplek'), setup.placements),
          area: { x: 50, y: 40, width: 24, height: 28 },
          movable: false,
          sizes: [{ name: t('Standard', 'Standaard'), percent: 100, prices: {} }],
          methods: [],
          later: false,
        },
      ],
    });
    open(id);
  }
  const tab = (name: typeof panel, label: string) => (
    <button type="button" aria-pressed={panel === name} onClick={() => show(name)}>
      {label}
    </button>
  );
  const views = t('Views & placements', 'Aanzichten & plekken');
  return (
    <div class={hidden ? 'app alone' : 'app'} ref={app} onFocusIn={editor.endStep}>
      <Bar {...{ t, editor, preview }} />
      <div class="panels" data-panel={panel}>
        <div class="tabs">
          {tab('outline', views)}
          {tab('settings', t('Settings', 'Instellingen'))}
          <p>{editor.status}</p>
        </div>
        <div class="panel outline">
          <div class="heading">
            <h3>{views}</h3>
            <span class="muted">{editor.status}</span>
          </div>
          <Outline {...{ t, editor, add, open }} />
        </div>
        <Canvas {...{ t, data, editor, hidden, hide }} images={() => open()} />
        <div class="panel inspector">
          {placement ? <PlacementSettings {...{ t, placement, editor }} /> : <ViewSettings {...{ t, editor, add }} />}
        </div>
      </div>
      <Unsaved {...{ t, editor }} />
    </div>
  );
}
