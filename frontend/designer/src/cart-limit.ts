import { BUYER_CART_CAPACITY } from '@insignia/contracts';
import { type CustomerMessage, customerMessage } from '@insignia/ui-localization/customer';
import type { ProductConfig } from './config';
import type { Quantities } from './model';

/** Whole names only, in our six languages: any other option is just an option, so the text never uses a wrong word. */
const colorName = /^(colou?rs?|kleur(en)?|farben?|couleurs?|colores|colore|colori)$/i;
const sizeName = /^(sizes?|maat|maten|gr(ö|oe)(ß|ss)en?|tailles?|tallas?|tamaños?|tagli[ae]|misur[ae])$/i;

/** Why the cart can't hold these lines, by the store's options in which the filled fields differ. */
export function cartLimitCause(
  { variantMatrix = [] }: Pick<ProductConfig, 'variantMatrix'>,
  quantities: Quantities,
  lines: number = BUYER_CART_CAPACITY.variants,
): CustomerMessage {
  const keys = Object.keys(quantities).filter((key) => (quantities[key] ?? 0) > 0);
  if (keys.length <= lines) return customerMessage('customer:quantities.cartFull');
  const filled = variantMatrix
    .filter(({ rowId, columnId }) => keys.includes(`${rowId}:${columnId}`))
    .map(({ options = [] }) => options);
  const names = (filled[0] ?? [])
    .filter((_, index) => new Set(filled.map((options) => options[index]?.[1])).size > 1)
    .map(([name]) => name.trim().normalize());
  const colors = names.some((name) => colorName.test(name));
  const sizes = names.some((name) => sizeName.test(name));
  if (!names.length || !names.every((name) => colorName.test(name) || sizeName.test(name)))
    return customerMessage('customer:quantities.tooManyOptions');
  if (colors && sizes) return customerMessage('customer:quantities.tooManyColorsAndSizes');
  return customerMessage(colors ? 'customer:quantities.tooManyColors' : 'customer:quantities.tooManySizes');
}
