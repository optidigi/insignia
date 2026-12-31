export const lessMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
/** The easing is --out in the stylesheet. */
export const motion = { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' } as const;

/** Lets a logo fly from another spot to its own place. */
export function slide(logo: HTMLElement, from: DOMRect, timing: KeyframeAnimationOptions, turn = 0) {
  const to = logo.getBoundingClientRect();
  // The logo moves within its surroundings, which can be enlarged or tilted.
  const around = new DOMMatrix();
  for (let part = logo.parentElement; part; part = part.parentElement)
    around.preMultiplySelf(new DOMMatrix(getComputedStyle(part).transform));
  around.e = around.f = 0;
  const transform = around
    .inverse()
    .translate(from.x + from.width / 2 - to.x - to.width / 2, from.y + from.height / 2 - to.y - to.height / 2)
    .scale(from.width / logo.offsetWidth)
    .rotate(turn);
  return logo.animate(
    [
      { opacity: 1, transform: transform.toString() },
      { opacity: 1, transform: 'none' },
    ],
    timing,
  );
}

/** Plays once, from an inline script: that is early, but also without imports. */
export function opening(fly: typeof slide) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const timing = { duration: 700, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' } as const;
  find('h1 em').animate({ scale: ['0 1', '1'] }, { ...timing, delay: 300, pseudoElement: '::after' });
  const logo = find('.model .print img');
  const place = logo.getBoundingClientRect();
  fly(logo, find('.artworks img').getBoundingClientRect(), { ...timing, delay: 150 }, -12);
  // On a phone the order is below the screen.
  if (innerWidth < 861) return;
  const ordered = find('.mini .print img');
  // The order is measured 12 pixels low: it rises on opening.
  place.y += 12;
  fly(ordered, place, { ...timing, delay: 600 });
  ordered.animate({ opacity: [0, 0] }, 600);
}
