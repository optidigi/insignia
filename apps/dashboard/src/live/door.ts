import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from 'jose';
import type { Settings } from './settings.ts';

export type Refusal = { refused: string };
/**
 * Cloudflare Access lets only the owners through, but whoever reaches this container by another way must not get in.
 * So each request proves itself again, and the address has to be on our own list too.
 */
export function createDoor(
  { access, operators, origin }: Pick<Settings, 'access' | 'operators' | 'origin'>,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(`https://${access.team}/cdn-cgi/access/certs`)),
) {
  return async (request: Request): Promise<{ operator: string } | Refusal> => {
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('origin') !== origin)
      return { refused: 'foreign_origin' };
    const token = request.headers.get('cf-access-jwt-assertion');
    if (!token) return { refused: 'no_token' };
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ['RS256'],
        issuer: `https://${access.team}`,
        audience: access.audience,
        requiredClaims: ['exp', 'email'],
      });
      const address = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
      return operators.has(address) ? { operator: address } : { refused: 'unknown_address' };
    } catch (error) {
      return { refused: error instanceof errors.JOSEError ? error.code.toLowerCase() : 'keys_unavailable' };
    }
  };
}
