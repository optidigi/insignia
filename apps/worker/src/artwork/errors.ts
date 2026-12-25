export type ArtworkInspectionFailure = 'REJECTED' | 'UNAVAILABLE' | 'ABORTED';
export type ArtworkInspectionReason = 'DIMENSIONS_TOO_LARGE' | 'TOO_LARGE_TO_PROCESS';
/** Bad artwork is terminal; unavailable infrastructure is retryable. */
export class ArtworkInspectionError extends Error {
  readonly code: ArtworkInspectionFailure;
  readonly reason?: ArtworkInspectionReason;
  constructor(code: ArtworkInspectionFailure, message: string, reason?: ArtworkInspectionReason) {
    super(message);
    this.code = code;
    this.reason = reason;
    this.name = 'ArtworkInspectionError';
  }
}
