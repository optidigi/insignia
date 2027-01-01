import type { UninstallReason } from '@insignia/contracts';
import type { DurableCore } from '@insignia/database';
import { webObservability } from './observability.ts';

/** The choices of Shopify's list (its developer changelog, 29 April 2026), in letters only. */
const CHOICES: ReadonlyMap<string, UninstallReason> = new Map([
  ['not satisfied with app features', 'features'],
  ['too expensive', 'too_expensive'],
  ['not using app now', 'not_using'],
  ['store is closing or pausing', 'closing_or_pausing'],
  ['testing multiple apps', 'testing_apps'],
  ['not working properly with store', 'not_working'],
  ['not satisfied with customer support', 'support'],
  ['other', 'other'],
  ['other please specify', 'other'],
]);

/** Shopify gives a list with commas; the first choice that says something counts. Null: none that we know. */
export function uninstallReason(reasons: string): UninstallReason | null {
  const known = reasons.split(',').flatMap((reason) => {
    const words = reason
      .toLowerCase()
      .replace(/[^a-z]+/g, ' ')
      .trim();
    return CHOICES.get(words) ?? [];
  });
  return known.find((reason) => reason !== 'other') ?? known[0] ?? null;
}

/** Asks Shopify why one store left. Apart from the uninstall itself, so a failure only means that it is asked again. */
export async function askUninstallReason(
  core: Pick<DurableCore, 'uninstallReasons'>,
  read: (shopGid: string, since: string) => Promise<string | null>,
): Promise<void> {
  let shopId: string | undefined;
  try {
    const left = await core.uninstallReasons.claim();
    if (!left) return;
    shopId = left.shopId;
    const answer = await read(left.shopGid, left.since);
    if (!answer) return;
    const reason = uninstallReason(answer);
    if (!reason) webObservability.logger.warn('uninstall_reason_unknown', { shopId });
    await core.uninstallReasons.keep(left, reason ?? 'other');
  } catch {
    webObservability.logger.warn('uninstall_reason_not_saved', shopId ? { shopId } : {});
  }
}
