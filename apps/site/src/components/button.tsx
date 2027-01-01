import type { ComponentProps } from 'preact';

type Props = { white?: boolean } & (
  | (ComponentProps<'button'> & { href?: undefined })
  | (ComponentProps<'a'> & { href: string })
);

/** The button of the whole site, blue or white. A link looks the same. Styles: `.button` in `site.css`. */
export function Button({ white, class: more, ...rest }: Props) {
  const look = ['button', white && 'white', more].filter(Boolean).join(' ');
  return rest.href === undefined ? <button type="button" {...rest} class={look} /> : <a {...rest} class={look} />;
}
