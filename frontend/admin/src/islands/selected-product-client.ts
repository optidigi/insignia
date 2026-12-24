import {
  AdminConfigViewSchema,
  MerchantDraftSchema,
  MerchantPreferencesViewSchema,
  type SelectedProductSetup,
  SelectedProductSetupSchema,
} from '@insignia/contracts';
import { z } from 'zod';
import { placementDraftEqual } from '../placement/placement-draft.mts';

import { authenticatedJson, isShopifyBusy, sendKeyed } from '../shared/admin-request.ts';
import type { ConfigView, PublicationState } from '../shared/admin-view.ts';
import { configRejectionFrom, EDIT_PERMISSION_REQUIRED } from '../shared/config-rejection.ts';
import { productNumber } from '../shared/product-number.ts';
import {
  isMerchantPublicationContinuing,
  isMerchantPublicationOperatorBlocked,
  isMerchantPublicationSettledFailure,
  isMerchantPublicationStopped,
} from './publication-state.ts';

// Compare persisted JSON values without depending on database object-key order.
const sameJson = (first: unknown, second: unknown) =>
  placementDraftEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(second)));
const cellKey = (placementId: string, sizeId: string) => JSON.stringify([placementId, sizeId]);
/**
 * #914: a save stores each library-bound Method in the server's reconciled form. From the binding, that form adds
 * the Method's `translations` and `explanation` and each bound cell's price (in `size.prices`) when the editor
 * left them out, for example on a new setup or a newly added Method. The added fields come from the editor's own
 * binding, so they change no inherited default. The comparison fills only absent fields, on both sides, from each
 * side's own binding. A value either side holds is kept, so a value the save changed still counts as a change.
 * The server's reconciliation normally fills the saved side already, so filling it is a symmetry-keeping no-op.
 */
function withBindingFields(setup: SelectedProductSetup): SelectedProductSetup {
  const filled = structuredClone(setup);
  for (const [localId, binding] of Object.entries(filled.methodBindings)) {
    const method = filled.product.methods.find((entry) => entry.id === localId);
    if (!method) continue;
    method.explanation ??= binding.explanation.value;
    method.translations ??= Object.fromEntries(
      Object.entries(binding.translations).map(([locale, fields]) => [
        locale,
        {
          ...(fields.name ? { name: fields.name.value } : {}),
          ...(fields.explanation ? { explanation: fields.explanation.value } : {}),
        },
      ]),
    );
    for (const view of filled.product.views)
      for (const placement of view.placements)
        if (placement.methodIds.includes(localId))
          for (const size of placement.sizes) {
            const field = binding.prices[cellKey(placement.id, size.id)];
            if (field && !Object.hasOwn(size.prices, localId)) size.prices[localId] = field.value;
          }
  }
  return filled;
}
class SelectedPayloadError extends Error {}
const maxBodyBytes = 1_048_576;
function jsonBody(value: unknown) {
  const encoded = JSON.stringify(value);
  if (new TextEncoder().encode(encoded).byteLength > maxBodyBytes)
    throw new SelectedPayloadError(
      'This setup exceeds the qualified save size. Reduce images, translated text or configured combinations.',
    );
  return encoded;
}

/** `resendValidityMs`: the session-token validity a resent publish waits for (#468). */
type Request = (path: string, init?: RequestInit, resendValidityMs?: number) => Promise<unknown>;
type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const custodyBase = z.strictObject({
  authority: z.string(),
  key: z.uuid(),
  expiresAt: z.number(),
  publish: z.boolean(),
  stage: z.enum(['create', 'save', 'publish']),
  configId: z.string().nullable(),
  draftVersion: z.string().nullable(),
  installationGeneration: z.string(),
  acceptedRevisionId: z.string().nullable().optional(),
});
const journalSchema = custodyBase.extend({ setup: SelectedProductSetupSchema, draft: MerchantDraftSchema.nullable() });
const markerSchema = custodyBase.extend({ requiresReconciliation: z.literal(true) });
const custodySchema = z.union([journalSchema, markerSchema]);
/** #656: asked for with X-Insignia-Save-Result, the save answer also carries the saved view, read after the save
 * committed, so the save needs no editor read after it. A server that could not read it, or a replay from before
 * this, answers with the version alone, and the editor reads the view itself. */
const savedSchema = z.strictObject({
  kind: z.literal('saved'),
  draftVersion: z.string(),
  view: AdminConfigViewSchema.optional(),
});
/** #713: the create answer, asked for with X-Insignia-Create-Result, carries the created draft, its version and installation, so the first save needs no
 * editor read in between. A replay of a receipt from before this answers with the config id alone. */
const createdSchema = z.union([
  z.strictObject({
    kind: z.literal('created'),
    configId: z.string(),
    draftVersion: z.string(),
    installationGeneration: z.string(),
    draft: MerchantDraftSchema,
  }),
  z.strictObject({ kind: z.literal('created'), configId: z.string() }),
]);
const acceptedSchema = z.object({ kind: z.literal('accepted'), state: z.string(), revisionId: z.string().optional() });
const resendSchema = z.object({
  kind: z.literal('resend'),
  revisionId: z.string().optional(),
  minimumValidityMs: z.number(),
  /** #1161: the server is stopping for a deploy; the next one takes the request after this wait. */
  retryAfterMs: z.number().optional(),
});
const preparingSchema = z.object({ storePreparingUntil: z.string().optional() });
const publishSchema = z.discriminatedUnion('kind', [acceptedSchema, resendSchema]);
// Each resend waits for a new session token; the server makes progress with every one. Counted per
// run of consecutive `resend` answers: an `accepted` answer in between shows the request is advancing.
const maxResends = 3;
/** A publish the server accepted but left in progress (it stopped making progress or waits for
 * Shopify) advances only when the same request is sent again; nothing advances it in the background.
 * The editor re-sends it at this cadence, within this overall bound, before offering Retry. */
const PUBLICATION_CONTINUE_INTERVAL_MS = 5_000;
const PUBLICATION_CONTINUE_LIMIT_MS = 5 * 60_000;

/** `takeOff` takes customization off the product instead of publishing the draft. The server remembers which of the two
 * a request key was, so continuing one always sends a publish. */
type PublishCommand = {
  requestKey: string;
  authority: string;
  configId: string;
  draftVersion: string;
  takeOff?: boolean;
};

/** Local custody contains only the exact unresolved write intent, never an authoritative product draft. */
export class SelectedProductReviewChanged extends Error {
  readonly view: ConfigView;
  constructor(view: ConfigView) {
    super('Inherited defaults changed. Review the saved draft before publishing.');
    this.view = view;
  }
}

/** The server still carries the publication, but this editor stopped continuing it (#468 resends, or the
 * auto-continue bound). Custody stays; Retry continues the original request. */
export class SelectedProductPublicationInProgress extends Error {
  constructor() {
    super('Publication is still in progress');
  }
}

/** #713: a write the server refused, before any effect of that request, because this session lost edit
 * permission but can still read. The editor stays open with its draft. `repeated`: this write had already sent
 * the same idempotency key, so an earlier send may have had an effect. */
class SelectedProductEditRefused extends Error {
  readonly repeated: boolean;
  constructor(repeated: boolean, cause: unknown) {
    super('Edit permission required', { cause });
    this.repeated = repeated;
  }
}
const editPermissionRefused = (error: unknown) =>
  !!error &&
  typeof error === 'object' &&
  'status' in error &&
  error.status === 403 &&
  'code' in error &&
  error.code === EDIT_PERMISSION_REQUIRED;

export class SelectedProductPublicationBlocked extends Error {
  readonly view: ConfigView;
  constructor(view: ConfigView) {
    super(view.config?.publishEligibility.reason ?? 'Publication requires review.');
    this.view = view;
  }
}

export function createSelectedProductClient(input: {
  productId: string;
  request?: Request;
  storage: StoragePort;
  now?: () => number;
  newKey?: () => string;
  onDenied?: () => void;
  /** The edit permission this editor observed changed (a status read, or a write refused for it). */
  onEditPermission?: (canEdit: boolean) => void;
  wait?: (ms: number) => Promise<void>;
}) {
  const number = productNumber(input.productId);
  if (!number) throw new Error('Invalid product identity');
  const endpoint = `/api/admin/products/${number}/config`;
  const transport: Request =
    input.request ?? ((path, init, resendValidityMs) => authenticatedJson(path, init, false, resendValidityMs));
  const now = input.now ?? Date.now;
  const wait = input.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let current: ConfigView | null = null;
  /** The shop and setup authority this editor loaded, and the edit permission last observed with them. */
  let scope: { shop: string; authority: string; canEdit: boolean } | null = null;
  let busy = false;
  /** Writes started so far: a status read that one overtakes is discarded. */
  let writes = 0;
  let publicationReached = false;
  let disposed = false;
  let unverified = false;
  /** The idempotency keys the running write has sent; null outside a write. */
  let sentKeys: Set<string> | null = null;
  /** The BUSY answer to a key this write had not sent before: that key had no effect. */
  let refusedBusy: unknown = null;
  /** The running write sends a key again whose first answer never came, from this write or an earlier one. */
  let resumed = false;
  /** The key of the last write this editor made itself, so its edits are still on this page. */
  let ownKey: string | null = null;
  /** A configuration this editor created and has not read back yet (#713). */
  let created: { configId: string; installationGeneration: string } | null = null;
  function assertCurrent() {
    if (disposed) throw new Error('Product context is no longer available');
  }
  function dispose(denied = false) {
    if (disposed) return;
    if (denied && scope) {
      // Retain the operation identity for reconciliation, without retaining private draft contents.
      try {
        const raw = input.storage.getItem(key());
        if (raw) input.storage.setItem(key(), JSON.stringify(asMarker(custodySchema.parse(JSON.parse(raw)))));
      } catch {
        /* Unavailable custody must never enable another write. */
      }
    }
    disposed = true;
    current = null;
    if (denied) input.onDenied?.();
  }
  function editPermission(canEdit: boolean) {
    if (!scope || scope.canEdit === canEdit) return;
    scope.canEdit = canEdit;
    input.onEditPermission?.(canEdit);
  }
  async function request(path: string, init?: RequestInit, resendValidityMs?: number): Promise<unknown> {
    assertCurrent();
    const idempotencyKey = new Headers(init?.headers).get('Idempotency-Key');
    const repeated = !!idempotencyKey && !!sentKeys?.has(idempotencyKey);
    if (idempotencyKey) sentKeys?.add(idempotencyKey);
    try {
      const value = await transport(path, init, resendValidityMs);
      assertCurrent();
      return value;
    } catch (error) {
      // #713: lost edit permission with read access kept is refused before any effect: keep the editor and its draft.
      if (!disposed && editPermissionRefused(error)) {
        editPermission(false);
        throw new SelectedProductEditRefused(repeated, error);
      }
      if (idempotencyKey && !repeated && isShopifyBusy(error)) refusedBusy = error;
      if (error && typeof error === 'object' && 'status' in error && (error.status === 401 || error.status === 403))
        dispose(true);
      throw error;
    }
  }
  function key() {
    if (!scope) throw new Error('Product authority not loaded');
    return `insignia:selected-product-write:v1:${scope.shop}:${input.productId}`;
  }
  function asMarker(value: z.infer<typeof custodySchema>) {
    return markerSchema.parse({ ...custodyBase.strip().parse(value), requiresReconciliation: true });
  }
  function pending() {
    const stored = input.storage.getItem(key());
    if (!stored) return null;
    const value = custodySchema.parse(JSON.parse(stored));
    if (value.authority !== scope?.authority) {
      const marker = asMarker(value);
      store(marker);
      return marker;
    }
    // The server keeps the answer to a save, so this page's own one can always be sent again.
    if (value.expiresAt <= now() && 'setup' in value && !(value.key === ownKey && value.stage !== 'publish')) {
      const marker = asMarker(value);
      store(marker);
      return marker;
    }
    return value;
  }
  /** This page's own create or save whose outcome is unknown. Its edits are still on the page, so editing goes on, and
   * the next write settles it first. */
  function unsettledSave() {
    const value = pending();
    return !busy && value && 'setup' in value && value.stage !== 'publish' && value.key === ownKey ? value : null;
  }
  function store(value: z.infer<typeof custodySchema>) {
    input.storage.setItem(key(), JSON.stringify(value));
  }
  async function resolveOperation(value: z.infer<typeof markerSchema>) {
    const result = z.strictObject({ kind: z.literal('resolved'), publicationRecorded: z.boolean().optional() }).parse(
      await request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': `${value.key}:reconcile`,
          'X-Insignia-Setup-Authority': scope!.authority,
        },
        body: jsonBody({ action: 'reconcile', stage: value.stage, operationKey: value.key }),
      }),
    );
    if (value.stage === 'publish' && result.publicationRecorded === undefined)
      throw new Error('Original publication receipt is unavailable');
    return result.publicationRecorded === true;
  }
  async function reconcile(value: z.infer<typeof markerSchema>, show?: (view: ConfigView) => Promise<unknown>) {
    const recorded = await resolveOperation(value);
    if (recorded && value.stage === 'publish' && value.authority === scope?.authority)
      return continuePublication(value);
    // Read and shown first: until then this page knows only an older draft, and must not take it for the stored one.
    const view = await read();
    await show?.(view);
    current = view;
    input.storage.removeItem(key());
    return view;
  }
  async function resolveMarker(value: z.infer<typeof markerSchema>, show?: (view: ConfigView) => Promise<unknown>) {
    if (busy) throw new Error('A product write is already running');
    busy = true;
    writes++;
    try {
      const authority = await verifyAuthority();
      if (authority.canEdit !== true) throw new Error('Edit permission required');
      return await reconcile(value, show);
    } finally {
      busy = false;
    }
  }
  async function read() {
    // Taken when the read is sent: a read sent before a create may answer after it, and its empty
    // configuration says nothing about the one this editor knows by then.
    const known = current?.config ?? created;
    return observed(AdminConfigViewSchema.parse(await request(endpoint)), known);
  }
  /** A view of this product, from the configuration and installation `known` names, if any. */
  function observed(view: ConfigView, known: { configId: string; installationGeneration: string } | null | undefined) {
    if (view.product.id !== input.productId) throw new Error('Product identity changed');
    if (
      known &&
      (!view.config ||
        known.configId !== view.config.configId ||
        known.installationGeneration !== view.config.installationGeneration)
    ) {
      dispose(true);
      throw new Error('Product installation changed');
    }
    return view;
  }
  async function refresh() {
    const view = await read();
    current = view;
    return view;
  }
  /** #656: the view the save answered with, checked like a read; without one, read it. */
  async function savedView(saved: z.infer<typeof savedSchema>) {
    if (!saved.view) return refresh();
    assertCurrent();
    current = observed(saved.view, current?.config ?? created);
    return current;
  }
  /** A later version of the draft this editor holds, or the first of a product nothing was saved for, saved in another
   * tab, with nothing of this one left to settle. */
  function isNewer(view: ConfigView) {
    const known = current?.config;
    return (
      !busy &&
      !unverified &&
      !!current &&
      !!view.config &&
      (!known ||
        (view.config.configId === known.configId &&
          view.config.installationGeneration === known.installationGeneration &&
          BigInt(view.config.draftVersion) > BigInt(known.draftVersion))) &&
      !pending()
    );
  }
  async function verifyAuthority() {
    const observed = MerchantPreferencesViewSchema.parse(await request('/api/admin/preferences'));
    if (scope && (observed.shop !== scope.shop || observed.authority !== scope.authority)) {
      dispose(true);
      throw new Error('Selected setup authority changed');
    }
    editPermission(observed.canEdit === true);
    return observed;
  }
  async function load() {
    const observed = MerchantPreferencesViewSchema.parse(await request('/api/admin/preferences'));
    scope = { shop: observed.shop, authority: observed.authority, canEdit: observed.canEdit === true };
    const view = await refresh();
    const intent = pending(); // Scope-mismatched or malformed custody is never discarded.
    if (intent && !('setup' in intent) && observed.canEdit === true) {
      const recorded = await resolveOperation(intent);
      if (recorded && intent.stage === 'publish' && intent.authority === scope.authority) return view;
      input.storage.removeItem(key());
      return refresh();
    }
    return view;
  }
  function sendWrite(init: RequestInit) {
    return sendKeyed((again) => {
      if (again) resumed = true;
      return request(endpoint, init);
    }, wait);
  }
  const savedDraftChanged = () =>
    Object.assign(new Error('The saved draft changed. Reload and review before editing again.'), { status: 409 });
  function saveBody(value: z.infer<typeof journalSchema>) {
    return jsonBody({ action: 'save', configId: value.configId, draftVersion: value.draftVersion, draft: value.draft });
  }
  async function apply(value: z.infer<typeof journalSchema>) {
    if (!current || !scope) throw new Error('Load product before saving');
    if (value.stage === 'create') {
      const outcome = createdSchema.parse(
        await sendWrite({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `${value.key}:create`,
            'X-Insignia-Create-Result': 'version',
            'X-Insignia-Setup-Authority': value.authority,
          },
          body: jsonBody({ action: 'create' }),
        }),
      );
      let config: { draftVersion: string; installationGeneration: string; draft: unknown };
      if ('draftVersion' in outcome) {
        config = outcome;
        created = { configId: outcome.configId, installationGeneration: outcome.installationGeneration };
      } else {
        const view = await refresh();
        if (view.config?.configId !== outcome.configId) throw new Error('Created configuration changed');
        config = view.config;
      }
      value = {
        ...value,
        configId: outcome.configId,
        draftVersion: config.draftVersion,
        installationGeneration: config.installationGeneration,
        draft: { ...MerchantDraftSchema.parse(config.draft), selectedSetup: value.setup },
        stage: 'save',
      };
      try {
        saveBody(value);
      } catch (error) {
        if (error instanceof SelectedPayloadError) input.storage.removeItem(key());
        throw error;
      } // Create is confirmed; this save has never been dispatched.
      store(value);
    }
    if (value.stage === 'save') {
      let saved: z.infer<typeof savedSchema>;
      try {
        saved = savedSchema.parse(
          await sendWrite({
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': `${value.key}:save`,
              'X-Insignia-Save-Result': 'view',
              'X-Insignia-Setup-Authority': value.authority,
            },
            body: saveBody(value),
          }),
        );
      } catch (error) {
        // #713: the create answer replaced the editor read before this first save. When the save fails, read the
        // created configuration now, so the next write saves it instead of creating it again.
        if (created && !current?.config && !disposed) await refresh().catch(() => undefined);
        throw error;
      }
      if (!value.publish) {
        input.storage.removeItem(key());
        unverified = true;
        const view = await savedView(saved);
        if (view.config?.draftVersion !== saved.draftVersion) throw savedDraftChanged();
        unverified = false;
        return view;
      }
      const confirmed = await savedView(saved);
      if (confirmed.config?.draftVersion !== saved.draftVersion) {
        input.storage.removeItem(key());
        // Someone else saved since an earlier attempt of this save: their draft must not replace the edits made here.
        if (resumed) {
          unverified = true;
          throw savedDraftChanged();
        }
        throw new SelectedProductReviewChanged(confirmed);
      }
      const persisted = MerchantDraftSchema.parse(confirmed.config.draft).selectedSetup;
      const usedMethods = new Set(
        value.setup.product.views.flatMap((view) => view.placements.flatMap((placement) => placement.methodIds)),
      );
      if (
        !persisted ||
        !sameJson(withBindingFields(persisted).product, withBindingFields(value.setup).product) ||
        [...usedMethods].some(
          (id) => !sameJson(persisted.methodBindings[id] ?? null, value.setup.methodBindings[id] ?? null),
        )
      ) {
        input.storage.removeItem(key());
        throw new SelectedProductReviewChanged(confirmed);
      }
      if (
        !confirmed.config.publishEligibility.allowed ||
        isMerchantPublicationOperatorBlocked(confirmed.config.publication.state)
      ) {
        input.storage.removeItem(key());
        throw new SelectedProductPublicationBlocked(confirmed);
      }
      value = { ...value, setup: persisted, stage: 'publish', draftVersion: saved.draftVersion };
      store(value);
      resumed = false; // The save is confirmed, and its publish has not been sent before.
    }
    return continuePublication(value);
  }
  /** Sends a publish request: its key and these bytes are what make a later send the same request. #468: while the
   * server answers that the staff session ended between steps, it is sent again as soon as a new session token is
   * available, and the server resumes from its persisted step. `resending` hears each such answer.
   * `waited` runs after the wait a stopping server asks for, and throws when the request must not be sent any more. */
  async function sendPublish(
    publish: PublishCommand,
    resending?: (revisionId: string | undefined) => void,
    waited?: () => Promise<void>,
  ) {
    const send = async (resendValidityMs?: number) =>
      publishSchema.parse(
        await request(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': publish.requestKey,
              'X-Insignia-Setup-Authority': publish.authority,
            },
            body: jsonBody({
              action: publish.takeOff ? 'take-off' : 'publish',
              configId: publish.configId,
              draftVersion: publish.draftVersion,
            }),
          },
          resendValidityMs,
        ),
      );
    let accepted = await send();
    for (let resent = 0; accepted.kind === 'resend'; resent++) {
      resending?.(accepted.revisionId);
      // The server stopped it and is not running it: whoever sent it offers to continue at once.
      if (resent === maxResends) throw new SelectedProductPublicationInProgress();
      if (accepted.retryAfterMs) {
        await wait(accepted.retryAfterMs);
        if (waited) await waited();
      }
      accepted = await send(accepted.minimumValidityMs);
    }
    return accepted;
  }
  /** An accepted request the server left in progress continues only when it is sent again: `send` it while it is still
   * in progress, with a `check` (a read) first, so a publication that settled meanwhile is never sent again. Past the
   * bound it is left to the merchant. */
  async function sendWhileInProgress(send: () => Promise<boolean>, check: () => Promise<boolean>) {
    const deadline = now() + PUBLICATION_CONTINUE_LIMIT_MS;
    while (await send()) {
      if (now() + PUBLICATION_CONTINUE_INTERVAL_MS > deadline) throw new SelectedProductPublicationInProgress();
      await wait(PUBLICATION_CONTINUE_INTERVAL_MS);
      assertCurrent();
      if (!(await check())) return;
    }
  }
  /** Sends a request this tab takes no custody of until it is no longer in progress. Its draft does not change, so
   * editing and saving go on; status reads show the outcome. */
  async function sendWithoutCustody(publish: PublishCommand) {
    const inProgress = (state: string) =>
      isMerchantPublicationContinuing(state as PublicationState) && state !== 'ABANDONMENT_RESTORING';
    const shown = async () => {
      const publication = (await read()).config?.publication;
      return publication?.requestKey === publish.requestKey && inProgress(publication.state);
    };
    const waited = async () => {
      // A server that stopped before it recorded the request has nothing to show; the request starts on the next one.
      if (!publish.takeOff && !(await shown())) throw new Error('The stopped publication ended or was replaced');
    };
    await sendWhileInProgress(async () => inProgress((await sendPublish(publish, undefined, waited)).state), shown);
  }
  async function continuePublication(value: z.infer<typeof custodySchema>) {
    publicationReached = true;
    if (current?.config && isMerchantPublicationOperatorBlocked(current.config.publication.state))
      throw new Error('The existing publication requires operator reconciliation');
    const { configId, draftVersion } = value;
    if (!configId || !draftVersion) throw new Error('Publication identity unavailable');
    const accept = (revisionId: string | undefined) => {
      if (!revisionId || revisionId === value.acceptedRevisionId) return;
      value = { ...value, acceptedRevisionId: revisionId };
      store(value);
    };
    const sendUntilAccepted = async () => {
      // The revision a retry of this custody already recorded for its key. The server answers a key with its stored
      // result, so an answer naming another revision is not taken as this request's settlement (#656).
      const recorded = value.acceptedRevisionId;
      const accepted = await sendPublish(
        { requestKey: `${value.key}:publish`, authority: value.authority, configId, draftVersion },
        accept,
      );
      accept(accepted.revisionId);
      return { accepted, recorded };
    };
    // #656: the server's answer is authoritative. When it reports this request's revision ACTIVE, the editor
    // settles from it instead of reading the product back first; the editor's next status read refreshes the rest.
    const answered = async ({ accepted, recorded }: Awaited<ReturnType<typeof sendUntilAccepted>>) => {
      const active = answeredActive(accepted, value, recorded);
      if (active) return active;
      const seen = await refresh();
      // Undone, and a method price saved since gave the product a newer version: only the answer still tells.
      const state = accepted.state as PublicationState;
      if (!seen.config || !isMerchantPublicationSettledFailure(state) || ownsPublication(seen, value)) return seen;
      input.storage.removeItem(key());
      return {
        ...seen,
        config: { ...seen.config, publication: { ...seen.config.publication, state } },
      };
    };
    let view!: ConfigView;
    const inProgress = (seen: ConfigView) => {
      view = seen;
      return !settlePublication(view, value) && continuesOwnPublication(view, value);
    };
    // Past the bound, custody stays and Retry is offered.
    await sendWhileInProgress(
      async () => inProgress(await answered(await sendUntilAccepted())),
      async () => inProgress(await refresh()),
    );
    return view;
  }
  /** #656: the view after a publish answer that reports this exact request ACTIVE: its revision, the one the server
   * stores for this custody's key (and the one a retry recorded before sending, if any), is the effective one,
   * published from the draft version this editor saved and holds. The published setup is the saved setup that custody
   * records (the server's own stored form). Null for any other answer, or when this editor no longer holds that saved
   * draft or its setup (a reconciliation marker): those read the product back. */
  function answeredActive(
    accepted: z.infer<typeof acceptedSchema>,
    value: z.infer<typeof custodySchema>,
    recorded: string | null | undefined,
  ) {
    const config = current?.config;
    if (
      accepted.state !== 'ACTIVE' ||
      !accepted.revisionId ||
      (!!recorded && accepted.revisionId !== recorded) ||
      !('setup' in value) ||
      !current ||
      !config ||
      config.configId !== value.configId ||
      config.installationGeneration !== value.installationGeneration ||
      config.draftVersion !== value.draftVersion
    )
      return null;
    const view: ConfigView = {
      ...current,
      config: {
        ...config,
        publishedSetup: value.setup,
        publication: {
          ...config.publication,
          state: 'ACTIVE',
          revisionId: accepted.revisionId,
          activeRevisionId: accepted.revisionId,
          sourceDraftVersion: value.draftVersion,
          requestKey: `${value.key}:publish`,
          reason: null,
          functionReadiness: 'RELEASE_BOUND',
        },
      },
    };
    current = view;
    return view;
  }
  /** The config and request this custody identifies (#436): its key, or the accepted revision of its configuration,
   * generation and saved draft. */
  function ownsPublication(view: ConfigView, value: z.infer<typeof custodySchema>) {
    const config = view.config;
    return (
      value.stage === 'publish' &&
      !!config?.publication.revisionId &&
      config.configId === value.configId &&
      config.installationGeneration === value.installationGeneration &&
      // The request keeps its key when a method price saved since gives the product a newer version.
      (config.publication.requestKey === `${value.key}:publish` ||
        (config.publication.sourceDraftVersion === value.draftVersion &&
          (!value.acceptedRevisionId || config.publication.revisionId === value.acceptedRevisionId)))
    );
  }
  /** This editor's own accepted request is still in progress on the server. #466: an abandonment is
   * restored by the server alone; re-sending its key cannot advance it. */
  function continuesOwnPublication(view: ConfigView, value: z.infer<typeof custodySchema>) {
    const state = view.config?.publication.state;
    return (
      !!value.acceptedRevisionId &&
      ownsPublication(view, value) &&
      !!state &&
      isMerchantPublicationContinuing(state) &&
      state !== 'ABANDONMENT_RESTORING'
    );
  }
  function settlePublication(view: ConfigView, value = pending()) {
    const config = view.config;
    if (!value || !config || !ownsPublication(view, value)) return false;
    const publication = config.publication;
    // The original request's idempotency key, or the revision it was accepted with, identifies this
    // exact operation even when its response was lost (#436). The server's stored setup is then
    // authoritative, so it need not match the locally journaled bytes.
    const exact = !!value.acceptedRevisionId || publication.requestKey === `${value.key}:publish`;
    const settled = isMerchantPublicationSettledFailure(publication.state)
      ? exact
      : publication.state === 'ACTIVE' &&
        publication.activeRevisionId === publication.revisionId &&
        !!config.publishedSetup &&
        (exact ||
          // Byte comparison only for a server that reports no request key; a key identifies the request.
          (publication.requestKey == null &&
            'setup' in value &&
            sameJson(config.publishedSetup.product, value.setup.product)));
    if (settled) input.storage.removeItem(key());
    return settled;
  }
  /** Finishes an earlier write. Null when the server refused this page's own save of the draft it still has: a Discard
   * whose answer was lost can have closed that save. It is then given up, so that this page's edits get a new one,
   * which the server refuses as well if someone else saved. */
  async function finishEarlier(value: z.infer<typeof journalSchema>) {
    try {
      return await apply(value);
    } catch (error) {
      const refused = !!error && typeof error === 'object' && 'status' in error && error.status === 409;
      const left = pending();
      if (
        !refused ||
        isShopifyBusy(error) ||
        left?.key !== ownKey ||
        left.stage === 'publish' ||
        left.draftVersion !== (current?.config?.draftVersion ?? null)
      )
        throw error;
      await resolveOperation(asMarker(left));
      input.storage.removeItem(key());
      return null;
    }
  }
  /** Saves this setup, and publishes it with `publish`. An earlier create or save whose outcome is unknown is settled
   * first; `settled` hears what it stored when that is not this setup. */
  async function write(setupInput: SelectedProductSetup, publish: boolean, settled?: (view: ConfigView) => void) {
    if (busy) throw new Error('A product write is already running');
    if (!current || !scope) throw new Error('Load product before saving');
    assertCurrent();
    if (unverified) throw new Error('Reload the unverified saved draft before continuing');
    busy = true;
    writes++;
    publicationReached = false;
    sentKeys = new Set();
    refusedBusy = null;
    let applying = false;
    resumed = false;
    try {
      // #713: a write reads no preferences first; that serial read delayed every save. The server checks the
      // session and edit permission before any effect, and this setup authority (X-Insignia-Setup-Authority) in the
      // write's transaction. A 401/403 disposes this editor and clears private custody, as the read's did, except a
      // refusal for edit permission alone (EDIT_PERMISSION_REQUIRED), which keeps the editor and its draft.
      if (!scope.canEdit) throw new Error('Edit permission required');
      const setup = SelectedProductSetupSchema.parse(setupInput);
      if (setup.product.id !== input.productId) throw new Error('Product identity changed');
      const existing = pending();
      resumed = !!existing;
      if (existing && !('setup' in existing)) throw new Error('Reconcile the original operation before editing');
      if (
        publish &&
        current.config &&
        (isMerchantPublicationOperatorBlocked(current.config.publication.state) ||
          (existing?.stage !== 'publish' && isMerchantPublicationContinuing(current.config.publication.state)))
      )
        throw new Error('The existing publication requires reconciliation');
      const same = !existing || sameJson(existing.setup, setup);
      if (existing?.stage === 'publish' && (!same || !publish))
        throw new Error('Resolve the original pending publication before saving different changes.');
      if (!existing || !same) jsonBody(setup); // Too large to send: an earlier save stays as it is.
      if (existing) {
        const earlier = { ...existing, publish: publish && same };
        store(earlier);
        applying = true;
        const stored = await finishEarlier(earlier);
        if (stored && same) return stored;
        if (stored) settled?.(stored);
        applying = false;
        resumed = false;
      }
      const value = journalSchema.parse({
        authority: scope.authority,
        key: (input.newKey ?? (() => crypto.randomUUID()))(),
        expiresAt: now() + 60 * 60 * 1000,
        setup,
        publish,
        stage: current.config ? 'save' : 'create',
        configId: current.config?.configId ?? null,
        draftVersion: current.config?.draftVersion ?? null,
        draft: current.config ? { ...MerchantDraftSchema.parse(current.config.draft), selectedSetup: setup } : null,
        installationGeneration: current.config?.installationGeneration ?? '1',
      });
      if (value.stage === 'save') saveBody(value);
      ownKey = value.key;
      store(value); // Custody must succeed before any mutation is dispatched.
      applying = true;
      return await apply(value);
    } catch (error) {
      // Every request of this write before the refused one was answered, and the refused one had no effect: no
      // outcome is unknown, so nothing needs reconciliation. A key sent before, by this write or an earlier
      // attempt, may have had an effect, so its custody stays.
      if (error instanceof SelectedProductEditRefused && !disposed) {
        // The code proves only missing edit permission, not that this setup authority is still current. Verify once;
        // a changed authority or a 401/403 disposes this editor, and a failed read (network) keeps it.
        try {
          await verifyAuthority();
        } catch (verifyError) {
          if (disposed) throw verifyError;
        }
      }
      if (error instanceof SelectedProductEditRefused && !error.repeated && !resumed && !disposed)
        input.storage.removeItem(key());
      // As above. Only a created configuration that could not be read back stays with this write: a new one would
      // create it again.
      if (error === refusedBusy && !resumed && !disposed && (current?.config || !created))
        input.storage.removeItem(key());
      if (
        applying &&
        !disposed &&
        // BUSY decides nothing about a write that may have had an effect: it stays for Retry.
        !isShopifyBusy(error) &&
        error &&
        typeof error === 'object' &&
        (('noEffect' in error && error.noEffect === true) ||
          ('status' in error && [400, 409, 422].includes(Number(error.status))))
      ) {
        const original = pending();
        if (original) {
          const journal = input.storage.getItem(key());
          const releaseOriginal = () => {
            if (!disposed && input.storage.getItem(key()) === journal) input.storage.removeItem(key());
          };
          try {
            const recorded = await resolveOperation(asMarker(original));
            if (!recorded || original.stage !== 'publish') releaseOriginal();
          } catch {
            // A rejected duplicate cannot prove a concurrent original did not commit. Keep custody until the barrier settles.
            const rejection = configRejectionFrom(error);
            // A preflight refusal is final for a new publication key with no recorded acceptance. So is a plan
            // refusal (a full plan, a missing plan feature, orders without artwork) marked noEffect:
            // refused before the command or inside its transaction, it publishes nothing. The same codes after the
            // command recorded a revision carry no noEffect and keep custody.
            // A resumed key or known revision still needs the durable barrier.
            if (
              !resumed &&
              rejection &&
              (original.stage !== 'publish' ||
                (!original.acceptedRevisionId &&
                  (rejection.code === 'PUBLICATION_UNAVAILABLE' ||
                    rejection.code === 'STORE_PREPARING' ||
                    rejection.code === 'STORE_SETUP_INTERRUPTED' ||
                    rejection.code === 'FREE_PRODUCT_TAKEN' ||
                    rejection.code === 'PLAN_FEATURE_REQUIRED' ||
                    rejection.code === 'LOGO_LATER_PLAN_REQUIRED') &&
                  'noEffect' in error &&
                  error.noEffect === true))
            )
              releaseOriginal();
          }
        }
      }
      throw error;
    } finally {
      busy = false;
      sentKeys = null;
    }
  }
  return {
    load,
    dispose,
    isBusy: () => busy,
    isUnverified: () => unverified,
    /** The latest view this client holds, including a draft a write saved before a later step was refused. */
    view: () => current,
    /** A status read. Null when a write started while it was out: the observation may predate the write's result,
     * and the write reads the product back itself. */
    peek: async () => {
      const started = writes;
      await verifyAuthority();
      if (started !== writes) return null;
      const view = await read();
      return started === writes ? view : null;
    },
    adoptObservation: (view: ConfigView | null) => {
      assertCurrent();
      if (!view || busy || unverified) return false;
      if (
        current?.config?.configId !== view.config?.configId ||
        current?.config?.installationGeneration !== view.config?.installationGeneration ||
        current?.config?.draftVersion !== view.config?.draftVersion
      )
        return false;
      current = view;
      settlePublication(view);
      return true;
    },
    isNewer,
    /** Goes on from such a version, for an editor that shows it and has nothing unsaved. */
    adoptNewer: (view: ConfigView) => {
      assertCurrent();
      if (!isNewer(view)) return false;
      current = view;
      return true;
    },
    adoptCurrency: (currency: string) => {
      if (!current?.config || current.config.currentShopCurrency !== currency || pending())
        throw new Error('Currency cannot be adopted in the current write state');
      current = {
        ...current,
        config: {
          ...current.config,
          draft: { ...MerchantDraftSchema.parse(current.config.draft), shopCurrency: currency },
        },
      };
    },
    /** #1161: continues the stopped publish this product shows, whichever tab started it, by sending that request
     * again: the server goes on from its last step with the draft version the request was sent for. */
    continueStopped: async () => {
      const config = current?.config;
      if (!config || !scope?.canEdit || !isMerchantPublicationStopped(config.publication))
        throw new Error('No stopped publication to continue');
      await sendWithoutCustody({
        requestKey: config.publication.requestKey!,
        authority: scope.authority,
        configId: config.configId,
        draftVersion: config.publication.sourceDraftVersion!,
      });
    },
    /** Takes customization off the published product. An answer that never came is no loss: the product then shows the
     * request in progress, or still published, from where the merchant tries again. */
    takeOff: async () => {
      const config = current?.config;
      if (!config?.publication.activeRevisionId || !scope?.canEdit || busy || pending())
        throw new Error('No published customization to take off');
      await sendWithoutCustody({
        requestKey: `${(input.newKey ?? (() => crypto.randomUUID()))()}:publish`,
        authority: scope.authority,
        configId: config.configId,
        draftVersion: config.draftVersion,
        takeOff: true,
      });
    },
    /** Until when the store cannot publish this product yet; asking also starts a new store's wait. */
    preparingUntil: async () => {
      if (!scope?.canEdit) return null;
      const answer = preparingSchema.parse(
        await request(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `${(input.newKey ?? (() => crypto.randomUUID()))()}:prepare`,
            'X-Insignia-Setup-Authority': scope.authority,
          },
          body: jsonBody({ action: 'prepare' }),
        }),
      );
      return answer.storePreparingUntil ?? null;
    },
    save: (setup: SelectedProductSetup, settled?: (view: ConfigView) => void) => write(setup, false, settled),
    publish: (setup: SelectedProductSetup, settled?: (view: ConfigView) => void) => write(setup, true, settled),
    /** Continues an unresolved write. A save is only finished: the publish that was to follow it needs a new request. */
    retry: async () => {
      const value = pending();
      if (!value) throw new Error('No pending product write');
      return 'setup' in value ? write(value.setup, value.stage === 'publish') : resolveMarker(value);
    },
    /** Gives up this page's unsettled save: afterwards it can no longer arrive. Resolves with the stored product, once
     * `show` has shown it. */
    abandonSave: async (show?: (view: ConfigView) => Promise<unknown>) => {
      const value = unsettledSave();
      if (!value) throw new Error('No unsettled save');
      return resolveMarker(asMarker(value), show);
    },
    hasUnsettledSave: () => {
      try {
        return !!unsettledSave();
      } catch {
        return false;
      }
    },
    hasPending: () => {
      try {
        return !!pending();
      } catch {
        return true;
      }
    },
    /** The last write got past its save to publishing, so its failure says nothing about the draft. */
    reachedPublication: () => publicationReached,
    /** The unresolved write is a publish request whose draft save was already confirmed. */
    hasPendingPublication: () => {
      try {
        return pending()?.stage === 'publish';
      } catch {
        return false;
      }
    },
  };
}
