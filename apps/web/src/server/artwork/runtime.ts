import type { ArtworkHttpServices } from './http.js';
import { createProductionArtworkServices } from './production.js';

let configured: ArtworkHttpServices | undefined;
let pending: Promise<ArtworkHttpServices | undefined> | undefined;
export async function artworkServices(): Promise<ArtworkHttpServices | undefined> {
  if (configured) return configured;
  if (!pending)
    pending = createProductionArtworkServices()
      .then((value) => {
        configured = value;
        return value;
      })
      .catch(() => {
        pending = undefined;
        return undefined;
      });
  return pending;
}
