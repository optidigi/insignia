/**
 * Storefront icon set (v2.3 redesign).
 *
 * Hand-rolled inline SVG components in the lucide style — 24×24 viewBox,
 * `currentColor` stroke, 2px stroke width, round caps and joins. The Pencil
 * design references icons by lucide names (`cloud-upload`, `check-circle`,
 * etc.); each entry below is the project-side resolution. Adding a new icon
 * always means adding a component here, never installing a package.
 */

import type { CSSProperties, SVGAttributes } from 'preact';

type IconProps = {
  size?: number;
  style?: CSSProperties;
  className?: string;
} & Omit<SVGAttributes<SVGSVGElement>, 'size' | 'style' | 'className'>;

const DEFAULT_SIZE = 18;

function svgBase({ size = DEFAULT_SIZE, ...rest }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none' as const,
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round' as const,
    'stroke-linejoin': 'round' as const,
    ...rest,
  };
}

export function IconCloudUpload(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <polyline points="16 16 12 12 8 16" />
      <line x1="12" y1="12" x2="12" y2="21" />
      <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
    </svg>
  );
}

export function IconFrame(props: IconProps) {
  return (
    <svg {...svgBase(props)} aria-hidden="true">
      <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" />
    </svg>
  );
}

export function IconGlobe(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <circle cx="12" cy="12" r="10" />
      <path d="M2 12h20" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z" />
    </svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)} stroke-width={2.5}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function IconChevronDown(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

export function IconChevronUp(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <polyline points="6 15 12 9 18 15" />
    </svg>
  );
}

export function IconSun(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <circle cx="12" cy="12" r="4" />
      <line x1="12" y1="2" x2="12" y2="4" />
      <line x1="12" y1="20" x2="12" y2="22" />
      <line x1="4.93" y1="4.93" x2="6.34" y2="6.34" />
      <line x1="17.66" y1="17.66" x2="19.07" y2="19.07" />
      <line x1="2" y1="12" x2="4" y2="12" />
      <line x1="20" y1="12" x2="22" y2="12" />
      <line x1="4.93" y1="19.07" x2="6.34" y2="17.66" />
      <line x1="17.66" y1="6.34" x2="19.07" y2="4.93" />
    </svg>
  );
}

export function IconMoon(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <path d="M20.8 14.1A8.8 8.8 0 0 1 9.9 3.2 9 9 0 1 0 20.8 14.1Z" />
    </svg>
  );
}

export function IconArrowLeft(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <line x1="19" y1="12" x2="5" y2="12" />
      <polyline points="12 19 5 12 12 5" />
    </svg>
  );
}

export function IconArrowRight(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <line x1="5" y1="12" x2="19" y2="12" />
      <polyline points="12 5 19 12 12 19" />
    </svg>
  );
}

export function IconX(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

export function IconShoppingCart(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <circle cx="9" cy="21" r="1" />
      <circle cx="20" cy="21" r="1" />
      <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" />
    </svg>
  );
}

export function IconAlertTriangle(props: IconProps) {
  return (
    <svg aria-hidden="true" {...svgBase(props)}>
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}
