import { useMemo, useRef, useState } from 'preact/hooks';
import type { ProductConfig } from './config';
import { useLocale } from './customer-locale';
import { itemCount } from './item-count';
import { IconX } from './legacy-icons';
import { LiveMessage } from './live-message';
import { isValidQuantity, type Quantities } from './model';
import { type QuantityCell, quantityLayout } from './quantity-layout';
import type { ValidationIssue } from './validation-summary';

interface QuantityEntryProps {
  config: ProductConfig;
  quantities: Quantities;
  colorRows: string[];
  validationIssues: ValidationIssue[];
  onChange: (row: string, size: string, value: number) => void;
  onSelectRow: (row: string) => void;
  onRemoveRow: (row: string, name: string, nameSource?: 'generic-selection') => void;
  onRemoveQuantity: (key: string) => void;
  onAddRow: () => void;
}

/**
 * The quantity a field's text means: 0 when empty, NaN unless it is plain digits. The field is a
 * text input because a number input rewrites or drops typed separators ("1,5" became 15) (#416).
 */
function enteredQuantity(text: string): number {
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/**
 * Keeps a focused quantity, with its error, above the footer and an on-screen keyboard (T4-1). Focus already scrolls
 * the field into its scroll region; a keyboard that only shrinks the visual viewport hides it again, so this repeats
 * on each viewport resize until the field no longer has focus.
 */
function revealAboveFooter(input: HTMLInputElement) {
  const viewport = window.visualViewport;
  const reveal = () => {
    // Also covers a field that was removed while focused, which never fires blur.
    if (document.activeElement !== input) return viewport?.removeEventListener('resize', reveal);
    const footerTop = input.ownerDocument.querySelector('.panel-footer')?.getBoundingClientRect().top ?? Infinity;
    const visibleBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    const field = input.closest('.quantity-field') ?? input;
    const overlap = field.getBoundingClientRect().bottom + 8 - Math.min(footerTop, visibleBottom);
    if (overlap <= 0) return;
    const panel = input.closest('.panel-content');
    if (panel && panel.scrollHeight > panel.clientHeight) panel.scrollBy({ top: overlap });
    else window.scrollBy({ top: overlap });
  };
  viewport?.addEventListener('resize', reveal);
  window.requestAnimationFrame(reveal);
}

export function QuantityEntry({
  config,
  quantities,
  colorRows,
  validationIssues,
  onChange,
  onSelectRow,
  onRemoveRow,
  onRemoveQuantity,
  onAddRow,
}: QuantityEntryProps) {
  const { t, formatLocale } = useLocale();
  const layout = useMemo(() => quantityLayout(config), [config]);
  const cells = useMemo(() => new Map(layout.cells.map((cell) => [`${cell.rowId}:${cell.sizeId}`, cell])), [layout]);
  const [search, setSearch] = useState('');
  const [focusedSize, setFocusedSize] = useState<string | null>(null);
  const entryRef = useRef<HTMLDivElement>(null);
  // Text the shopper typed, per field, while it differs from what the stored quantity would show.
  // Rewriting a field mid-entry moved the caret, so typing "1.5" stored 51 (#416).
  const [typed, setTyped] = useState<Readonly<Record<string, string>>>({});
  // The last + or − result. Typing is already echoed by the field, so it clears this.
  const [stepped, setStepped] = useState<{ count: number } | null>(null);
  const unavailable = Object.entries(quantities).filter(
    ([key, value]) => (value ?? 0) !== 0 && !cells.get(key)?.available,
  );
  const compact = layout.kind === 'compact' || layout.kind === 'single';
  const named = config.optionPresentation?.rowOption.display !== 'swatch' || config.colors.some((row) => !row.hex);
  const searchWords = search.toLocaleLowerCase(formatLocale).trim().split(/\s+/).filter(Boolean);
  const visibleSizes = config.sizes.filter(
    (size) =>
      size.id === focusedSize ||
      searchWords.every((word) => size.label.toLocaleLowerCase(formatLocale).includes(word)) ||
      colorRows.some((row) => (quantities[`${row}:${size.id}`] ?? 0) !== 0),
  );
  const longList = layout.kind === 'list' && config.sizes.length > 12;
  const unnamed = config.colors[0]?.nameSource === 'default-variant';
  /** A one-option product: its only row already has that option's name. */
  const generic = config.colors[0]?.nameSource === 'generic-selection';
  const columnOptionLabel = config.optionPresentation?.columnOption.label ?? t('customer:options.genericLabel');

  function rowName(row: ProductConfig['colors'][number] | undefined): string {
    if (!row) return t('customer:options.genericLabel');
    // The single generic row of a one-option product is named by that option (e.g. "Color").
    return row.nameSource === 'generic-selection'
      ? (config.optionPresentation?.columnOption.label ?? t('customer:options.selectionFallback'))
      : row.name;
  }

  function field(cell: QuantityCell, caption: string | null, stepper: boolean) {
    const row = config.colors.find((row) => row.id === cell.rowId);
    const size = config.sizes.find((size) => size.id === cell.sizeId);
    if (!row || !size) return null;
    const key = `${row.id}:${size.id}`;
    const target = `quantity-${row.id}-${size.id}`;
    const value = quantities[key] ?? 0;
    const invalid = !isValidQuantity(value, config.maxQuantity);
    const issue = validationIssues.find((issue) => issue.target === target);
    const error = invalid
      ? t('customer:quantities.useWholeNumbers', { maxQuantity: config.maxQuantity })
      : issue?.message;
    // Typed text shows while it still means the stored quantity: during entry, and after blur when
    // it is invalid. A quantity changed elsewhere (stepper, restore) replaces it.
    const text = typed[key];
    const shown = !cell.available
      ? ''
      : text !== undefined && Object.is(enteredQuantity(text), value)
        ? text
        : Number.isFinite(value)
          ? `${value || (stepper ? 0 : '')}`
          : '';
    const name = unnamed
      ? t('customer:quantities.productFieldLabel', { productName: config.productName })
      : t('customer:quantities.fieldLabel', { rowName: rowName(row), sizeLabel: size.label });
    // At a limit the button only says it is disabled and Tab skips it: a really disabled one would drop the keyboard
    // of the buyer who pressed it.
    const atMinimum = value <= 0;
    const atMaximum = value >= config.maxQuantity;
    function step(next: number) {
      if (next < 0 || next > config.maxQuantity) return;
      onChange(cell.rowId, cell.sizeId, next);
      setStepped({ count: next });
    }
    const input = (
      <input
        id={target}
        type="text"
        inputMode="numeric"
        name={`${row.id}-${size.id}-quantity`}
        disabled={!cell.available}
        title={!cell.available ? t('customer:quantities.unavailableForSelection') : undefined}
        autoComplete="off"
        aria-label={name}
        aria-invalid={invalid || !!issue || undefined}
        aria-describedby={error ? `${target}-error` : undefined}
        value={shown}
        placeholder={cell.available ? '0' : '—'}
        onFocus={(event) => {
          setFocusedSize(size.id);
          onSelectRow(row.id);
          event.currentTarget.select();
          revealAboveFooter(event.currentTarget);
        }}
        onBlur={() => {
          setFocusedSize(null);
          // Valid text settles to the stored quantity ("012" shows 12); invalid text stays visible.
          setTyped((current) => {
            const text = current[key];
            if (text === undefined || !Number.isFinite(enteredQuantity(text))) return current;
            const next = { ...current };
            delete next[key];
            return next;
          });
        }}
        onInput={(event) => {
          const text = event.currentTarget.value;
          setTyped((current) => ({ ...current, [key]: text }));
          setStepped(null);
          onChange(row.id, size.id, enteredQuantity(text));
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const panel = event.currentTarget.closest('.panel-content');
          const fields = Array.from(
            panel?.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]:enabled') ?? [],
          );
          const next =
            fields[fields.indexOf(event.currentTarget) + 1] ??
            panel?.parentElement?.querySelector<HTMLButtonElement>('.panel-footer .primary-button');
          next?.focus();
        }}
      />
    );
    return (
      <div className={`quantity-field${!cell.available ? ' unavailable-size' : ''}`} key={key}>
        {caption !== null && <label htmlFor={target}>{caption}</label>}
        {stepper ? (
          <fieldset className="quantity-stepper" aria-label={name}>
            <button
              type="button"
              aria-label={t('customer:quantities.decreaseQuantity', { quantityName: name })}
              disabled={invalid || !cell.available}
              aria-disabled={atMinimum || undefined}
              tabIndex={atMinimum ? -1 : undefined}
              onClick={() => step(value - 1)}
            >
              −
            </button>
            {input}
            <button
              type="button"
              aria-label={t('customer:quantities.increaseQuantity', { quantityName: name })}
              disabled={invalid || !cell.available}
              aria-disabled={atMaximum || undefined}
              tabIndex={atMaximum ? -1 : undefined}
              onClick={() => step(value + 1)}
            >
              +
            </button>
          </fieldset>
        ) : (
          input
        )}
        {error && (
          <p className="quantity-error" id={`${target}-error`} role="status">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div ref={entryRef} className={`quantity-entry quantity-entry-${layout.kind}`} data-quantity-layout={layout.kind}>
      <div className="section-heading">
        <h2>{t('customer:quantities.heading')}</h2>
      </div>
      {unavailable.length > 0 && (
        <section
          id="quantity-unavailable-selections"
          tabIndex={-1}
          className="quantity-recovery"
          aria-label={t('customer:quantities.unavailableSelections')}
        >
          <h3>{t('customer:quantities.unavailableSelections')}</h3>
          {unavailable.map(([key, value]) => {
            const [rowId, sizeId] = key.split(':');
            const row = config.colors.find((row) => row.id === rowId);
            const size = config.sizes.find((size) => size.id === sizeId);
            const name =
              row && size
                ? unnamed
                  ? config.productName
                  : t('customer:quantities.selectionName', {
                      rowName: rowName(row),
                      sizeLabel: size.label,
                    })
                : t('customer:quantities.unavailableSelection');
            return (
              <div className="quantity-recovery-row" key={key}>
                <span>
                  <strong>{name}</strong>
                  <small>
                    {isValidQuantity(value ?? 0, config.maxQuantity)
                      ? t('customer:quantities.quantityCount', itemCount(value ?? 0, formatLocale))
                      : t('customer:quantities.checkQuantity')}
                  </small>
                </span>
                <button
                  type="button"
                  aria-label={t('customer:quantities.removeQuantity', {
                    selectionName: name,
                  })}
                  onClick={() => {
                    onRemoveQuantity(key);
                    window.requestAnimationFrame(() =>
                      (
                        entryRef.current?.querySelector<HTMLElement>(
                          'input[inputmode="numeric"]:enabled, .quantity-recovery-row button',
                        ) ?? document.getElementById('design-controls')
                      )?.focus(),
                    );
                  }}
                >
                  {t('customer:quantities.remove')}
                </button>
              </div>
            );
          })}
        </section>
      )}
      {compact ? (
        <div className="compact-quantities">
          {layout.cells.map((cell) => {
            if (unavailable.some(([key]) => key === `${cell.rowId}:${cell.sizeId}`)) return null;
            const row = config.colors.find((row) => row.id === cell.rowId);
            const size = config.sizes.find((size) => size.id === cell.sizeId);
            if (!row || !size) return null;
            const primary = config.sizes.length > 1 ? size.label : rowName(row);
            const secondary = config.sizes.length > 1 ? rowName(row) : size.label;
            return (
              <div className="compact-quantity-row" key={`${row.id}:${size.id}`}>
                {!unnamed && (
                  <div className="compact-quantity-identity">
                    <strong>{primary}</strong>
                    <span>{secondary}</span>
                  </div>
                )}
                {cell.available ? (
                  field(cell, null, true)
                ) : (
                  <span className="quantity-unavailable">
                    {t(cell.soldOut ? 'customer:quantities.soldOut' : 'customer:chrome.unavailable')}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <>
          {longList && (
            <label className="quantity-search">
              {generic ? t('customer:quantities.searchOptions') : columnOptionLabel}
              <input
                type="search"
                placeholder={generic ? undefined : t('customer:quantities.searchOptions')}
                value={search}
                onInput={(event) => setSearch(event.currentTarget.value)}
              />
            </label>
          )}
          {colorRows.map((rowId) => {
            const row = config.colors.find((row) => row.id === rowId);
            if (!row) return null;
            const count = config.sizes.reduce((sum, size) => {
              const value = quantities[`${row.id}:${size.id}`] ?? 0;
              return sum + (isValidQuantity(value, config.maxQuantity) ? value : 0);
            }, 0);
            return (
              <div className="quantity-card" key={rowId}>
                <div className="quantity-card-heading">
                  <div className="quantity-group-name">
                    {!named && <span className="mini-swatch" style={{ background: row.hex }} />}
                    <strong>{rowName(row)}</strong>
                  </div>
                  <span className="quantity-group-count">
                    {count > 0 ? t('customer:quantities.quantityCount', itemCount(count, formatLocale)) : ''}
                  </span>
                  {colorRows.length > 1 && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('customer:quantities.removeRowItems', {
                        rowName: rowName(row),
                      })}
                      onClick={() =>
                        onRemoveRow(
                          row.id,
                          row.name,
                          row.nameSource === 'generic-selection' ? row.nameSource : undefined,
                        )
                      }
                    >
                      <IconX size={15} />
                    </button>
                  )}
                </div>
                {!generic && <span className="quantity-axis-label">{columnOptionLabel}</span>}
                <div className={layout.kind === 'list' ? 'quantity-choice-list' : 'quantity-grid'}>
                  {visibleSizes.map((size) => {
                    const cell = cells.get(`${row.id}:${size.id}`);
                    return cell?.soldOut ? (
                      <div className="quantity-sold-out" key={`${row.id}:${size.id}`}>
                        <span>{size.label}</span>
                        <span>{t('customer:quantities.soldOut')}</span>
                      </div>
                    ) : cell ? (
                      field(cell, size.label, false)
                    ) : (
                      <div className="quantity-missing" key={`${row.id}:${size.id}`}>
                        <span>{size.label}</span>
                        <span>
                          <span aria-hidden="true">—</span>
                          <span className="sr-only">
                            {config.variantMatrix
                              ? t('customer:quantities.notOffered')
                              : t('customer:quantities.unavailableForSelection')}
                          </span>
                        </span>
                      </div>
                    );
                  })}
                </div>
                {visibleSizes.length === 0 && (
                  <p className="quantity-no-results" role="status">
                    {t('customer:quantities.noMatchingOptions')}
                  </p>
                )}
              </div>
            );
          })}
          {colorRows.length < config.colors.length && (
            <button type="button" className="add-colour" onClick={onAddRow}>
              {t('customer:quantities.addOption')}
            </button>
          )}
        </>
      )}
      {!layout.cells.some((cell) => cell.available) && (
        <p className="quantity-no-results" role="status">
          {t('customer:quantities.noOptionsAvailable')}
        </p>
      )}
      <LiveMessage
        event={stepped}
        text={stepped ? t('customer:quantities.quantityCount', itemCount(stepped.count, formatLocale)) : ''}
      />
    </div>
  );
}
