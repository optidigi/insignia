import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import type { FunctionArtifactScope } from '@insignia/application';
import { runtimeReleaseAppForVersion } from './runtime-release-profile.js';

export type ReleaseVerificationRequest = Parameters<ReleaseVerificationCollector['collect']>[0];
export type ReleaseVerificationBinding = FunctionArtifactScope & {
  authorizationGeneration: string;
  authorizationEpoch: number;
  externalInstallationId: string;
};
export interface ReleaseVerificationCollector {
  collect(request: {
    requestId: string;
    binding: ReleaseVerificationBinding;
    expectedActiveAppVersionRef: string;
    deadlineMs: number;
  }): Promise<{
    requestId: string;
    recordId: string | null;
    state: 'COMPLETE' | 'WAITING' | 'STOPPED' | 'UNCERTAIN';
  }>;
}

export const RELEASE_VERIFICATION_SOCKET = '/run/insignia/release-verification/collector.sock';
/**
 * Background refresh asks for a new trusted release record once the stored one would lapse within
 * this lead, so a ~5 s collection lands before it expires. The receiver therefore reuses a stored
 * record only while it stays fresh for this long; otherwise it would answer the refresh with the
 * record that is about to lapse and nothing would be collected ahead of expiry (#345).
 * It covers every refresher: the buyer path asks at 22 s of age (8 s left), a publish at 17 s (13 s
 * left). Every other caller asks only once its record has under 7 s left (a publish step) or has
 * lapsed, so a longer lead never makes it wait for a record it would have reused.
 */
export const RELEASE_REFRESH_LEAD_MS = 13_000;

/** Closed metadata-only protocol. Staff credentials, provider observations,
 * executable paths and append credentials cannot be selected by this request. */
export function parseReleaseVerificationRequest(value: unknown, expectedVersion: string): ReleaseVerificationRequest {
  // Throws for a version no reviewed profile names, before anything in the request is read.
  const app = runtimeReleaseAppForVersion(expectedVersion);
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  const input = value as ReleaseVerificationRequest;
  assert.deepEqual(Object.keys(input).sort(), ['binding', 'deadlineMs', 'expectedActiveAppVersionRef', 'requestId']);
  assert.match(input.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(input.expectedActiveAppVersionRef, expectedVersion);
  assert.ok(Number.isSafeInteger(input.deadlineMs));
  assert.ok(input.binding && typeof input.binding === 'object');
  assert.deepEqual(Object.keys(input.binding).sort(), [
    'appClientId',
    'authorizationEpoch',
    'authorizationGeneration',
    'externalInstallationId',
    'installationGeneration',
    'shopId',
  ]);
  // The store must be installed on the app whose release the profile names.
  assert.equal(input.binding.appClientId, app.appClientId);
  assert.match(input.binding.shopId, /^[A-Za-z0-9_-]{1,128}$/);
  assert.match(input.binding.installationGeneration, /^[1-9][0-9]{0,19}$/);
  assert.match(input.binding.authorizationGeneration, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(Number.isSafeInteger(input.binding.authorizationEpoch) && input.binding.authorizationEpoch >= 0);
  assert.match(input.binding.externalInstallationId, /^gid:\/\/shopify\/AppInstallation\/[1-9][0-9]*$/);
  return structuredClone(input);
}

/** Fixed private Unix socket: no browser endpoint or configurable remote shell.
 * The independently privileged process owns custody and durable dispatch. */
export function createReleaseVerificationClient(
  socketPath: string | undefined,
  expectedVersion: string,
): ReleaseVerificationCollector {
  return {
    async collect(value) {
      const input = parseReleaseVerificationRequest(value, expectedVersion);
      const remaining = Math.min(300_000, input.deadlineMs - Date.now());
      if (remaining <= 0) throw new Error('Publication verification expired');
      return new Promise((resolve, reject) => {
        const fail = () => reject(new Error('Publication verification unavailable'));
        const request = httpRequest(
          {
            socketPath: socketPath ?? RELEASE_VERIFICATION_SOCKET,
            method: 'POST',
            path: '/verify',
            headers: { 'Content-Type': 'application/json' },
          },
          (response) => {
            const chunks: Buffer[] = [];
            let length = 0;
            response.on('data', (chunk: Buffer) => {
              length += chunk.length;
              if (length > 4096) {
                response.destroy();
                fail();
              } else chunks.push(chunk);
            });
            response.on('error', fail);
            response.on('end', () => {
              clearTimeout(timer);
              try {
                assert.equal(response.statusCode, 200);
                const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                assert.deepEqual(Object.keys(result).sort(), ['recordId', 'requestId', 'state']);
                assert.equal(result.requestId, input.requestId);
                assert.ok(['COMPLETE', 'WAITING', 'STOPPED', 'UNCERTAIN'].includes(result.state));
                assert.ok(result.recordId === null || /^[0-9a-f-]{36}$/.test(result.recordId));
                assert.ok(result.state !== 'COMPLETE' || result.recordId !== null);
                resolve(result);
              } catch {
                fail();
              }
            });
          },
        );
        const timer = setTimeout(() => {
          request.destroy();
          fail();
        }, remaining);
        request.on('error', () => {
          clearTimeout(timer);
          fail();
        });
        request.end(JSON.stringify(input));
      });
    },
  };
}
