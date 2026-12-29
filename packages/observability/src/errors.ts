export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
/** A code identifier, never message text. */
export const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const ERROR_CODE = /^[A-Z0-9][A-Z0-9_]{2,63}$/;
export const ERROR_SITE =
  /^(?:@insignia\/)?[A-Za-z0-9_.[\]-]+(?:\/[A-Za-z0-9_.[\]-]+){0,15}\.(?:[cm]?js|[cm]?ts):[1-9][0-9]{0,6}$/;
const ERROR_FUNCTION = /^[A-Za-z_$<#][\w$.<>#]{0,99}$/;
export const ERROR_KIND = /^[A-Za-z][A-Za-z0-9_]{1,63}$/;

export type UnexpectedErrorDiagnostic = {
  errorClass: string;
  errorCode?: string;
  errorSite?: string;
  /** The function at `errorSite`, unless it has no name. */
  errorFunction?: string;
};
export const validErrorFunction = (value: unknown): value is string =>
  typeof value === 'string' && ERROR_FUNCTION.test(value);
export function validUnexpectedError(f: UnexpectedErrorDiagnostic): boolean {
  return (
    typeof f.errorClass === 'string' &&
    ERROR_CLASS.test(f.errorClass) &&
    (f.errorCode === undefined || (typeof f.errorCode === 'string' && ERROR_CODE.test(f.errorCode))) &&
    (f.errorSite === undefined ||
      (typeof f.errorSite === 'string' && f.errorSite.length <= 200 && ERROR_SITE.test(f.errorSite))) &&
    (f.errorFunction === undefined || validErrorFunction(f.errorFunction))
  );
}
export function unexpectedErrorDetails(f: UnexpectedErrorDiagnostic): UnexpectedErrorDiagnostic {
  return {
    errorClass: f.errorClass,
    ...(f.errorCode === undefined ? {} : { errorCode: f.errorCode }),
    ...(f.errorSite === undefined ? {} : { errorSite: f.errorSite }),
    ...(f.errorFunction === undefined ? {} : { errorFunction: f.errorFunction }),
  };
}

/** null for third-party, runtime or unrecognized frames: only an own path and line survive. */
function ownCodeSite(frame: string): string | null {
  const location = /\(?((?:file:\/\/)?\/[^\s()]*?)(?:\?[^\s():]*)?:(\d+):\d+\)?$/.exec(frame.trim());
  const [, located, line] = location ?? [];
  if (!located || !line) return null;
  const path = located.replace(/^file:\/\//, '');
  const modules = path.lastIndexOf('/node_modules/');
  let relative: string | null = null;
  if (modules >= 0) {
    const dependency = path.slice(modules + '/node_modules/'.length);
    if (dependency.startsWith('@insignia/')) relative = dependency;
  } else {
    const anchor = ['/apps/', '/packages/', '/dist/']
      .map((segment) => path.lastIndexOf(segment))
      .find((index) => index >= 0);
    if (anchor !== undefined) relative = path.slice(anchor + 1);
  }
  const site = relative ? `${relative}:${line}` : null;
  return site && site.length <= 200 && ERROR_SITE.test(site) ? site : null;
}

/** Without the message, which may carry shop, customer or provider text. */
export function describeUnexpectedError(error: unknown): UnexpectedErrorDiagnostic {
  if (typeof error !== 'object' || error === null) return { errorClass: 'Error' };
  const name: unknown = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const code: unknown = (error as { code?: unknown }).code;
  const stack: unknown = (error as { stack?: unknown }).stack;
  const frame =
    typeof stack === 'string'
      ? stack
          .split('\n')
          .slice(1, 51)
          .find((line) => ownCodeSite(line) !== null)
      : undefined;
  const site = frame && ownCodeSite(frame);
  const called = frame && /^\s*at (?:async )?(?:new )?(\S+) .*\(/.exec(frame)?.[1];
  return {
    errorClass: typeof name === 'string' && ERROR_CLASS.test(name) ? name : 'Error',
    ...(typeof code === 'string' && ERROR_CODE.test(code) ? { errorCode: code } : {}),
    ...(site ? { errorSite: site } : {}),
    ...(validErrorFunction(called) ? { errorFunction: called } : {}),
  };
}

export function describeErrorSite(error: unknown): Pick<UnexpectedErrorDiagnostic, 'errorSite' | 'errorFunction'> {
  const { errorSite, errorFunction } = describeUnexpectedError(error);
  return { ...(errorSite ? { errorSite } : {}), ...(errorFunction ? { errorFunction } : {}) };
}

export function isHttpErrorStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
}

export function providerKinds<Reader extends string, Kind extends string>(
  reader: Reader,
  kinds: readonly Kind[],
): `${Reader}.${Kind}`[] {
  return kinds.map((kind): `${Reader}.${Kind}` => `${reader}.${kind}`);
}

/** Whose error it is: that store's choice about usage statistics counts. Neither is sent. */
export type ErrorStore = { shopId?: string | undefined; shopDomain?: string | undefined };

/** What a read of Shopify's Admin API fails with, in web and worker. */
export const SHOPIFY_READ_KINDS = [
  ...providerKinds('catalog', [
    'credential_unavailable',
    'http_error',
    'missing_body',
    'too_large',
    'invalid_json',
    'graphql_error',
    'invalid_shape',
  ] as const),
  ...providerKinds('shopify_admin', [
    'timeout',
    'throttled',
    'http_5xx',
    'internal_server_error',
    'network',
    'unavailable',
  ] as const),
] as const;
