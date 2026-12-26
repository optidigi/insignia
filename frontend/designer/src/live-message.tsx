import { useRef } from 'preact/hooks';

/** Keep it mounted and change its text: a region that appears with its message is often missed. No `role="status"`,
 * because Orca 50.3 ignores changes in such a region. */
export function LiveMessage({ text, event }: { text: string; event?: unknown }) {
  const last = useRef({ event, repeat: false });
  if (last.current.event !== event) last.current = { event, repeat: !last.current.repeat };
  // Chromium reports only text that differs, so every other result ends in a no-break space.
  return (
    <span className="sr-only" aria-live="polite" aria-atomic="true">
      {text && last.current.repeat ? `${text}\u00a0` : text}
    </span>
  );
}
