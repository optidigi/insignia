/** Its own entry (`@insignia/contracts/browser-error`), so that the Designer's first file doesn't wait for zod. */
export const BROWSER_ERROR_TYPES = [
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'AggregateError',
  'InternalError',
  'DataCloneError',
  'HierarchyRequestError',
  'IndexSizeError',
  'InvalidAccessError',
  'InvalidStateError',
  'NetworkError',
  'NotAllowedError',
  'NotFoundError',
  'NotSupportedError',
  'QuotaExceededError',
  'SecurityError',
  'TimeoutError',
] as const;
/** A crash without its message: the kind of error, and the place in a built file of ours. */
export type BrowserError = {
  type: (typeof BROWSER_ERROR_TYPES)[number];
  file: string;
  line: number;
  column: number;
  /** Shopify's ID of the theme asset version that a storefront file belongs to. */
  release?: string | undefined;
};

const MAX_PER_PAGE = 5;

/** Null for an error without a file of ours on its stack, such as one of a theme or another app. */
export function ownBrowserError(reason: unknown, directory: string): BrowserError | null {
  const { name, stack } = (reason ?? {}) as { name?: unknown; stack?: unknown };
  // An aborted request is no fault.
  if (typeof stack !== 'string' || name === 'AbortError') return null;
  for (const line of stack.split('\n')) {
    const at = line.indexOf(directory);
    const place = at < 0 ? null : /^([\w.-]+\.js)(?:\?[^:\s]*)?:(\d+):(\d+)/.exec(line.slice(at + directory.length));
    if (!place?.[1]) continue;
    const release = /\/extensions\/([0-9a-f-]{36})\/[^/]+\/assets\/$/.exec(directory)?.[1];
    return {
      type: BROWSER_ERROR_TYPES.find((type) => type === name) ?? 'Error',
      file: place[1],
      line: Number(place[2]),
      column: Number(place[3]),
      ...(release ? { release } : {}),
    };
  }
  return null;
}

type ErrorEvents = {
  addEventListener(name: string, listener: (event: { error?: unknown; reason?: unknown }) => void): void;
};
/** Reports each place once, and only a few per page. `moduleUrl`: any built file of ours; the others are beside it. */
export function onOwnBrowserError(moduleUrl: string | undefined, report: (error: BrowserError) => void): void {
  // Undefined in a classic script.
  if (!moduleUrl) return;
  const directory = moduleUrl.replace(/[?#].*$/, '').replace(/[^/]*$/, '');
  const reported = new Set<string>();
  const listen = (reason: unknown) => {
    const error = ownBrowserError(reason, directory);
    if (!error || reported.size >= MAX_PER_PAGE) return;
    const place = [error.type, error.file, error.line, error.column].join();
    if (reported.has(place)) return;
    reported.add(place);
    report(error);
  };
  const page = globalThis as unknown as ErrorEvents;
  page.addEventListener('error', (event) => listen(event.error));
  page.addEventListener('unhandledrejection', (event) => listen(event.reason));
}
