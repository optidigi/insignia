import {
  type MethodConfiguration,
  MethodConfigurationSchema,
  type VersionedMethodConfiguration,
  VersionedMethodConfigurationSchema,
} from '@insignia/contracts';
import { z } from 'zod';
import { authenticatedJson, isShopifyBusy, isUnansweredRequest, sendKeyed } from '../shared/admin-request.ts';

export interface MethodJournalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
const version = z.string().regex(/^[1-9][0-9]{0,17}$/);
const mutationSchema = z.strictObject({
  id: z.uuid(),
  key: z.uuid(),
  command: z.discriminatedUnion('method', [
    z.strictObject({ method: z.literal('POST'), body: z.strictObject({ configuration: MethodConfigurationSchema }) }),
    z.strictObject({
      method: z.literal('PUT'),
      body: z.strictObject({ configuration: MethodConfigurationSchema, version }),
    }),
    z.strictObject({ method: z.literal('DELETE'), body: z.strictObject({ version }) }),
  ]),
});
const journalSchema = z.object({
  operations: z.array(mutationSchema).max(100),
  expiresAt: z.number(),
});
type RequestPort = (path: string, init?: RequestInit) => Promise<unknown>;

/** The journal preserves exact command identities through lost responses and reloads. */
export function createMethodCatalogTransport(input: {
  records: readonly VersionedMethodConfiguration[];
  shop: string;
  authority: string;
  currency: string;
  storage: MethodJournalStorage;
  request?: RequestPort;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}) {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(input.shop) || !/^[a-f0-9]{64}$/.test(input.authority))
    throw new Error('Method authority unavailable');
  const request = input.request ?? authenticatedJson;
  const now = input.now ?? Date.now;
  const storageKey = `insignia:method-write:v1:${input.shop}:${input.authority}`;
  const records = new Map(input.records.map((record) => [record.configuration.id, record]));
  let busy = false;
  /** The journal was written here, not left by an earlier page. */
  let own = false;
  /** The records hold changes that the caller has not heard of, because the save they belong to did not finish. */
  let ahead = false;
  /** What this page shows for the methods an earlier page's save changes: its result is not on the screen yet. */
  const unseen = new Map<string, string | undefined>();
  /** The methods deleted here. Their IDs can never be created again. */
  const deleted = new Set<string>();
  function pending() {
    const stored = input.storage.getItem(storageKey);
    if (stored === null) return null;
    try {
      return journalSchema.parse(JSON.parse(stored));
    } catch {
      input.storage.removeItem(storageKey); // Unreadable: it can never be finished.
      return null;
    }
  }
  async function apply(journal: z.infer<typeof journalSchema>) {
    for (const operation of journal.operations) {
      const { method, body } = operation.command;
      let result: unknown;
      let unanswered: unknown;
      try {
        result = await sendKeyed(
          () =>
            request(`/api/admin/methods${method === 'POST' ? '' : `/${operation.id}`}`, {
              method,
              headers: {
                'Content-Type': 'application/json',
                'Idempotency-Key': operation.key,
                'X-Insignia-Method-Authority': input.authority,
                'X-Insignia-Method-Currency': input.currency,
              },
              body: JSON.stringify(body),
            }).catch((error: unknown) => {
              if (isUnansweredRequest(error)) unanswered = error;
              throw error;
            }),
          input.wait,
        );
      } catch (error) {
        const status = error && typeof error === 'object' && 'status' in error ? error.status : null;
        // A BUSY 409 had no effect: keep the journal so the same command is retried.
        if (!isShopifyBusy(error) && [401, 403, 409, 422].includes(Number(status)))
          input.storage.removeItem(storageKey);
        // One try got no answer, so it may be stored, whatever the server said to the other.
        else if (unanswered) throw unanswered;
        throw error;
      }
      if (method === 'DELETE') {
        if (!result || typeof result !== 'object' || !('kind' in result) || result.kind !== 'deleted')
          throw new Error('Invalid Method deletion receipt');
        records.delete(operation.id);
        deleted.add(operation.id);
      } else {
        const parsed = z
          .strictObject({ kind: z.enum(['created', 'saved']), method: VersionedMethodConfigurationSchema })
          .parse(result);
        if (parsed.method.configuration.id !== operation.id) throw new Error('Method receipt identity mismatch');
        records.set(operation.id, parsed.method);
      }
      ahead = true;
    }
    input.storage.removeItem(storageKey);
  }
  return {
    currentRecords() {
      return [...records.values()];
    },
    /** A save made here is unfinished, or the server holds part of one that failed. */
    hasUnfinished() {
      return ahead || (own && input.storage.getItem(storageKey) !== null);
    },
    /** Finishes the save an earlier page left behind; one that is too old is dropped. */
    async resume() {
      const journal = pending();
      if (!journal) return;
      if (journal.expiresAt <= now()) input.storage.removeItem(storageKey);
      else await apply(journal);
    },
    /** Finishes an earlier unfinished save, whatever its age, and then stores these methods. A method whose deletion was
     * confirmed stays deleted; `currentRecords()` has the result. */
    async persist(values: MethodConfiguration[]) {
      if (busy) throw new Error('A Method write is still pending');
      busy = true;
      try {
        let desired = MethodConfigurationSchema.array().max(100).parse(values);
        if (new Set(desired.map((value) => value.id)).size !== desired.length)
          throw new Error('Duplicate Method identity');
        const previous = pending();
        if (previous) {
          if (!own)
            for (const { id } of previous.operations)
              if (!unseen.has(id)) unseen.set(id, JSON.stringify(records.get(id)?.configuration));
          await apply(previous);
        }
        for (const [id, shown] of unseen) {
          const index = desired.findIndex((value) => value.id === id);
          const finished = records.get(id)?.configuration;
          // Only a newer change made here replaces it.
          if (finished && JSON.stringify(desired[index]) === shown)
            desired.splice(index < 0 ? desired.length : index, 1, finished);
        }
        desired = desired.filter((value) => !deleted.has(value.id));
        const operations: z.infer<typeof mutationSchema>[] = [];
        const ids = new Set(desired.map((value) => value.id));
        // First, so that a full library has room for the new ones.
        for (const [id, record] of records)
          if (!ids.has(id))
            operations.push({
              id,
              key: crypto.randomUUID(),
              command: { method: 'DELETE', body: { version: record.version } },
            });
        for (const configuration of desired) {
          const record = records.get(configuration.id);
          if (
            record &&
            JSON.stringify(record.configuration) === JSON.stringify(configuration) &&
            (configuration.pricing !== 'fixed' || record.currency === input.currency)
          )
            continue;
          operations.push({
            id: configuration.id,
            key: crypto.randomUUID(),
            command: record
              ? { method: 'PUT', body: { configuration, version: record.version } }
              : { method: 'POST', body: { configuration } },
          });
        }
        if (operations.length) {
          const journal = { operations, expiresAt: now() + 30 * 60 * 1000 };
          input.storage.setItem(storageKey, JSON.stringify(journal));
          own = true;
          // What this save sends was seen here, so a later Save of an earlier text is a newer change.
          for (const { id } of operations) unseen.delete(id);
          await apply(journal);
        }
        ahead = false;
        unseen.clear();
      } finally {
        busy = false;
      }
    },
  };
}

/**
 * The product editor's "Add method" creates a library method with the same POST command the Methods page sends.
 * The caller keeps `id`/`key` for a retry of the same name, so a lost response cannot create a second copy.
 */
export async function createLibraryMethod(input: {
  id: string;
  key: string;
  name: string;
  authority: string;
  currency: string;
  request?: RequestPort;
}): Promise<VersionedMethodConfiguration> {
  if (!/^[a-f0-9]{64}$/.test(input.authority)) throw new Error('Method authority unavailable');
  const configuration = MethodConfigurationSchema.parse({
    id: input.id,
    name: input.name,
    explanation: '',
    pricing: 'product',
    amount: '',
    assignment: 'manual',
    productIds: [],
    tags: [],
    tagMatch: 'any',
  });
  const result = await (input.request ?? authenticatedJson)('/api/admin/methods', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': input.key,
      'X-Insignia-Method-Authority': input.authority,
      'X-Insignia-Method-Currency': input.currency,
    },
    body: JSON.stringify({ configuration }),
  });
  const parsed = z
    .strictObject({ kind: z.enum(['created', 'saved']), method: VersionedMethodConfigurationSchema })
    .parse(result);
  if (parsed.method.configuration.id !== configuration.id) throw new Error('Method receipt identity mismatch');
  return parsed.method;
}

/** API IDs are canonical decimals; selected picker identities use Shopify GIDs. */
export function methodConfigurationForPicker(configuration: MethodConfiguration): MethodConfiguration {
  return {
    ...configuration,
    productIds: configuration.productIds.map((id) =>
      id.startsWith('gid://shopify/Product/') ? id : `gid://shopify/Product/${id}`,
    ),
  };
}
