import { UUID } from './errors.js';

export const PUBLICATION_TIMING_STAGES = [
  'authentication',
  // The Partner read runs alongside the staff exchange; `eligibility` is the decision that waits for it.
  'partner-read',
  'product-read',
  'shop-currency',
  'eligibility',
  'preview-capture',
  'preview-verify',
  'preparation',
  'functions-setup',
  'release-verification',
  'signing',
  'command',
  'publication-prepare',
  'publication-advance',
  'activation-advance',
  'release-check',
] as const;
export type PublicationTimingStage = (typeof PUBLICATION_TIMING_STAGES)[number];
export const PUBLICATION_CALL_KINDS = ['field-read', 'field-write'] as const;
export type PublicationCallKind = (typeof PUBLICATION_CALL_KINDS)[number];
/** Calls of one kind can overlap, so `totalMs` can exceed the request's own time. */
export type PublicationCallSummary = {
  kind: PublicationCallKind;
  count: number;
  totalMs: number;
  maxMs: number;
  failures: number;
};
export const PUBLICATION_TIMING_OUTCOMES = ['accepted', 'resend', 'conflict', 'invalid', 'refused', 'failure'] as const;
/** At most 64 spans; they nest and overlap: never sum them. */
export type PublicationTimingDiagnostic = {
  correlationId: string;
  outcome: (typeof PUBLICATION_TIMING_OUTCOMES)[number];
  state?: string;
  totalMs: number;
  truncated: boolean;
  spans: {
    id: number;
    parentId: number | null;
    stage: PublicationTimingStage;
    offsetMs: number;
    durationMs: number;
    outcome: 'success' | 'failure' | 'unfinished';
  }[];
  calls?: PublicationCallSummary[];
};

export const CONFIG_TIMING_STAGES = [
  'authentication',
  'product-read',
  'shop-currency',
  'partner-read',
  'database-read',
  'transaction',
  'free-product-read',
] as const;
export type ConfigTimingStage = (typeof CONFIG_TIMING_STAGES)[number];
export const CONFIG_TIMING_OPERATIONS = ['read', 'save', 'create'] as const;
export const CONFIG_TIMING_OUTCOMES = ['success', 'not_found', 'conflict', 'invalid', 'refused', 'failure'] as const;
/** At most 64 spans; they nest and overlap: never sum them. */
export type ConfigTimingDiagnostic = {
  correlationId: string;
  operation: (typeof CONFIG_TIMING_OPERATIONS)[number];
  outcome: (typeof CONFIG_TIMING_OUTCOMES)[number];
  totalMs: number;
  truncated: boolean;
  spans: {
    id: number;
    parentId: number | null;
    stage: ConfigTimingStage;
    offsetMs: number;
    durationMs: number;
    outcome: 'success' | 'failure' | 'unfinished';
  }[];
};

const ARTWORK_OPERATIONS = ['begin', 'complete', 'status'] as const;
const ARTWORK_STATES = [
  'UPLOADING',
  'QUEUED',
  'INSPECTING',
  'PROMOTING',
  'USABLE',
  'REJECTED',
  'DELETING',
  'DELETED',
] as const;
export const ARTWORK_REQUEST_FAILURES = [
  'METHOD_NOT_ALLOWED',
  'AUTHENTICATION_REQUIRED',
  'AUTHENTICATION_UNAVAILABLE',
  'INVALID_DECLARATION',
  'INSPECTION_UNAVAILABLE',
  'INVALID_INPUT',
  'NOT_FOUND',
  'EXPIRED',
  'NOT_USABLE',
  'CONFLICT',
  'BUSY',
  'RATE_LIMITED',
  'UNAVAILABLE',
] as const;
export type ArtworkTimingDiagnostic = {
  correlationId: string;
  operation: (typeof ARTWORK_OPERATIONS)[number];
  outcome: 'success' | 'failure';
  httpStatus: number;
  totalMs: number;
  /** Absent for begin failures. */
  assetId?: string;
  state?: (typeof ARTWORK_STATES)[number];
  failure?: (typeof ARTWORK_REQUEST_FAILURES)[number];
};

export function artworkTimingDetails(t: ArtworkTimingDiagnostic | undefined) {
  if (
    !t ||
    !UUID.test(t.correlationId) ||
    !ARTWORK_OPERATIONS.includes(t.operation) ||
    !['success', 'failure'].includes(t.outcome) ||
    !Number.isInteger(t.httpStatus) ||
    t.httpStatus < 100 ||
    t.httpStatus > 599 ||
    !Number.isInteger(t.totalMs) ||
    t.totalMs < 0 ||
    t.totalMs > 86400000 ||
    (t.assetId !== undefined && !UUID.test(t.assetId)) ||
    (t.state !== undefined && !ARTWORK_STATES.includes(t.state)) ||
    (t.failure !== undefined && !ARTWORK_REQUEST_FAILURES.includes(t.failure))
  )
    throw new Error('Invalid artwork timing diagnostic');
  return {
    correlationId: t.correlationId,
    operation: t.operation,
    outcome: t.outcome,
    httpStatus: t.httpStatus,
    totalMs: t.totalMs,
    ...(t.assetId === undefined ? {} : { assetId: t.assetId }),
    ...(t.state === undefined ? {} : { state: t.state }),
    ...(t.failure === undefined ? {} : { failure: t.failure }),
  };
}

export const timingMs = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 86400000;
export function timingSpans<Stage extends string>(
  spans: { id: number; parentId: number | null; stage: Stage; offsetMs: number; durationMs: number; outcome: string }[],
  stages: readonly Stage[],
) {
  const ids = new Set<number>();
  return spans.map((s) => {
    if (
      !Number.isInteger(s.id) ||
      s.id < 1 ||
      s.id > 64 ||
      ids.has(s.id) ||
      (s.parentId !== null && !ids.has(s.parentId)) ||
      !stages.includes(s.stage) ||
      !timingMs(s.offsetMs) ||
      !timingMs(s.durationMs) ||
      !['success', 'failure', 'unfinished'].includes(s.outcome)
    )
      throw new Error('Invalid request timing span');
    ids.add(s.id);
    return {
      id: s.id,
      parentId: s.parentId,
      stage: s.stage,
      offsetMs: s.offsetMs,
      durationMs: s.durationMs,
      outcome: s.outcome,
    };
  });
}
export function publicationTimingDetails(t: PublicationTimingDiagnostic | undefined) {
  if (
    !t ||
    typeof t.correlationId !== 'string' ||
    !UUID.test(t.correlationId) ||
    !PUBLICATION_TIMING_OUTCOMES.includes(t.outcome) ||
    (t.state !== undefined && (typeof t.state !== 'string' || !/^[A-Z][A-Z_]{0,63}$/.test(t.state))) ||
    !timingMs(t.totalMs) ||
    typeof t.truncated !== 'boolean' ||
    !Array.isArray(t.spans) ||
    t.spans.length > 64
  )
    throw new Error('Invalid publication timing diagnostic');
  let spans: ReturnType<typeof timingSpans<PublicationTimingStage>>;
  try {
    spans = timingSpans(t.spans, PUBLICATION_TIMING_STAGES);
  } catch {
    throw new Error('Invalid publication timing span');
  }
  const calls = t.calls === undefined ? undefined : publicationCalls(t.calls);
  return {
    correlationId: t.correlationId,
    outcome: t.outcome,
    ...(t.state === undefined ? {} : { state: t.state }),
    totalMs: t.totalMs,
    truncated: t.truncated,
    spans,
    ...(calls === undefined ? {} : { calls }),
  };
}
const callCount = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10000;
function publicationCalls(calls: unknown): PublicationCallSummary[] {
  const kinds = new Set<string>();
  if (!Array.isArray(calls) || calls.length > PUBLICATION_CALL_KINDS.length)
    throw new Error('Invalid publication timing calls');
  return calls.map((c: PublicationCallSummary) => {
    if (
      !c ||
      !PUBLICATION_CALL_KINDS.includes(c.kind) ||
      kinds.has(c.kind) ||
      !callCount(c.count) ||
      c.count < 1 ||
      !callCount(c.failures) ||
      c.failures > c.count ||
      !timingMs(c.totalMs) ||
      !timingMs(c.maxMs) ||
      c.maxMs > c.totalMs
    )
      throw new Error('Invalid publication timing calls');
    kinds.add(c.kind);
    return { kind: c.kind, count: c.count, totalMs: c.totalMs, maxMs: c.maxMs, failures: c.failures };
  });
}
export function configTimingDetails(t: ConfigTimingDiagnostic | undefined) {
  if (
    !t ||
    typeof t.correlationId !== 'string' ||
    !UUID.test(t.correlationId) ||
    !CONFIG_TIMING_OPERATIONS.includes(t.operation) ||
    !CONFIG_TIMING_OUTCOMES.includes(t.outcome) ||
    !timingMs(t.totalMs) ||
    typeof t.truncated !== 'boolean' ||
    !Array.isArray(t.spans) ||
    t.spans.length > 64
  )
    throw new Error('Invalid config timing diagnostic');
  return {
    correlationId: t.correlationId,
    operation: t.operation,
    outcome: t.outcome,
    totalMs: t.totalMs,
    truncated: t.truncated,
    spans: timingSpans(t.spans, CONFIG_TIMING_STAGES),
  };
}
