import { readRequestJsonObject } from '../request-body.ts';

export function buyerJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  return readRequestJsonObject(request, 128_000);
}
