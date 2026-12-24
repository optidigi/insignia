import { productNumber } from './product-number.ts';

export interface PickedProduct {
  id: string;
  title: string;
  images?: { originalSrc?: string }[];
}
type ResourcePicker = (options: {
  type: 'product';
  action: 'select';
  /** A number is the most products that can be chosen. */
  multiple: false | number;
  selectionIds?: { id: string }[];
  filter: { variants: false; hidden: true; archived: false; query: string };
}) => Promise<PickedProduct[] | undefined>;

function resourcePicker(): ResourcePicker | undefined {
  const picker = (window as unknown as { shopify?: { resourcePicker?: unknown } }).shopify?.resourcePicker;
  return typeof picker === 'function' ? (picker as ResourcePicker) : undefined;
}

export const productPickerAvailable = (): boolean => !!resourcePicker();

/** Shopify's own product picker. Undefined when the merchant cancels; throws when it cannot open or answer. */
export async function pickProducts(options: {
  multiple: false | number;
  selectionIds?: { id: string }[];
}): Promise<PickedProduct[] | undefined> {
  const picker = resourcePicker();
  if (!picker) throw new Error('Product picker unavailable');
  // No `draft` filter: draft products are listed, with Shopify's Draft badge. Gift cards can't be customized.
  const selected = await picker({
    type: 'product',
    action: 'select',
    ...options,
    filter: { variants: false, hidden: true, archived: false, query: 'gift_card:false' },
  });
  if (selected?.some(({ id }) => !productNumber(id))) throw new Error('Invalid product selection');
  return selected;
}
