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
  isMerchantPublicationSettledFailure,
  isMerchantPublicationStopped,
} from './publication-state.ts';

// The database does not keep the order of object keys.
const sameJson = (first: unknown, second: unknown) =>
  placementDraftEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(second)));
const cellKey = (placementId: string, sizeId: string) => JSON.stringify([placementId, sizeId]);
/** A save stores each library-bound method in the server's reconciled form, which adds its translations, explanation
 * and cell prices. Fill only absent fields on both sides first. */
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
const savedSchema = z.strictObject({
  kind: z.literal('saved'),
  draftVersion: z.string(),
  view: AdminConfigViewSchema.optional(),
});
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
  /** The server is stopping for a deploy; the next one takes the request after this wait. */
  retryAfterMs: z.number().optional(),
});
const preparingSchema = z.object({ storePreparingUntil: z.string().optional() });
const publishSchema = z.discriminatedUnion('kind', [acceptedSchema, resendSchema]);
// Counts consecutive `resend` answers: an `accepted` one between shows the request advances.
const maxResends = 3;
/** An accepted publish left in progress advances only when the same request is sent again. */
const PUBLICATION_CONTINUE_INTERVAL_MS = 5_000;
const PUBLICATION_CONTINUE_LIMIT_MS = 5 * 60_000;

/** The server remembers whether a key was a take-off, so continuing one always sends a publish. */
type PublishCommand = {
  requestKey: string;
  authority: string;
  configId: string;
  draftVersion: string;
  takeOff?: boolean;
};

/** Local custody holds only the unresolved write intent, never an authoritative draft. */
export class SelectedProductReviewChanged extends Error {
  readonly view: ConfigView;
  constructor(view: ConfigView) {
    super('Inherited defaults changed. Review the saved draft before publishing.');
    this.view = view;
  }
}

export class SelectedProductPublicationInProgress extends Error {
  constructor() {
    super('Publication is still in progress');
  }
}

/** Refused before any effect: this session may no longer edit. `repeated`: the key was sent before, so that earlier
 * send may have had an effect. */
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
  /** `error` is the refused request; without it the product or its authority changed. */
  onDenied?: (error?: unknown) => void;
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
  /** The key of this editor's last write, whose edits are still on this page. */
  let ownKey: string | null = null;
  let created: { configId: string; installationGeneration: string } | null = null;
  function assertCurrent() {
    if (disposed) throw new Error('Product context is no longer available');
  }
  function dispose(denied = false, error?: unknown) {
    if (disposed) return;
    if (denied && scope) {
      try {
        const raw = input.storage.getItem(key());
        if (raw) input.storage.setItem(key(), JSON.stringify(asMarker(custodySchema.parse(JSON.parse(raw)))));
      } catch {
        /* Unavailable custody must never enable another write. */
      }
    }
    disposed = true;
    current = null;
    if (denied) input.onDenied?.(error);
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
      if (!disposed && editPermissionRefused(error)) {
        editPermission(false);
        throw new SelectedProductEditRefused(repeated, error);
      }
      if (idempotencyKey && !repeated && isShopifyBusy(error)) refusedBusy = error;
      if (
        error &&
        typeof error === 'object' &&
        'status' in error &&
        (error.status === 401 || error.status === 403) &&
        !configRejectionFrom(error)
      )
        dispose(true, error);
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
    // The server keeps the answer to a save, so this page's own can always be sent again.
    if (value.expiresAt <= now() && 'setup' in value && !(value.key === ownKey && value.stage !== 'publish')) {
      const marker = asMarker(value);
      store(marker);
      return marker;
    }
    return value;
  }
  /** A save with an unknown outcome: editing goes on and the next write settles it first. */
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
    // Read and show first: until then this page only knows an older draft.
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
    // Taken when the read is sent: a read sent before a create can answer after it.
    const known = current?.config ?? created;
    return observed(AdminConfigViewSchema.parse(await request(endpoint)), known);
  }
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
  async function savedView(saved: z.infer<typeof savedSchema>) {
    if (!saved.view) return refresh();
    assertCurrent();
    current = observed(saved.view, current?.config ?? created);
    return current;
  }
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
      }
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
        // The create answer replaced the first read: read now, so the next write doesn't create again.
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
        // Someone else saved since an earlier attempt: their draft must not replace the edits here.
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
      if (!confirmed.config.publishEligibility.allowed) {
        input.storage.removeItem(key());
        throw new SelectedProductPublicationBlocked(confirmed);
      }
      value = { ...value, setup: persisted, stage: 'publish', draftVersion: saved.draftVersion };
      store(value);
      resumed = false;
    }
    return continuePublication(value);
  }
  /** The key and these bytes make a later send the same request. While the staff session ends between steps, it is
   * sent again with a new token. */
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
  /** `check` (a read) runs before each `send`: a publish that settled meanwhile is not resent. */
  async function sendWhileInProgress(send: () => Promise<boolean>, check: () => Promise<boolean>) {
    const deadline = now() + PUBLICATION_CONTINUE_LIMIT_MS;
    while (await send()) {
      if (now() + PUBLICATION_CONTINUE_INTERVAL_MS > deadline) throw new SelectedProductPublicationInProgress();
      await wait(PUBLICATION_CONTINUE_INTERVAL_MS);
      assertCurrent();
      if (!(await check())) return;
    }
  }
  /** No custody: the draft doesn't change, so editing goes on and status reads show the outcome. */
  async function sendWithoutCustody(publish: PublishCommand) {
    const inProgress = (state: string) => isMerchantPublicationContinuing(state as PublicationState);
    const shown = async () => {
      const publication = (await read()).config?.publication;
      return publication?.requestKey === publish.requestKey && inProgress(publication.state);
    };
    const waited = async () => {
      // A server that stopped before it recorded the request shows nothing; the next one starts it.
      if (!publish.takeOff && !(await shown())) throw new Error('The stopped publication ended or was replaced');
    };
    await sendWhileInProgress(async () => inProgress((await sendPublish(publish, undefined, waited)).state), shown);
  }
  async function continuePublication(value: z.infer<typeof custodySchema>) {
    publicationReached = true;
    const { configId, draftVersion } = value;
    if (!configId || !draftVersion) throw new Error('Publication identity unavailable');
    const accept = (revisionId: string | undefined) => {
      if (!revisionId || revisionId === value.acceptedRevisionId) return;
      value = { ...value, acceptedRevisionId: revisionId };
      store(value);
    };
    const sendUntilAccepted = async () => {
      // An answer naming another revision than the recorded one doesn't settle this request.
      const recorded = value.acceptedRevisionId;
      const accepted = await sendPublish(
        { requestKey: `${value.key}:publish`, authority: value.authority, configId, draftVersion },
        accept,
      );
      accept(accepted.revisionId);
      return { accepted, recorded };
    };
    // An answer reporting this request's revision ACTIVE is authoritative: no read back needed.
    const answered = async ({ accepted, recorded }: Awaited<ReturnType<typeof sendUntilAccepted>>) => {
      const active = answeredActive(accepted, value, recorded);
      if (active) return active;
      const seen = await refresh();
      // A method price saved since gave the product a newer version: only the answer still tells.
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
    await sendWhileInProgress(
      async () => inProgress(await answered(await sendUntilAccepted())),
      async () => inProgress(await refresh()),
    );
    return view;
  }
  /** The view after an answer reporting this request ACTIVE, built from the saved draft and custody. Null when the
   * product must be read back instead. */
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
        publishedCurrency: MerchantDraftSchema.parse(config.draft).shopCurrency,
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
  function ownsPublication(view: ConfigView, value: z.infer<typeof custodySchema>) {
    const config = view.config;
    return (
      value.stage === 'publish' &&
      !!config?.publication.revisionId &&
      config.configId === value.configId &&
      config.installationGeneration === value.installationGeneration &&
      // The request keeps its key when a method price saved since gives a newer version.
      (config.publication.requestKey === `${value.key}:publish` ||
        (config.publication.sourceDraftVersion === value.draftVersion &&
          (!value.acceptedRevisionId || config.publication.revisionId === value.acceptedRevisionId)))
    );
  }
  function continuesOwnPublication(view: ConfigView, value: z.infer<typeof custodySchema>) {
    const state = view.config?.publication.state;
    return (
      !!value.acceptedRevisionId && ownsPublication(view, value) && !!state && isMerchantPublicationContinuing(state)
    );
  }
  function settlePublication(view: ConfigView, value = pending()) {
    const config = view.config;
    if (!value || !config || !ownsPublication(view, value)) return false;
    const publication = config.publication;
    // The key or accepted revision identifies this request even if the response was lost, so the server's setup
    // need not match the journaled bytes.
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
  /** A Discard whose answer was lost can have closed this page's own save. It is then given up, so that the edits
   * get a new one. */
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
      // A write reads no preferences first, which delayed every save: the server itself checks the session, edit
      // permission and setup authority.
      if (!scope.canEdit) throw new Error('Edit permission required');
      const setup = SelectedProductSetupSchema.parse(setupInput);
      if (setup.product.id !== input.productId) throw new Error('Product identity changed');
      const existing = pending();
      resumed = !!existing;
      if (existing && !('setup' in existing)) throw new Error('Reconcile the original operation before editing');
      if (
        publish &&
        current.config &&
        existing?.stage !== 'publish' &&
        isMerchantPublicationContinuing(current.config.publication.state)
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
      // The refused request had no effect. A key sent before may have had one, so its custody stays.
      if (error instanceof SelectedProductEditRefused && !disposed) {
        // The code proves only missing edit permission, not that this authority is still current.
        try {
          await verifyAuthority();
        } catch (verifyError) {
          if (disposed) throw verifyError;
        }
      }
      if (error instanceof SelectedProductEditRefused && !error.repeated && !resumed && !disposed)
        input.storage.removeItem(key());
      // As above; a created configuration not read back stays, or a new write would create it again.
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
          ('status' in error && [400, 409, 422].includes(Number(error.status))) ||
          configRejectionFrom(error))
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
            // A rejected duplicate can't prove a concurrent original didn't commit: keep custody.
            const rejection = configRejectionFrom(error);
            // A preflight or `noEffect` plan refusal is final for a new publication key. A resumed key or recorded
            // revision still needs the durable barrier.
            if (
              !resumed &&
              rejection &&
              (original.stage !== 'publish' ||
                (!original.acceptedRevisionId &&
                  (rejection.code === 'PUBLICATION_UNAVAILABLE' ||
                    rejection.code === 'STORE_PREPARING' ||
                    rejection.code === 'STORE_SETUP_INTERRUPTED' ||
                    rejection.code === 'STORE_SETUP_PERMISSION_REQUIRED' ||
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
    view: () => current,
    /** Null when a write started while it was out: the read may predate the write's result. */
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
      // The draft of one version differs only by a currency adopted here and not saved yet.
      current =
        view.config && current?.config ? { ...view, config: { ...view.config, draft: current.config.draft } } : view;
      settlePublication(view);
      return true;
    },
    isNewer,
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
    /** Sends the stopped publish again, whichever tab started it, for the draft version it had. */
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
    /** A lost answer is fine: the product then shows the request in progress, or still published. */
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
    /** Asking also starts a new store's wait. */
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
    /** A save is only finished: the publish that was to follow it needs a new request. */
    retry: async () => {
      const value = pending();
      if (!value) throw new Error('No pending product write');
      return 'setup' in value ? write(value.setup, value.stage === 'publish') : resolveMarker(value);
    },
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
    /** The last write got past its save, so its failure says nothing about the draft. */
    reachedPublication: () => publicationReached,
    hasPendingPublication: () => {
      try {
        return pending()?.stage === 'publish';
      } catch {
        return false;
      }
    },
  };
}
