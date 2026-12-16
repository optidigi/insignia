/** Public Designer API. Kept free of style imports so the published declarations need no CSS module support. */

export type { Artwork, Design, Print } from './model';
export type { CartReceipt, CartRequest, DesignerPorts, UploadRequest } from './runtime';
export { Designer, type DesignerProps } from './designer';
export { configSchema, type ProductConfig } from './config';
export { buildShopifyVariantMatrix } from './shopify-variant-matrix';
