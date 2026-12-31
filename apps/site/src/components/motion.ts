export const lessMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
/** The easing is --out in the stylesheet. */
export const motion = { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' } as const;
/** Slides a logo from another spot to its own place. */
export function slide(logo: Element, from: DOMRect, turn = 0, delay = 0) {
  const to = logo.getBoundingClientRect();
  const x = from.left + from.width / 2 - to.left - to.width / 2;
  const y = from.top + from.height / 2 - to.top - to.height / 2;
  const transform = `translate(${x}px,${y}px) scale(${from.width / to.width}) rotate(${turn}deg)`;
  return logo.animate(
    [
      { opacity: 1, transform },
      { opacity: 1, transform: 'none' },
    ],
    { ...motion, delay },
  );
}
