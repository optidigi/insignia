import type { ComponentProps } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  canonicalPriceText,
  currencyPrefix,
  hasDecimals,
  shownPriceText,
  typedPriceText,
} from '../methods/method-workflow-prices.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { canonicalDecimalText, localizedDecimalText } from '../shared/decimal-input.mts';

type TextFieldProps = ComponentProps<'s-text-field'>;
type Props = Omit<TextFieldProps, 'value' | 'prefix' | 'onInput' | 'onChange' | 'ref'> & {
  value: string;
  /** Called on every edit with the canonical form of the typed text, or with the text itself while it is unreadable. */
  onValue(text: string): void;
  onCommit?(text: string): void;
  currency?: string;
  description?: string;
};

/** Browsers discard a typed "," in a number input ("7,5" arrives as 75), so this is a text field. Polaris doesn't
 * forward `inputMode`, so it is set on the rendered input. */
export function DecimalField({ onValue, onCommit, currency, description, value, ...field }: Props) {
  const { formatLocale } = useAdminLocale();
  // While the merchant types, the field keeps their exact text; rewriting it would move the caret.
  const [typing, setTyping] = useState<string | null>(null);
  const unsettled = useRef<string | null>(null);
  const started = useRef(value);
  const host = useRef<HTMLElementTagNameMap['s-text-field']>(null);
  useLayoutEffect(() => {
    const input = host.current?.shadowRoot?.querySelector('input');
    if (input) input.inputMode = currency && !hasDecimals(currency) ? 'numeric' : 'decimal';
  }, [currency]);
  useLayoutEffect(() => {
    const input = host.current?.shadowRoot?.querySelector('input');
    if (input) input.ariaDescription = description || null;
  }, [description]);
  const shown = (text: string) =>
    currency ? shownPriceText(text, currency, formatLocale) : localizedDecimalText(text, formatLocale);
  const settle = (typed: string) =>
    currency ? typedPriceText(typed, currency, formatLocale) : canonicalDecimalText(typed);
  const canonical = (text: string) => (currency ? canonicalPriceText(text, currency) : canonicalDecimalText(text));
  const stored = (typed: string) => (settle(typed) === canonical(started.current) ? started.current : settle(typed));
  const commit = (typed: string) => {
    const entered = unsettled.current;
    unsettled.current = null;
    setTyping(null);
    // An undo can replace the typed text while the field keeps focus. What it shows then may be rounded.
    if (entered === typed) onCommit?.(stored(typed));
  };
  return (
    <s-text-field
      {...field}
      prefix={currency && currencyPrefix(currency, formatLocale)}
      ref={host}
      value={typing !== null && settle(typing) === canonical(value) ? typing : shown(value)}
      onInput={(event) => {
        const typed = event.currentTarget.value;
        if (unsettled.current === null) started.current = value;
        unsettled.current = typed;
        setTyping(typed);
        onValue(stored(typed));
      }}
      onChange={(event) => commit(event.currentTarget.value)}
      // A number typed back to what it was sends no change event, so leaving the field settles it too.
      onBlur={(event) => commit(event.currentTarget.value)}
    />
  );
}
