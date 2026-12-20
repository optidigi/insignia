import { useRef } from 'preact/hooks';

/**
 * Tells screen readers the result of an action that nothing they have focus on says. Keep it mounted and change its
 * text: a region that appears together with its message is often missed. It has no `role="status"`, because Orca 50.3
 * ignores changes in such a region. `event` is new for every result, so a repeated result is said again.
 */
export function LiveMessage({ text, event }: { text: string; event?: unknown }) {
  const last = useRef({ event, repeat: false });
  if (last.current.event !== event) last.current = { event, repeat: !last.current.repeat };
  // Chromium reports only text that differs, so every other result ends in an unspoken no-break space.
  return (
    <span className="sr-only" aria-live="polite" aria-atomic="true">
      {text && last.current.repeat ? `${text}\u00a0` : text}
    </span>
  );
}
