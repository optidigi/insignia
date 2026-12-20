import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { filterColors } from './color-search';
import { FloatingSearch } from './compact-fields';
import type { ProductConfig } from './config';
import { useLocale } from './customer-locale';
import { swatchInk } from './garment-preview';
import { IconCheck } from './legacy-icons';
import { LiveMessage } from './live-message';
import { resolveOptionPresentation } from './option-presentation';

interface ColorPickerProps {
  colors: ProductConfig['colors'];
  selected: string;
  presentation?: ProductConfig['optionPresentation'];
  onChoose: (id: string) => void;
}

export function ColorPicker({ colors, selected, presentation, onChoose }: ColorPickerProps) {
  const { t, formatLocale } = useLocale();
  const [query, setQuery] = useState('');
  const resultsId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const optionPresentation = resolveOptionPresentation(presentation);
  const rowOption = optionPresentation.rowOption;
  const isNamedChoice = rowOption.display === 'named-choice' || colors.some((choice) => !choice.hex);
  const filtered = filterColors(colors, query, formatLocale);
  const optionLabel =
    optionPresentation.rowOption.labelSource === 'generic-selection'
      ? t('customer:options.selectionFallback')
      : (presentation?.rowOption.label ?? t('customer:options.genericLabel'));

  function colorName(color: ProductConfig['colors'][number]): string {
    return color.nameSource === 'generic-selection' ? t('customer:options.selectionFallback') : color.name;
  }
  useLayoutEffect(() => {
    if (query.trim()) {
      resultsRef.current?.scrollTo({ top: 0 });
      return;
    }
    // The parent opens the native dialog after mount, so reveal the selection
    // once the dialog has layout, including selections late in a long palette.
    const frame = requestAnimationFrame(() => selectedRef.current?.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [query]);

  return (
    <div className="color-picker">
      <FloatingSearch
        label={t('customer:options.search')}
        clearLabel={t('customer:options.clearSearch')}
        name="option-search"
        value={query}
        onChange={setQuery}
        controls={resultsId}
        inputRef={inputRef}
      />
      <LiveMessage
        text={
          query.trim()
            ? t('customer:options.optionResults', {
                filteredCount: filtered.length,
                totalCount: colors.length,
              })
            : ''
        }
      />
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users can scroll the results without visiting each option. */}
      <section className="color-results" ref={resultsRef} id={resultsId} aria-label={optionLabel} tabIndex={0}>
        <fieldset className={`color-grid${isNamedChoice ? ' named-choice-grid' : ''}`} aria-label={optionLabel}>
          {filtered.map((color) => (
            <button
              type="button"
              className={`color-option${isNamedChoice ? ' named-choice-option' : ''}`}
              key={color.id}
              ref={color.id === selected ? selectedRef : null}
              aria-pressed={selected === color.id}
              onClick={() => onChoose(color.id)}
            >
              {isNamedChoice ? (
                <>
                  <span className="named-choice-label">{colorName(color)}</span>
                  {selected === color.id && <IconCheck size={16} className="named-choice-check" />}
                </>
              ) : (
                <>
                  <span className="color-dot" style={{ background: color.hex }}>
                    {selected === color.id && (
                      <IconCheck size={15} style={{ color: swatchInk(color.hex ?? '#ffffff') }} />
                    )}
                  </span>
                  <span>{colorName(color)}</span>
                </>
              )}
            </button>
          ))}
        </fieldset>
        {filtered.length === 0 && (
          <div className="empty-color-search">
            <p>{t('customer:options.noMatchingOptions')}</p>
            <button
              type="button"
              className="text-action"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              {t('customer:options.clearSearchAction')}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
