import { readFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import type { ErrorPlace } from '@insignia/observability';

/** Where a place in a built file is in our source, from the map beside that file. Null without a usable map. */
export async function sourcePlace(
  mapFile: string | URL,
  built: { line: number; column: number },
): Promise<ErrorPlace | null> {
  try {
    const payload = JSON.parse(await readFile(mapFile, 'utf8'));
    const entry = new SourceMap(payload).findEntry(built.line - 1, built.column - 1);
    if (!('originalSource' in entry)) return null;
    const { originalSource, originalLine } = entry;
    const source: unknown = payload.sourcesContent?.[payload.sources.indexOf(originalSource)];
    const text = typeof source === 'string' ? source.split('\n')[originalLine]?.trim().slice(0, 200) : undefined;
    return {
      file: originalSource.replace(/^(?:\.\.?\/)+/, ''),
      line: originalLine + 1,
      ...(text ? { function: text } : {}),
    };
  } catch {
    return null;
  }
}

/** The build puts server and client beside each other. A page from before the last deploy has no map any more. */
export function adminSourcePlace({ file, line, column }: { file: string; line: number; column: number }) {
  const built = import.meta.url.slice(0, import.meta.url.lastIndexOf('/server/'));
  return sourcePlace(new URL(`${built}/client/_astro/${file}.map`), { line, column });
}
