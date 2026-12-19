import type { ComponentProps } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { canonicalPriceText, parsePrice } from '../methods/method-workflow-prices.mts';
import { useAdminLocale } from '../shared/admin-i18n.js';
import { canonicalDecimalText, localizedDecimalText } from '../shared/decimal-input.mts';

type TextFieldProps = ComponentProps<'s-text-field'>;
type Props = Omit<TextFieldProps, 'value' | 'onInput' | 'onChange' | 'ref'> & {
  value: string;
  /** Called with the typed text on every edit, and with its canonical form when the merchant leaves the field. */
  onValue(text: string): void;
  /** Called after the merchant leaves the field or presses Enter, with the settled text. */
  onCommit?(text: string): void;
  /** `price` settles a valid entry to exact two-decimal text; `number` only unifies the separator. */
  kind?: 'price' | 'number';
};

/**
 * A Polaris text field for merchant decimals. Browsers discard a typed "," in a number input before the page sees
 * it ("7,5" would arrive as 75), so these fields keep the text and the shared decimal parser reads it. Polaris
 * does not forward `inputMode`, so the decimal keypad is requested on the rendered input directly.
 * Values stay dot text; only the settled text on screen uses the app language's separator.
 */
export function DecimalField({ onValue, onCommit, kind = 'number', value, ...field }: Props) {
  const { formatLocale } = useAdminLocale();
  // While the merchant types, the field keeps their exact text; rewriting it would move the caret.
  const [typing, setTyping] = useState<string | null>(null);
  // The value before the current edit. Typing back what the field showed for it is no change.
  const before = useRef(value);
  const host = useRef<HTMLElementTagNameMap['s-text-field']>(null);
  useLayoutEffect(() => {
    const input = host.current?.shadowRoot?.querySelector('input');
    if (input) input.inputMode = 'decimal';
  }, []);
  // Text that will be refused is kept exactly as typed.
  const shown = (text: string) =>
    kind === 'price' && parsePrice(text).kind === 'invalid' ? text : localizedDecimalText(text, formatLocale);
  const settle = kind === 'price' ? canonicalPriceText : canonicalDecimalText;
  return (
    <s-text-field
      {...field}
      ref={host}
      value={typing === value ? value : shown(value)}
      onInput={(event) => {
        const typed = event.currentTarget.value;
        if (typing !== value) before.current = value;
        setTyping(typed);
        onValue(typed === shown(before.current) ? before.current : typed);
      }}
      onChange={(event) => {
        const typed = event.currentTarget.value;
        const settled = settle(typed);
        setTyping(null);
        if (settled !== typed) onValue(settled);
        onCommit?.(settled);
      }}
    />
  );
}
