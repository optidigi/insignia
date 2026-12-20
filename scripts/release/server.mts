import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ReleaseVerificationRequest } from '../../apps/web/src/server/admin/release-verification.ts';
import {
  parseReleaseVerificationRequest,
  RELEASE_REFRESH_LEAD_MS,
} from '../../apps/web/src/server/admin/release-verification.ts';
import { releaseProfile } from './profiles.mts';

/** Private request receiver for the existing qualified collector. Startup ports
 * hold custody; this protocol supplies no credentials, code or observation data.
 * The collector's existing exclusive intent/append journals fence crash/replay. */
export interface CollectorCompletion {
  classification: string;
  appendAttempted: boolean;
  appendAcknowledged: boolean;
  ambiguousWrite: boolean;
  retryAuthorized: boolean;
  recordId?: string | null;
}
export type ReleaseVerificationStage = 'admission' | 'binding' | 'stored_record' | 'collection' | 'completion';
const REASON_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const ERROR_CODE = /^[A-Z0-9][A-Z0-9_]{0,63}$/;
/** A rejection reason that is safe to log: our own snake_case assertion codes (an explicit message
 * literal, never a generated one that quotes values), else an error's class name and symbolic code
 * (errno or SQLSTATE). Never another error's message, a value, a body or a URL. */
export function releaseVerificationRejectionReason(error: unknown): string {
  if (!(error instanceof Error)) return 'non_error_thrown';
  if (
    error instanceof assert.AssertionError &&
    !error.generatedMessage &&
    error.message.length <= 64 &&
    REASON_CODE.test(error.message)
  )
    return error.message;
  const name = /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : 'Error';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? `${name}:${code}` : name;
}
export function createReleaseVerificationServer({
  readBinding,
  records,
  collect,
  now = Date.now,
  profileName,
  onRejected,
}: {
  /** The current binding of the store the request names; it rejects an inactive or unknown one. */
  readBinding(requested: ReleaseVerificationRequest['binding']): Promise<unknown>;
  /** The SELECT-only trusted release records: a record fresh at `now`, else null. */
  records: {
    read(request: {
      scope: ReleaseVerificationRequest['binding'];
      expectedActiveAppVersionRef: string;
      now: Date;
    }): Promise<{ record: { recordId: string } } | null>;
  };
  collect(request: ReleaseVerificationRequest): Promise<CollectorCompletion>;
  now?: () => number;
  profileName: string;
  /** Told the stage and a secret-free reason of every refused request (see releaseVerificationRejectionReason). */
  onRejected?(rejection: { stage: ReleaseVerificationStage; reason: string }): void;
}) {
  const expectedVersion = releaseProfile(profileName).versionId;
  const collecting = new Map<string, Promise<CollectorCompletion>>();
  // The launcher holds one exclusive lock: collections for different stores
  // run one after another instead of the second being refused while the first runs.
  let queue: Promise<unknown> = Promise.resolve();
  const collectInTurn = (input: ReleaseVerificationRequest) => {
    const turn = queue.then(async () => {
      assert.ok(now() < input.deadlineMs, 'request_expired');
      return collect(input);
    });
    queue = turn.catch(() => {});
    return turn;
  };
  async function current(request: ReleaseVerificationRequest) {
    assert.ok(now() < request.deadlineMs, 'request_expired');
    assert.deepEqual(await readBinding(request.binding), request.binding, 'request_scope_changed');
    assert.ok(now() < request.deadlineMs, 'request_expired');
  }
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Content-Type', 'application/json');
    let input: ReleaseVerificationRequest | undefined;
    let stage: ReleaseVerificationStage = 'admission';
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/verify');
      assert.equal(request.headers['content-type'], 'application/json');
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of request) {
        assert.ok(Buffer.isBuffer(chunk));
        length += chunk.length;
        assert.ok(length <= 4096);
        chunks.push(chunk);
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      input = parseReleaseVerificationRequest(JSON.parse(text), expectedVersion);
      assert.equal(JSON.stringify(input), text, 'canonical_request_required');
      assert.ok(input.deadlineMs <= now() + 300_000, 'request_deadline_unqualified');
      stage = 'binding';
      await current(input);
      stage = 'stored_record';
      // Reuse only a stored record that stays fresh for the refresh lead: the buyer refresh asks
      // ahead of expiry and must get a new record, not the one about to lapse (#345).
      const existing = (
        await records.read({
          scope: input.binding,
          expectedActiveAppVersionRef: expectedVersion,
          now: new Date(now() + RELEASE_REFRESH_LEAD_MS),
        })
      )?.record.recordId;
      await current(input);
      if (existing) {
        response.end(JSON.stringify({ requestId: input.requestId, recordId: existing, state: 'COMPLETE' }));
        return;
      }
      const key = JSON.stringify(Object.entries(input.binding).sort(([a], [b]) => a.localeCompare(b)));
      let active = collecting.get(key);
      if (!active) {
        active = collectInTurn(input);
        collecting.set(key, active);
      }
      let result: CollectorCompletion;
      stage = 'collection';
      try {
        result = await active;
      } finally {
        if (collecting.get(key) === active) collecting.delete(key);
      }
      stage = 'completion';
      await current(input);
      const complete =
        result.classification === 'TRUSTED_RELEASE_COLLECT_APPEND_ACK' &&
        result.appendAttempted === true &&
        result.appendAcknowledged === true &&
        result.ambiguousWrite === false;
      assert.ok(result.retryAuthorized === false);
      const state = complete ? 'COMPLETE' : result.ambiguousWrite === true ? 'UNCERTAIN' : 'STOPPED';
      response.end(JSON.stringify({ requestId: input.requestId, recordId: complete ? result.recordId : null, state }));
    } catch (error) {
      // No provider/SQL/secret bodies escape. Unqualified admission dispatches nothing.
      try {
        onRejected?.({ stage, reason: releaseVerificationRejectionReason(error) });
      } catch {}
      response.statusCode = 503;
      response.end(JSON.stringify({ requestId: input?.requestId ?? null, recordId: null, state: 'UNCERTAIN' }));
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  return server;
}
