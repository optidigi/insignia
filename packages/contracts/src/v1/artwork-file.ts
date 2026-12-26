export type ArtworkUploadMime = 'image/png' | 'image/jpeg' | 'image/svg+xml';

const MIME_ALIASES: Readonly<Record<string, ArtworkUploadMime>> = {
  'image/png': 'image/png',
  'image/x-png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/svg+xml': 'image/svg+xml',
};
const EXTENSIONS: Readonly<Record<string, ArtworkUploadMime>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  svg: 'image/svg+xml',
};
/** For browser checks and messages. Server, inspector and database limits are never lower (limits.test.mts). */
export const ARTWORK_MAX_MIB = 20;
export const ARTWORK_MAX_BYTES = ARTWORK_MAX_MIB * 1024 * 1024;
/** The time a shopper's connection has to send the file. */
export const ARTWORK_UPLOAD_LINK_MS = 600_000;
export const ARTWORK_MAX_EDGE_PX = 12_000;
export const ARTWORK_MAX_MEGAPIXELS = 50;
export const ARTWORK_MAX_PIXELS = ARTWORK_MAX_MEGAPIXELS * 1_000_000;

/** Extensions cover platforms that report an empty or alias MIME type. */
export const ARTWORK_UPLOAD_ACCEPT = 'image/png,image/jpeg,image/svg+xml,.png,.jpg,.jpeg,.jfif,.svg';

/** Browsers often report an empty or alias `File.type`; the server detects the type, so this is only a hint. */
export function artworkUploadMime(file: { readonly name: string; readonly type: string }): ArtworkUploadMime | null {
  const declared = MIME_ALIASES[file.type.trim().toLowerCase()];
  if (declared) return declared;
  const extension = /\.([A-Za-z0-9]+)$/.exec(file.name)?.[1]?.toLowerCase();
  return (extension && EXTENSIONS[extension]) || null;
}
