import type { RuntimeEvent } from './events.js';

type Listener = (event: RuntimeEvent, details: Readonly<Record<string, unknown>>) => void;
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
