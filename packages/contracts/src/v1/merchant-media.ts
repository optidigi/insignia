import { z } from 'zod';
import { editorProductImageSchema } from './selected-product.js';

export const MerchantMediaDescriptorSchema = z.strictObject({
  image: editorProductImageSchema.extend({
    id: z.string().regex(/^upload_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  }),
  previewUrl: z.url().refine((value) => value.startsWith('https://')),
  expiresAt: z.iso.datetime(),
});
export type MerchantMediaDescriptor = z.infer<typeof MerchantMediaDescriptorSchema>;

/** How much of the session token must remain once a photo has arrived, for inspecting and storing it. */
export const MERCHANT_PHOTO_TOKEN_MARGIN_MS = 5_000;
/** The 401 code when it does not. Nothing was stored; it says nothing about the merchant's access. */
export const MERCHANT_PHOTO_LATE = 'PHOTO_LATE';
/** The browser shrinks a photo before it sends it. */
export const MERCHANT_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
