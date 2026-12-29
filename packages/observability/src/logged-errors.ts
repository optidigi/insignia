import type { ErrorEvent } from './error-words.js';

type Listener = (event: ErrorEvent, details: Readonly<Record<string, unknown>>) => void;
let listener: Listener | undefined;

/** Hears every line at level error, of every logger in this process. */
export const onLoggedError = (listen: Listener): void => {
  listener = listen;
};
export function errorLogged(...line: Parameters<Listener>): void {
  try {
    listener?.(...line);
  } catch {}
}
