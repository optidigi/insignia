/** The window where the store owner chooses which products a limited plan keeps for sale (#1332). */
import type { IncludedProductsPage } from '@insignia/contracts';
import { useEffect, useRef, useState } from 'preact/hooks';
import Dialog from '../methods/method-dialog.tsx';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { authenticatedJson } from '../shared/admin-request.js';
import { hostToast } from '../shared/host-toast.ts';
import './choose-products-dialog.css';

type Row = IncludedProductsPage['products'][number];
type Tab = 'all' | 'selected';
type List = { rows: Row[]; nextCursor: string | null; state: 'loading' | 'ready' | 'failed' };
const PAGE = 50;
const path = '/api/admin/included-products';

export default function ChooseProductsDialog({
  places,
  publishing,
  onClose,
  onSaved,
}: {
  /** The plan's number of customizable products. */
  places: number;
  /** The number of the product whose publish found no free place: it is added to the list and selected. */
  publishing?: string | undefined;
  onClose(): void;
  onSaved(productIds: string[]): void;
}) {
  const { t } = useAdminLocale();
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  /** The search the list shows. */
  const [query, setQuery] = useState('');
  const [list, setList] = useState<List>({ rows: [], nextCursor: null, state: 'loading' });
  const [choice, setChoice] = useState<{ total: number; version: string } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  /** Every product seen so far, so the Selected tab can show what a search or another page found. */
  const [known, setKnown] = useState<ReadonlyMap<string, Row>>(new Map());
  /** What the Selected tab lists: a product that is deselected there stays until the tab is opened again. */
  const [shown, setShown] = useState<string[]>([]);
  const [saving, setSaving] = useState<'no' | 'yes' | 'changed' | 'failed'>('no');
  const reading = useRef<AbortController | null>(null);
  const typing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const listElement = useRef<HTMLDivElement>(null);
  const focusRow = useRef<number | null>(null);

  function get(params: Record<string, string>, signal: AbortSignal) {
    const search = new URLSearchParams({ places: String(places), ...(publishing && { publishing }), ...params });
    return authenticatedJson<IncludedProductsPage>(`${path}?${search}`, { signal });
  }
  function learn(rows: Row[]) {
    setKnown((previous) => new Map([...previous, ...rows.map((row) => [row.id, row] as const)]));
  }
  /** One read at a time: a newer search or page replaces an older one. */
  async function run(read: (signal: AbortSignal) => Promise<void>) {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setList((previous) => ({ ...previous, state: 'loading' }));
    try {
      await read(controller.signal);
    } catch {
      if (!controller.signal.aborted) setList((previous) => ({ ...previous, state: 'failed' }));
    }
  }
  /** The first page with the stored choice, and the selected products that aren't on it. */
  const open = () =>
    run(async (signal) => {
      const page = await get({}, signal);
      const { total = 0, selected: chosen = [], version = '' } = page.choice ?? {};
      const found = new Map(page.products.map((row) => [row.id, row]));
      const missing = chosen.filter((id) => !found.has(id));
      for (let start = 0; start < missing.length; start += PAGE)
        for (const row of (await get({ ids: missing.slice(start, start + PAGE).join(',') }, signal)).products)
          found.set(row.id, row);
      if (signal.aborted) return;
      learn([...found.values()]);
      setChoice({ total, version });
      // One that Shopify doesn't have anymore can't stay selected: nobody could see or deselect it.
      const present = chosen.filter((id) => found.has(id));
      setSelected(present);
      setShown(present);
      setQuery('');
      setSearch('');
      setList({ rows: page.products, nextCursor: page.nextCursor, state: 'ready' });
    });
  /** The next rows of the list for `text`, starting again without a cursor. A search reads on until it has a page. */
  const load = (text: string, cursor: string | null) =>
    run(async (signal) => {
      let rows = cursor ? list.rows : [];
      const until = rows.length + PAGE;
      let next = cursor;
      if (!cursor) setQuery(text);
      do {
        const page = await get({ ...(text && { q: text }), ...(next && { cursor: next }) }, signal);
        if (signal.aborted) return;
        rows = [...rows, ...page.products.filter((row) => !rows.some(({ id }) => id === row.id))];
        next = page.nextCursor;
        learn(page.products);
        setList({ rows, nextCursor: next, state: next && rows.length < until && text ? 'loading' : 'ready' });
      } while (text && next && rows.length < until);
    });
  useEffect(() => {
    void open();
    return () => {
      clearTimeout(typing.current);
      reading.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (focusRow.current === null || list.rows.length <= focusRow.current) return;
    // "Show more" moves down or away: go on at the first new product.
    listElement.current?.querySelectorAll<HTMLElement>('s-checkbox')[focusRow.current]?.focus();
    focusRow.current = null;
  }, [list.rows.length]);
  function type(value: string) {
    setSearch(value);
    clearTimeout(typing.current);
    if (choice) typing.current = setTimeout(() => void load(value.trim(), null), 300);
  }
  function show(next: Tab) {
    if (next === 'selected') setShown(selected);
    setTab(next);
    listElement.current?.scrollTo({ top: 0 });
  }
  function toggle(id: string) {
    setSaving((previous) => (previous === 'yes' ? previous : 'no'));
    setSelected((previous) => (previous.includes(id) ? previous.filter((other) => other !== id) : [...previous, id]));
  }
  async function save() {
    if (!choice || saving === 'yes') return;
    setSaving('yes');
    try {
      await authenticatedJson(
        path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ places, productIds: selected, version: choice.version }),
        },
        true,
      );
    } catch (error) {
      const changed = error && typeof error === 'object' && 'status' in error && error.status === 409;
      // Someone chose or published meanwhile: show what is stored now, and let the merchant decide again.
      if (changed) await open();
      setSaving(changed ? 'changed' : 'failed');
      return;
    }
    hostToast()?.show(t('products:planProducts.saved'));
    onSaved(selected);
    onClose();
  }

  const words = search.trim().toLocaleLowerCase();
  const rows =
    tab === 'all'
      ? list.rows
      : shown
          .flatMap((id) => known.get(id) ?? [])
          .filter((row) => row.title.toLocaleLowerCase().includes(words))
          .sort((a, b) => b.orders - a.orders);
  const loading = tab === 'all' && list.state === 'loading';
  const over = selected.length - places;
  return (
    <Dialog
      heading={t('products:planProducts.window')}
      size="base"
      onClose={onClose}
      actions={
        <s-button
          slot="primary-action"
          variant="primary"
          loading={saving === 'yes'}
          disabled={!choice || !selected.length || over > 0 || saving === 'yes'}
          onClick={() => void save()}
        >
          {t('common:actions.save')}
        </s-button>
      }
    >
      <div class="choose-products">
        {(saving === 'changed' || saving === 'failed') && (
          <s-banner tone={saving === 'changed' ? 'warning' : 'critical'}>
            {t(saving === 'changed' ? 'products:planProducts.changed' : 'products:planProducts.failed')}
          </s-banner>
        )}
        <s-search-field
          label={t('products:search')}
          labelAccessibilityVisibility="exclusive"
          placeholder={t('products:search')}
          maxLength={100}
          value={search}
          onInput={(event) => type(event.currentTarget.value)}
        />
        <div class="choose-products__bar">
          <div
            class="choose-products__tabs"
            role="tablist"
            aria-label={t('products:planProducts.window')}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === 'Home' || (event.key !== 'End' && tab === 'selected') ? 'all' : 'selected';
              show(next);
              event.currentTarget.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus();
            }}
          >
            {(['all', 'selected'] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                data-tab={value}
                id={`choose-products-${value}`}
                aria-selected={tab === value}
                aria-controls="choose-products-list"
                tabIndex={tab === value ? 0 : -1}
                onClick={() => show(value)}
              >
                {value === 'selected'
                  ? t('products:planProducts.selectedTab', { total: String(selected.length) })
                  : query || !choice
                    ? t('products:planProducts.allFound')
                    : t('products:planProducts.all', { total: String(choice.total) })}
              </button>
            ))}
          </div>
          <s-text color="subdued">{t('products:planProducts.period')}</s-text>
        </div>
        <div
          ref={listElement}
          class="choose-products__list"
          id="choose-products-list"
          role="tabpanel"
          aria-labelledby={`choose-products-${tab}`}
          aria-busy={loading}
          tabIndex={-1}
        >
          {rows.length > 0 && (
            <ul>
              {rows.map((row) => (
                // biome-ignore lint/a11y/useKeyWithClickEvents: the checkbox is the keyboard control; a click on its row does the same.
                <li
                  key={row.id}
                  class="choose-products__row"
                  onClick={(event) => {
                    // The checkbox reports its own change.
                    if (!(event.target instanceof Element && event.target.closest('s-checkbox'))) toggle(row.id);
                  }}
                >
                  <s-checkbox
                    accessibilityLabel={`${row.title}, ${t('products:planProducts.orders', { count: row.orders })}`}
                    checked={selected.includes(row.id)}
                    onChange={() => toggle(row.id)}
                  />
                  <s-thumbnail src={row.imageUrl ?? ''} alt="" size="small" />
                  <div class="choose-products__name">{row.title}</div>
                  <div class="choose-products__orders">
                    <s-text color="subdued">{t('products:planProducts.orders', { count: row.orders })}</s-text>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {loading ? (
            <div class={rows.length ? 'choose-products__more' : 'choose-products__center'}>
              <s-spinner accessibilityLabel={t('admin-shell:shared.loading.results')} />
            </div>
          ) : tab === 'all' && list.state === 'failed' ? (
            <div class="choose-products__center">
              <s-stack gap="small" alignItems="center">
                <s-text>{t('products:errors.loadHeading')}</s-text>
                <s-button
                  onClick={() => void (choice ? load(query, list.rows.length ? list.nextCursor : null) : open())}
                >
                  {t('common:actions.retry')}
                </s-button>
              </s-stack>
            </div>
          ) : rows.length === 0 ? (
            <div class="choose-products__center">
              <s-text color="subdued">{t('products:empty.noProductsFound')}</s-text>
            </div>
          ) : (
            tab === 'all' &&
            list.nextCursor && (
              <div class="choose-products__more">
                <s-button
                  onClick={() => {
                    focusRow.current = list.rows.length;
                    void load(query, list.nextCursor);
                  }}
                >
                  {t('products:planProducts.more')}
                </s-button>
              </div>
            )
          )}
        </div>
        <div class="choose-products__count" role="status">
          {choice && (
            <>
              <strong>
                {t('products:planProducts.selected', { selected: String(selected.length), places: String(places) })}
              </strong>
              {over > 0 && <span>{t('products:planProducts.tooMany', { count: over })}</span>}
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
