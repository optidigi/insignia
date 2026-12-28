import type { BuyerFailureDiagnostic, ErrorStore } from '@insignia/observability';
import { adminJson } from '../admin/http.ts';
import { type ArtworkHttpServices, recordBuyerUnexpected } from './http.ts';

export async function handleGuestArtworkSession(
  request: Request,
  dependencies: {
    services(): Promise<Pick<ArtworkHttpServices, 'issueGuest' | 'guestShopDomain'> | undefined>;
    recordBuyerFailure?(failure: BuyerFailureDiagnostic): void;
  },
): Promise<Response> {
  let store: ErrorStore | undefined;
  try {
    const services = await dependencies.services();
    if (!services?.issueGuest) return adminJson(503, { error: 'Artwork session unavailable' });
    const shopDomain = await services.guestShopDomain?.(request);
    if (shopDomain) store = { shopDomain };
    const result = await services.issueGuest(request);
    // The derived server-side scope never reaches the browser.
    return result
      ? adminJson(200, { token: result.token, expiresAt: result.expiresAt })
      : adminJson(401, { error: 'Artwork session denied' });
  } catch (error) {
    recordBuyerUnexpected(dependencies.recordBuyerFailure, 'artwork-session', error, { store });
    return adminJson(503, { error: 'Artwork session unavailable' });
  }
}
