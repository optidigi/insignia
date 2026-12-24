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
  /** Called after the merchant leaves the field or presses Enter, with the settled text. */
  onCommit?(text: string): void;
  /** Makes it a price in this currency: a valid entry settles to exact text with the currency's decimals. */
  currency?: string;
  /** What the value means, for screen readers. It is read with the field, not at every key. */
  description?: string;
};

/**
 * A Polaris text field for merchant decimals. Browsers discard a typed "," in a number input before the page sees
 * it ("7,5" would arrive as 75), so these fields keep the text and the shared decimal parser reads it. Polaris
 * does not forward `inputMode`, so the decimal keypad is requested on the rendered input directly.
 * Values stay dot text; only the settled text on screen uses the app language's separator.
 */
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
  // Text that will be refused is kept exactly as typed.
  const shown = (text: string) =>
    currency ? shownPriceText(text, currency, formatLocale) : localizedDecimalText(text, formatLocale);
  const settle = (typed: string) =>
    currency ? typedPriceText(typed, currency, formatLocale) : canonicalDecimalText(typed);
  const canonical = (text: string) => (currency ? canonicalPriceText(text, currency) : canonicalDecimalText(text));
  // Text back at what the field showed before typing is not a new value.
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
