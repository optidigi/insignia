import type { SiteProperties } from '@insignia/contracts';

export type Section = SiteProperties<'site_section_seen'>['section'];
const places: [Section, string][] = [
  ['top', '#demo'],
  ['features', '#features'],
  ['editor', '#setup'],
  ['pricing', '#pricing'],
  ['questions', '#faq'],
  ['end', '.end'],
  ['end', 'footer'],
];
/** Names the part of Home in the middle of the screen, now and after each change. */
export function watchSections(seen: (section: Section) => void) {
  if (!document.querySelector('#demo')) return;
  const sections = new Map(places.map(([section, place]) => [document.querySelector(place)!, section]));
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { isIntersecting, target } of entries) if (isIntersecting) seen(sections.get(target)!);
    },
    { rootMargin: '-50% 0px -49%' },
  );
  for (const element of sections.keys()) observer.observe(element);
  return () => observer.disconnect();
}
