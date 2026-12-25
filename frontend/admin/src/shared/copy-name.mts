/** Never half an emoji: the database refuses one. */
const cut = (name: string, length: number) =>
  name
    .slice(0, length)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();

export function uniqueCopyName(
  sourceName: string,
  existingNames: readonly string[],
  maxLength: number,
  alwaysCopy: boolean,
  fallback: string,
): string {
  const existing = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  const plain = cut(sourceName.trim() || fallback, maxLength);
  if (!alwaysCopy && !existing.has(plain.toLowerCase())) return plain;
  const stem = plain.replace(/(?:\s*\(copy(?: \d+)?\))+$/i, '') || fallback;
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? ' (copy)' : ` (copy ${number})`;
    const name = `${cut(stem, maxLength - suffix.length)}${suffix}`;
    if (!existing.has(name.toLowerCase())) return name;
  }
}
