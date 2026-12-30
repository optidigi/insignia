import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from 'vitest';
import { provisionOwnedFunctions } from '../src/function-setup.js';
import { PublicationAdminError, type PublicationAdminTransport } from '../src/publication-admin.js';
import { jsonRecord, string } from './fixture-assertions.js';

const tenant = {
  shopId: 'synthetic',
  installationGeneration: '3',
  shopifyShopId: 'gid://shopify/Shop/101',
  appId: '123',
};
const expected = {
  appKey: 'synthetic-client',
  transformInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
  validationInputQuerySha256: createHash('sha256').update('query{}').digest('hex'),
};
test.each([
  'settled',
  'ambiguous',
  'refused',
  'drift',
  'identity',
  'existing',
  'partial',
  'partial_validation',
  'partial_blocking',
  'foreign',
  'expired',
] as const)('operator %s settlement controls the next write', async (scenario) => {
  const attempts: string[] = [],
    reservations = new Set<string>();
  const receipts: Array<{ operation: string; outcome: string; evidence: unknown }> = [];
  let transformed = ['existing', 'partial', 'partial_blocking', 'foreign'].includes(scenario),
    validated = ['existing', 'partial_validation'].includes(scenario);
  // A half-finished creation left one non-blocking deployment, older than the one completing it.
  const existing = scenario === 'existing';
  const createdAt = '2026-10-11T19:59:59Z';
  const earlier = '2026-10-11T19:00:00Z';
  const transform = {
    id: 'gid://shopify/CartTransform/101',
    functionId: 'transform-id',
    blockOnFailure: existing || scenario === 'partial_blocking',
    createdAt: scenario === 'partial' || scenario === 'partial_blocking' ? earlier : createdAt,
  };
  const functionRef = { id: 'validation-id', handle: 'insignia-experimental-v2-validation', appKey: expected.appKey };
  const validation = {
    id: 'gid://shopify/Validation/102',
    enabled: true,
    blockOnFailure: existing,
    createdAt: scenario === 'partial_validation' ? earlier : createdAt,
    shopifyFunction: functionRef,
  };
  const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const request = jsonRecord(Buffer.concat(chunks).toString());
    const reply = () => {
      if (request.operation === 'function_ownership')
        return {
          status: 200,
          body: {
            data: {
              shop: { id: tenant.shopifyShopId },
              shopifyFunctions: connection([
                {
                  id: 'transform-id',
                  handle: 'insignia-experimental-v2-transform',
                  appKey: expected.appKey,
                  apiType: 'cart_transform',
                  apiVersion: '2026-07',
                  inputQuery: null,
                },
                { ...functionRef, apiType: 'cart_checkout_validation', apiVersion: '2026-07', inputQuery: null },
              ]),
              cartTransforms: connection(
                transformed
                  ? [
                      {
                        ...transform,
                        id: scenario === 'identity' ? 'gid://shopify/CartTransform/103' : transform.id,
                        blockOnFailure: scenario === 'drift' ? !transform.blockOnFailure : transform.blockOnFailure,
                        functionId: scenario === 'foreign' ? 'foreign-id' : transform.functionId,
                      },
                    ]
                  : [],
              ),
              validations: connection(validated ? [validation] : []),
            },
          },
        };
      attempts.push(string(request.operation));
      if (scenario === 'ambiguous') throw new Error('SYNTHETIC_PRIVATE_PROVIDER_FAILURE');
      if (request.operation === 'function_transform_create') {
        transformed = true;
        return { status: 200, body: { data: { cartTransformCreate: { cartTransform: transform, userErrors: [] } } } };
      }
      validated = true;
      return { status: 200, body: { data: { validationCreate: { validation, userErrors: [] } } } };
    };
    try {
      outgoing.end(JSON.stringify(reply().body));
    } catch {
      incoming.socket.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const transport: PublicationAdminTransport = {
    async execute(request, beforeSend) {
      if (request.operation !== 'function_ownership' && !beforeSend?.()) throw new Error('not admitted');
      if (request.operation !== 'function_ownership' && scenario === 'refused') {
        attempts.push(request.operation);
        throw new PublicationAdminError('staff_refused');
      }
      const response = await fetch(`http://127.0.0.1:${address.port}`, {
        method: 'POST',
        body: JSON.stringify(request),
      });
      return { status: response.status, body: await response.json() };
    },
  };
  try {
    const result = await provisionOwnedFunctions({
      tenant,
      expected,
      functionIds: { transform: 'transform-id', validation: 'validation-id' },
      transport,
      clock: () => new Date('2026-10-11T20:00:00Z'),
      verifyAuthority: async () => new Date(scenario === 'expired' ? '2026-10-11T20:00:00Z' : '2026-10-11T20:00:30Z'),
      verifyClosingAuthority: async () => new Date('2026-10-11T20:00:30Z'),
      journal: {
        reserve(operation) {
          if (reservations.has(operation)) throw new Error('duplicate');
          reservations.add(operation);
          return true;
        },
        settle(operation, outcome, evidence) {
          receipts.push({ operation, outcome, evidence });
        },
        finish() {},
      },
    });
    expect(result.classification).toBe(
      ['settled', 'existing', 'partial', 'partial_validation'].includes(scenario)
        ? 'FUNCTIONS_VERIFIED'
        : 'FUNCTION_SETUP_STOPPED',
    );
    expect(result.staffRefused).toBe(scenario === 'refused');
    expect(attempts).toEqual(
      scenario === 'settled'
        ? ['function_transform_create', 'function_validation_create']
        : scenario === 'partial'
          ? ['function_validation_create']
          : ['ambiguous', 'refused', 'drift', 'identity', 'partial_validation'].includes(scenario)
            ? ['function_transform_create']
            : [],
    );
    expect(result.newestCreatedAt).toBe(
      ['settled', 'partial', 'partial_validation'].includes(scenario) ? '2026-10-11T19:59:59.000Z' : null,
    );
    if (scenario === 'partial')
      expect(receipts.find((r) => r.operation === 'READ_FINAL')).toEqual({
        operation: 'READ_FINAL',
        outcome: 'ACK',
        evidence: { transformId: transform.id, validationId: validation.id },
      });
    if (scenario === 'partial_validation')
      expect(receipts.find((r) => r.operation === 'READ_TRANSFORM')).toEqual({
        operation: 'READ_TRANSFORM',
        outcome: 'ACK',
        evidence: { transformId: transform.id, validationId: validation.id },
      });
    expect(result.retryAuthorized).toBe(false);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    if (scenario === 'existing')
      expect(receipts.find((r) => r.operation === 'READ_PRESTATE')).toEqual({
        operation: 'READ_PRESTATE',
        outcome: 'ACK',
        evidence: { transformId: transform.id, validationId: validation.id },
      });
    if (scenario === 'identity')
      expect(receipts.find((r) => r.operation === 'READ_TRANSFORM')).toEqual({
        operation: 'READ_TRANSFORM',
        outcome: 'STOP',
        evidence: { transformId: 'gid://shopify/CartTransform/103', validationId: null },
      });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
