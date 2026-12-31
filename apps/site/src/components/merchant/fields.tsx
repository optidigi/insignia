import { useId, useState } from 'preact/hooks';
import type { Translate } from '../navigation';

const icons = {
  back: 'M12 5 7 10l5 5',
  down: 'm6 8 4 4 4-4',
  updown: 'm7 8 3-3 3 3m-6 4 3 3 3-3',
  store: 'M9 5H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-3m-3-7h4v4m0-4-6.5 6.5',
  panel: 'M5.5 4h9A1.5 1.5 0 0 1 16 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 14.5v-9A1.5 1.5 0 0 1 5.5 4ZM8 4v12',
  undo: 'M7.5 4.5 4.5 7.5l3 3m-3-3h7a4 4 0 0 1 0 8H8',
  redo: 'm12.5 4.5 3 3-3 3m3-3h-7a4 4 0 0 0 0 8H12',
  image:
    'M5.5 4h9A1.5 1.5 0 0 1 16 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 14.5v-9A1.5 1.5 0 0 1 5.5 4ZM4 13l3.5-3 3 3 2-1.5L16 14m-3-6.5v.1',
  view: 'M2.5 10S5 5 10 5s7.5 5 7.5 5-2.5 5-7.5 5-7.5-5-7.5-5Zm5.2 0a2.3 2.3 0 1 0 4.6 0 2.3 2.3 0 1 0-4.6 0',
  edit: 'M4 16l.7-3.3L13 4.5 15.5 7l-8.2 8.3Z',
  remove: 'M4 6h12M8 6V4h4v2M5.5 6l.8 10h7.4l.8-10M8.7 9v4m2.6-4v4',
  plus: 'M10 5v10m-5-5h10',
  add: 'M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0m7-3v6m-3-3h6',
  place: 'M10 17s5-4 5-8.5a5 5 0 0 0-10 0C5 13 10 17 10 17Zm-1.6-8.4a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0',
  alert: 'M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0m7-3.5V11m0 2.3v.1',
};
export const Icon = ({ n }: { n: keyof typeof icons }) => (
  <svg aria-hidden="true" viewBox="0 0 20 20">
    <path d={icons[n]} />
  </svg>
);
export function Text({
  label,
  most,
  ...input
}: {
  label: string;
  most?: number;
  value: string;
  onInput: (e: InputEvent & { currentTarget: HTMLInputElement }) => void;
  onBlur?: () => void;
  inputMode?: 'decimal';
  placeholder?: string;
  before?: string;
  after?: string;
  quiet?: boolean;
}) {
  const { before, quiet, after = most && `${input.value.length}/${most}`, ...rest } = input;
  return (
    <label class="field">
      <span class={quiet ? 'sr' : undefined}>
        {label}
        {most && <em aria-hidden="true"> *</em>}
      </span>
      <span class="box">
        {before && <span aria-hidden="true">{before}</span>}
        <input type="text" maxLength={most} autocomplete="off" {...rest} />
        {after && <small aria-hidden="true">{after}</small>}
      </span>
    </label>
  );
}
/** A comma or a point both work. What makes no sense goes back to the last value on leaving the field. */
export function Decimal({
  t,
  value,
  least = 0,
  most = 999,
  digits,
  change,
  ...rest
}: {
  t: Translate;
  label: string;
  value: number | null;
  least?: number;
  most?: number;
  /** Prices always show their cents, and may be empty. */
  digits?: number;
  change: (value: number | null) => void;
  before?: string;
  after?: string;
  quiet?: boolean;
}) {
  const [typed, type] = useState<string>();
  const shown = value === null ? '' : digits ? value.toFixed(digits) : String(Math.round(value * 100) / 100);
  return (
    <Text
      {...rest}
      inputMode="decimal"
      placeholder={digits ? t('Not offered', 'Niet aangeboden') : undefined}
      value={typed ?? shown.replace('.', t('.', ','))}
      onInput={(e) => {
        const text = e.currentTarget.value;
        type(text);
        const next = Number(text.replace(',', '.'));
        if (digits && !text) change(null);
        else if (/^\d{1,3}([.,]\d{0,2})?$/.test(text) && next >= least && next <= most) change(next);
      }}
      onBlur={() => type(undefined)}
    />
  );
}
export function Switch({
  label,
  details,
  checked,
  change,
}: {
  label: string;
  details: string;
  checked: boolean;
  change: (on: boolean) => void;
}) {
  const id = useId();
  return (
    <label class="switch">
      <input
        type="checkbox"
        role="switch"
        aria-checked={checked}
        aria-describedby={id}
        checked={checked}
        onChange={(e) => change(e.currentTarget.checked)}
      />
      <span>
        {label}
        <small id={id}>{details}</small>
      </span>
    </label>
  );
}
