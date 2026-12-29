import { COPY_REPORT } from '@insignia/observability/error-words';

/** Whether the owner is asked to pass it on, so that a button for it belongs there. */
export const asksReport = (todo: string | undefined) => todo?.includes(COPY_REPORT) ?? false;

/** Text to paste to a person or an AI agent. No store's name or address: our own ID is enough to find it. */
export const report = (title: string, lines: Record<string, string | null | undefined>) =>
  [`Insignia: ${title}`, ...Object.entries(lines).flatMap(([name, text]) => (text ? [`${name}: ${text}`] : []))].join(
    '\n',
  );
